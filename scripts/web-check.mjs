// Browser check of the viewer (app/src/main/assets) in headless mobile Chromium:
// renders a generated PDF, then highlight button → drag → marking saved, reload → marking shown,
// reading position, rotated page, buttons, settings, clear all, undo, comments, night mode, pinch zoom. Needs `npm run assets` first. Usage: node scripts/web-check.mjs [screenshotDir]
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import { PDFDocument, PDFName, PDFArray, PDFDict, StandardFonts, degrees } from 'pdf-lib';

const ROOT = 'app/src/main/assets';
const shots = process.argv[2] ?? join(tmpdir(), 'pdf-reader-check');
await mkdir(shots, { recursive: true });

// Test PDF: five A4 pages of text, the second one rotated 90°.
const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
for (let n = 0; n < 5; n++) {
  const page = doc.addPage([595, 842]);
  if (n === 1) page.setRotation(degrees(90));
  for (let l = 0; l < 30; l++) page.drawText(`Page ${n + 1} line ${l + 1}: the quick brown fox jumps over the lazy dog.`, { x: 60, y: 780 - l * 24, size: 14, font });
}
const pdfBytes = await doc.save();

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (path === '/doc') return res.writeHead(200, { 'content-type': 'application/pdf' }).end(pdfBytes);
  const file = join(ROOT, normalize(path).replace(/^([/\\])+/, ''));
  if (!existsSync(file)) {
    if (path !== '/favicon.ico') console.log('404', path);
    return res.writeHead(404).end();
  }
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' }).end(await readFile(file));
});
await new Promise((r) => server.listen(0, r));
const url = `http://localhost:${server.address().port}/index.html`;

// CHROMIUM=/path/to/chrome, else Playwright's own (npx playwright-core install chromium).
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => m.type() === 'error' && !m.location().url.endsWith('/favicon.ico') && errors.push(m.text()));
page.on('dialog', (d) => d.accept());
const cdp = await context.newCDPSession(page);

const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function tap(x, y) {
  await touch('touchStart', x, y);
  await sleep(40);
  await touch('touchEnd', x, y);
}
// Taps a control by touch (the viewer ignores touches that start on its controls; the click does the work).
async function press(selector) {
  await page.tap(selector);
  await sleep(80);
}
async function dragPath(x0, y0, x1, y1, steps = 8) {
  await touch('touchStart', x0, y0);
  for (let s = 1; s <= steps; s++) {
    await touch('touchMove', x0 + ((x1 - x0) * s) / steps, y0 + ((y1 - y0) * s) / steps);
    await sleep(16);
  }
  await touch('touchEnd', x1, y1);
  await sleep(50);
}
// Screen box of the text span containing `text` on page `n` (0-based).
const spanBox = (n, text) =>
  page.evaluate(([n, text]) => {
    const span = [...document.querySelectorAll('.page')[n].querySelectorAll('.textLayer span')].find((s) => s.textContent.includes(text));
    if (!span) return null;
    const r = span.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }, [n, text]);
const stored = () => page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('pdf:') && !k.endsWith(':pos')).map(([, v]) => JSON.parse(v)));
const markBoxes = (n) => page.evaluate((n) => [...document.querySelectorAll('.page')[n].querySelectorAll('.marks > div')].map((d) => {
  const r = d.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}), n);

let failed = 0;
function check(ok, what, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`);
  if (!ok) failed++;
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;

await page.goto(url);
await page.waitForSelector('.page canvas');
await page.waitForFunction(() => document.querySelector('.page .textLayer span'));
await sleep(300);
await page.screenshot({ path: join(shots, '1-open.png') });

// Text layer sits on the drawn text: pdf-lib's x = 60pt at scale 390/595.
const line1 = await spanBox(0, 'line 1:');
check(line1 && near(line1.x, (60 * 390) / 595, 3), 'text layer aligned with the page', JSON.stringify(line1));

// Controls: three buttons stacked in the lower right corner; a tap on the page hides and shows them.
const ctl = await page.locator('#controls').boundingBox();
const btn = await page.locator('#btn-settings').boundingBox();
check(near(ctl.x + ctl.width, 390 - 12, 1) && near(ctl.y + ctl.height, 844 - 12, 1) && btn.width === 44 && btn.height === 44,
  'buttons in the lower right', JSON.stringify({ ctl, btn }));
check(ctl.width === 44 && ctl.height > 3 * 44, 'buttons stacked', JSON.stringify(ctl));
await tap(200, 400);
check(!(await page.isVisible('#controls')), 'a tap hides the buttons');
await tap(200, 400);
check(await page.isVisible('#controls'), 'another tap shows them again');
const pressed = (id) => page.getAttribute(id, 'aria-pressed');

// Highlight button: mode on, orange line along the top; a tap on text marks nothing.
await press('#btn-mark');
check((await pressed('#btn-mark')) === 'true' && (await page.getAttribute('#mode', 'class')) === 'mark', 'highlight button turns highlight mode on');
const modeBox = await page.locator('#mode').boundingBox();
check(modeBox.y === 0 && modeBox.height === 3 && modeBox.width === 390, 'mode shows a 3px line along the top', JSON.stringify(modeBox));
await tap(line1.x + 20, line1.y + line1.h / 2);
check((await stored()).length === 0 && !(await page.isVisible('#controls')), 'a tap on text marks nothing (it hides the buttons)');
await tap(line1.x + 20, line1.y + line1.h / 2);

// Drag along line 1 from its start to the middle.
const scroll0 = await page.evaluate(() => scrollY);
const y1 = line1.y + line1.h / 2;
await dragPath(line1.x + 2, y1, line1.x + line1.w / 2, y1);
check((await page.evaluate(() => scrollY)) === scroll0, 'marking drag does not scroll');
let saved = await stored();
check(saved.length === 1 && saved[0].length === 1 && saved[0][0].p === 0, 'marking saved', JSON.stringify(saved));
let boxes = await markBoxes(0);
check(boxes.length === 1 && near(boxes[0].x, line1.x, 2) && near(boxes[0].w, line1.w / 2, 12) && near(boxes[0].y, line1.y, 3),
  'mark covers the dragged text', JSON.stringify({ boxes, line1 }));

// A drag over three lines gives one mark with a rect per line.
const l3 = await spanBox(0, 'line 3:');
const l5 = await spanBox(0, 'line 5:');
await dragPath(l3.x + 30, l3.y + l3.h / 2, l5.x + 60, l5.y + l5.h / 2, 12);
saved = await stored();
check(saved[0].length === 2 && saved[0][1].r.length === 3, 'multi-line mark has one rect per line', JSON.stringify(saved[0][1]));
await page.screenshot({ path: join(shots, '2-marked.png') });

// Highlight button again: mode off, drags scroll, nothing new is marked.
await press('#btn-mark');
check((await pressed('#btn-mark')) === 'false' && !(await page.isVisible('#mode')), 'highlight button turns highlight mode off');
await dragPath(200, 600, 200, 300);
check((await stored())[0].length === 2, 'no marking outside highlight mode');

// Reload: markings come back from storage.
await page.reload();
await page.waitForSelector('.page .marks > div');
check((await markBoxes(0)).length === 4, 'markings restored after reload');

// Reading position: scrolled into page 2 → reopened there.
await page.evaluate(() => { const r = document.querySelectorAll('.page')[1].getBoundingClientRect(); scrollTo(0, scrollY + r.top + 0.25 * r.height); });
await sleep(600);
await page.reload();
await page.waitForSelector('.page .marks > div');
await sleep(300);
const resumed = await page.evaluate(() => { const r = document.querySelectorAll('.page')[1].getBoundingClientRect(); return -r.top / r.height; });
check(Math.abs(resumed - 0.25) < 0.01, 'reopens at the last reading position', resumed.toFixed(3));

// Rotated page 2: its text layer and markings line up too.
await page.evaluate(() => document.querySelectorAll('.page')[1].scrollIntoView());
await page.waitForFunction(() => document.querySelectorAll('.page')[1].querySelector('.textLayer span'));
await sleep(300);
const r1 = await spanBox(1, 'line 1:');
check(r1 && r1.h > r1.w, 'rotated page text runs vertically', JSON.stringify(r1));
await press('#btn-mark');
// Rotated 90° clockwise: text reads top to bottom.
await dragPath(r1.x + r1.w / 2, r1.y + 2, r1.x + r1.w / 2, r1.y + r1.h / 3);
boxes = await markBoxes(1);
check(boxes.length === 1 && near(boxes[0].x, r1.x, 3) && near(boxes[0].w, r1.w, 3), 'mark on rotated page covers the text', JSON.stringify({ boxes, r1 }));
await page.screenshot({ path: join(shots, '3-rotated.png') });
await press('#btn-mark');

// Settings button: popover above the buttons; a tap beside it only closes it.
await press('#btn-settings');
check(await page.isVisible('#settings'), 'settings button opens the settings');
const sb = await page.locator('#settings').boundingBox();
check(sb.y + sb.height <= ctl.y && near(sb.x + sb.width, 390 - 12, 1), 'settings sit above the buttons', JSON.stringify(sb));
await page.screenshot({ path: join(shots, '4-settings.png') });
const scrollBefore = await page.evaluate(() => scrollY);
await tap(100, 300);
await sleep(100);
check(!(await page.isVisible('#settings')) && (await page.isVisible('#controls')), 'tap beside the settings closes them');
check((await page.evaluate(() => scrollY)) === scrollBefore, 'that tap does nothing else');

// Settings → Clear all removes everything (dialog accepted).
await press('#btn-settings');
await press('#settings [data-action=clear]');
check(!(await page.isVisible('#settings')), 'settings close after clear all');
check((await stored()).every((m) => m.length === 0), 'clear all empties saved markings');
check((await page.locator('.marks > div').count()) === 0, 'clear all empties drawn markings');

// Undo reverts the clear, then the marking before it; settings stay open and Undo greys out when nothing is left.
const markCount = async () => (await stored())[0].length;
await press('#btn-settings');
await press('#settings [data-action=undo]');
check((await markCount()) === 3 && (await page.locator('.marks > div').count()) === 5, 'undo restores the cleared markings');
check(await page.isVisible('#settings'), 'settings stay open after undo');
await press('#settings [data-action=undo]');
check((await markCount()) === 2, 'second undo removes the last marking');
check(await page.isDisabled('#settings [data-action=undo]'), 'undo disabled when nothing is left');
await tap(100, 300);

// Comment button: drag over text → editor; Save keeps the passage (blue, with a dot) and the text.
await page.evaluate(() => scrollTo(0, 0));
await sleep(300);
await press('#btn-comment');
check((await pressed('#btn-comment')) === 'true' && (await pressed('#btn-mark')) === 'false'
  && (await page.getAttribute('#mode', 'class')) === 'comment', 'comment button turns comment mode on (and highlight off)');
const l7 = await spanBox(0, 'line 7:');
await dragPath(l7.x + 2, l7.y + l7.h / 2, l7.x + l7.w * 0.6, l7.y + l7.h / 2);
check(await page.isVisible('#note') && (await page.evaluate(() => document.activeElement === document.querySelector('#note textarea'))),
  'dragging in comment mode opens the editor, ready to type');
check(!(await page.isVisible('#note [data-note=delete]')), 'no delete for a new comment');
await page.fill('#note textarea', 'Check this claim');
await page.screenshot({ path: join(shots, '5-comment-edit.png') });
await press('#note [data-note=save]');
saved = await stored();
const comment = saved[0].find((m) => m.c != null);
check(!(await page.isVisible('#note')) && comment?.c === 'Check this claim' && comment.r.length === 1, 'comment saved with its text', JSON.stringify(comment));
check((await page.locator('.page >> nth=0').locator('.marks > div.c').count()) === 1 && (await page.locator('.marks > .dot').count()) === 1,
  'commented passage drawn blue with a dot');
await page.screenshot({ path: join(shots, '6-comment.png') });

// A new comment that is cancelled leaves nothing behind.
const l9 = await spanBox(0, 'line 9:');
await dragPath(l9.x + 2, l9.y + l9.h / 2, l9.x + l9.w / 2, l9.y + l9.h / 2);
await press('#note [data-note=cancel]');
check((await markCount()) === 3 && (await page.locator('.marks > div.c').count()) === 1, 'cancelled comment leaves nothing');

// Tap a commented passage (any mode) → editor with its text; edit, then delete.
await press('#btn-comment');
await tap(l7.x + 30, l7.y + l7.h / 2);
check(await page.isVisible('#note') && (await page.inputValue('#note textarea')) === 'Check this claim' && (await page.isVisible('#controls')),
  'tapping a comment opens it (buttons stay)');
check(await page.isVisible('#note [data-note=delete]'), 'an existing comment can be deleted');
await page.fill('#note textarea', 'Edited');
await press('#note [data-note=save]');
check((await stored())[0].find((m) => m.c != null)?.c === 'Edited', 'comment edited');
await tap(l7.x + 30, l7.y + l7.h / 2);
await press('#note [data-note=delete]');
check((await markCount()) === 2 && (await page.locator('.marks > .dot').count()) === 0, 'comment deleted');

// Export: a copy of the PDF with every mark as a highlight annotation, comments as their text (+ a popup).
await press('#btn-comment');
await dragPath(l7.x + 2, l7.y + l7.h / 2, l7.x + l7.w * 0.6, l7.y + l7.h / 2);
await page.fill('#note textarea', 'Exported note ä€');
await press('#note [data-note=save]');
await press('#btn-comment');
await page.evaluate(() => document.querySelectorAll('.page')[1].scrollIntoView());
await sleep(300);
const r1b = await spanBox(1, 'line 1:');
await press('#btn-mark');
await dragPath(r1b.x + r1b.w / 2, r1b.y + 2, r1b.x + r1b.w / 2, r1b.y + r1b.h / 3);
await press('#btn-mark');
await page.evaluate(() => scrollTo(0, 0));
await sleep(300);
await press('#btn-settings');
const [download] = await Promise.all([page.waitForEvent('download'), press('#settings [data-action=export]')]);
const out = await readFile(await download.path());
await download.saveAs(join(shots, 'exported.pdf'));
check(Buffer.compare(out.subarray(0, pdfBytes.length), Buffer.from(pdfBytes)) === 0 && out.length > pdfBytes.length,
  'export appends to the original bytes (incremental update)', `${pdfBytes.length} → ${out.length}`);
const exported = await PDFDocument.load(out);
const annots = exported.getPages().map((pg) => {
  const list = pg.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  return list ? list.asArray().map((ref) => exported.context.lookup(ref, PDFDict)) : [];
});
const get = (d, k) => d.lookup(PDFName.of(k));
const highlights = annots.map((list) => list.filter((d) => get(d, 'Subtype')?.toString() === '/Highlight'));
const want = (await stored())[0];
const perPage = want.reduce((acc, m) => ((acc[m.p] = (acc[m.p] ?? 0) + 1), acc), []);
check(highlights.every((h, n) => h.length === (perPage[n] ?? 0)), 'one highlight annotation per mark, on its page',
  JSON.stringify({ got: highlights.map((h) => h.length), want: perPage }));
const noted = highlights[0].find((d) => get(d, 'Contents'));
const quad = noted && get(noted, 'QuadPoints').asArray().map((n) => n.asNumber());
// line 7 baseline at y = 780 - 6 * 24 = 636, size 14, starting at x = 60
check(noted?.lookup(PDFName.of('Contents')).decodeText() === 'Exported note ä€' && get(noted, 'Popup') && get(get(noted, 'AP'), 'N'),
  'comment exported as the annotation text, with a popup and an appearance');
check(quad && quad.length === 8 && Math.abs(quad[0] - 60) < 4 && quad[1] > 640 && quad[1] < 660 && quad[5] > 626 && quad[5] < 640 && quad[2] > 200,
  'comment highlight sits on its line in PDF coordinates', JSON.stringify(quad));
const turned = highlights[1][0] && get(highlights[1][0], 'QuadPoints').asArray().map((n) => n.asNumber());
check(turned && turned.length === 8 && Math.abs(turned[0] - 60) < 4 && turned[1] > 770 && turned[1] < 800, 'highlight on the rotated page in PDF coordinates', JSON.stringify(turned));
const colors = highlights.flat().map((d) => get(d, 'C').asArray().map((n) => Math.round(n.asNumber() * 255)).join(','));
check(colors.includes('255,195,138') && colors.includes('188,220,255'), 'highlight colors match the app (orange, blue for comments)', colors.join(' '));
check(!(await page.isVisible('#settings')), 'settings close after export');

// Night mode from the settings: a switch, stays open, pages inverted, remembered across reloads.
const isDark = () => page.evaluate(() => document.documentElement.classList.contains('dark'));
await press('#btn-settings');
await press('#settings [data-action=night]');
check(await isDark() && (await pressed('#settings [data-action=night]')) === 'true', 'night mode on');
check(await page.isVisible('#settings'), 'settings stay open to show the switch');
check((await page.evaluate(() => getComputedStyle(document.querySelector('.page')).filter)).includes('invert'), 'pages inverted in night mode');
await page.screenshot({ path: join(shots, '7-night-settings.png') });
await page.reload();
await page.waitForSelector('.page canvas');
await sleep(300);
check(await isDark(), 'night mode remembered after reload');
await page.evaluate(() => scrollTo(0, 0));
await sleep(300);
await page.screenshot({ path: join(shots, '8-night.png') });
await press('#btn-settings');
await press('#settings [data-action=night]');
check(!(await isDark()), 'night mode off');
await tap(100, 300);

// Settings → Buttons in a row: side by side, settings still right above them, remembered; off stacks them again.
await press('#btn-settings');
await press('#settings [data-action=row]');
let row = await page.locator('#controls').boundingBox();
let pop = await page.locator('#settings').boundingBox();
check(row.height === 44 && row.width > 3 * 44 && near(row.x + row.width, 390 - 12, 1) && near(row.y + row.height, 844 - 12, 1),
  'buttons in a row', JSON.stringify(row));
check(await page.isVisible('#settings') && pop.y + pop.height <= row.y && row.y - (pop.y + pop.height) < 20, 'settings right above the row', JSON.stringify(pop));
await page.screenshot({ path: join(shots, '8b-row.png') });
await page.reload();
await page.waitForSelector('.page canvas');
await sleep(300);
row = await page.locator('#controls').boundingBox();
check(row.height === 44 && (await pressed('#settings [data-action=row]')) === 'true', 'row remembered after reload');
await press('#btn-settings');
await press('#settings [data-action=row]');
row = await page.locator('#controls').boundingBox();
check(row.width === 44 && row.height > 3 * 44, 'stacked again');
await tap(100, 300);

// Pinch zoom: the buttons stay in the lower right corner of the screen at the same size.
await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2.5 }); // a pinch zoom (synthetic pinches don't zoom headless)
await sleep(500);
const pin = await page.evaluate(() => {
  const vv = visualViewport;
  const r = document.getElementById('btn-comment').getBoundingClientRect();
  // screen px = (layout px - visual viewport offset) * scale
  return { scale: vv.scale, right: (r.right - vv.offsetLeft) * vv.scale, bottom: (r.bottom - vv.offsetTop) * vv.scale, w: r.width * vv.scale };
});
check(pin.scale > 1.5 && near(pin.right, 390 - 12, 2) && near(pin.bottom, 844 - 12, 2) && near(pin.w, 44, 1), 'buttons stay put while zoomed', JSON.stringify(pin));
await page.screenshot({ path: join(shots, '9-zoomed.png') });

check(errors.length === 0, 'no page errors', errors.join(' | '));
await browser.close();
server.close();
console.log(`screenshots: ${shots}`);
process.exit(failed ? 1 : 0);
