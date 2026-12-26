package io.github.jonascholz.pdfreader;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.view.DisplayCutout;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;
import android.window.OnBackInvokedDispatcher;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Collections;
import java.util.Locale;

/**
 * One full-screen WebView. The viewer (assets/index.html + pdf.js) is served from
 * https://appassets.androidplatform.net/assets/…, the open PDF from …/doc.
 * Markings are stored in SharedPreferences through the "Android" JS bridge.
 */
public class MainActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
    private static final int PICK_PDF = 1;
    private static final int SAVE_EXPORT = 2;

    private WebView web;
    private View markLine; // shown in highlight/comment mode: pinned to the top edge of the screen, above the page
    private Uri doc;
    private SharedPreferences marks;
    private int[] cutout = {0, 0, 0, 0}; // safe insets in px: top, right, bottom, left
    private OutputStream exportOut; // the annotated copy being received from the page, into exportFile()

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        marks = getSharedPreferences("marks", MODE_PRIVATE);
        if (Build.VERSION.SDK_INT >= 28) {
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(lp);
        }

        web = new WebView(this);
        web.setBackgroundColor(0xFF3A3A3A);
        markLine = new View(this);
        markLine.setVisibility(View.GONE);
        FrameLayout root = new FrameLayout(this);
        root.addView(web);
        root.addView(markLine, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT,
                Math.round(3 * getResources().getDisplayMetrics().density), Gravity.TOP));
        setContentView(root);
        hideSystemBars();

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        s.setUseWideViewPort(true);
        web.addJavascriptInterface(new Bridge(), "Android");
        web.setWebChromeClient(new WebChromeClient()); // enables confirm()/prompt() dialogs
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                return serve(req.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                return true; // never navigate away from the viewer
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pushInsets();
            }
        });
        web.setOnApplyWindowInsetsListener((v, insets) -> {
            if (Build.VERSION.SDK_INT >= 28) {
                DisplayCutout c = insets.getDisplayCutout();
                cutout = c == null ? new int[] {0, 0, 0, 0} : new int[] {
                        c.getSafeInsetTop(), c.getSafeInsetRight(), c.getSafeInsetBottom(), c.getSafeInsetLeft()};
                pushInsets();
            }
            return v.onApplyWindowInsets(insets);
        });

        // Back: the page closes its panels or undoes a jump first (window.goBack), else the app goes away.
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }

        if (state != null) {
            doc = state.getParcelable("doc");
            if (doc == null) return; // the picker is still open; its result arrives in onActivityResult
        } else {
            doc = getIntent().getData();
        }
        if (doc == null) pickPdf();
        else open();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        handleBack(); // Android 12 and older; newer versions call the callback registered in onCreate
    }

    private void handleBack() {
        web.evaluateJavascript("window.goBack ? goBack() : false", r -> {
            if ("true".equals(r)) return;
            if (isTaskRoot()) moveTaskToBack(true);
            else finish();
        });
    }

    private void pickPdf() {
        Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType("application/pdf");
        startActivityForResult(pick, PICK_PDF);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == SAVE_EXPORT) {
            if (resultCode == RESULT_OK && data != null && data.getData() != null) saveExport(data.getData());
            else exportFile().delete();
            return;
        }
        if (requestCode != PICK_PDF) return;
        if (resultCode != RESULT_OK || data == null || data.getData() == null) {
            finish();
            return;
        }
        doc = data.getData();
        try {
            // Keeps read access if Android restores this activity after killing the process.
            getContentResolver().takePersistableUriPermission(doc, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } catch (SecurityException ignored) {
        }
        open();
    }

    private void open() {
        markLine.setVisibility(View.GONE);
        web.loadUrl("https://" + HOST + "/assets/index.html");
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putParcelable("doc", doc);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideSystemBars();
    }

    /** Immersive mode: status and navigation bars hidden; a swipe from the edge shows them briefly. */
    @SuppressWarnings("deprecation")
    private void hideSystemBars() {
        Window w = getWindow();
        if (Build.VERSION.SDK_INT >= 30) {
            w.setDecorFitsSystemWindows(false);
            WindowInsetsController c = w.getInsetsController();
            if (c != null) {
                c.hide(WindowInsets.Type.systemBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            w.getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    | View.SYSTEM_UI_FLAG_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
        }
    }

    /** Tells the page where a camera cutout is, so no text hides under it. */
    private void pushInsets() {
        float d = getResources().getDisplayMetrics().density;
        web.evaluateJavascript(String.format(Locale.ROOT, "window.setInsets&&setInsets(%.1f,%.1f,%.1f,%.1f)",
                cutout[0] / d, cutout[1] / d, cutout[2] / d, cutout[3] / d), null);
    }

    private File exportFile() {
        return new File(getCacheDir(), "export.pdf");
    }

    /** Asks where to save the annotated copy (system "save as" dialog). */
    private void askWhereToSave() {
        String name = displayName(doc);
        if (name == null) name = "document.pdf";
        if (name.toLowerCase(Locale.ROOT).endsWith(".pdf")) name = name.substring(0, name.length() - 4);
        Intent save = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType("application/pdf")
                .putExtra(Intent.EXTRA_TITLE, name + " (annotated).pdf");
        startActivityForResult(save, SAVE_EXPORT);
    }

    private void saveExport(Uri target) {
        File f = exportFile();
        boolean ok = false;
        try (InputStream in = new FileInputStream(f); OutputStream out = getContentResolver().openOutputStream(target, "wt")) {
            if (out != null) {
                byte[] buf = new byte[65536];
                for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
                ok = true;
            }
        } catch (IOException | SecurityException ignored) {
        }
        f.delete();
        Toast.makeText(this, ok ? "Annotated PDF saved" : "Could not save the PDF", Toast.LENGTH_SHORT).show();
    }

    private String displayName(Uri uri) {
        if (uri == null) return null;
        try (Cursor c = getContentResolver().query(uri, new String[] {OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) return c.getString(0);
        } catch (RuntimeException ignored) {
        }
        return uri.getLastPathSegment();
    }

    private WebResourceResponse serve(Uri url) {
        if (!HOST.equals(url.getHost()) || url.getPath() == null) return null;
        String path = url.getPath();
        try {
            if (path.equals("/doc")) {
                InputStream in = doc == null ? null : getContentResolver().openInputStream(doc);
                if (in != null) return new WebResourceResponse("application/pdf", null, in);
            } else if (path.startsWith("/assets/")) {
                String mime = mime(path);
                return new WebResourceResponse(mime, mime.startsWith("text/") ? "utf-8" : null,
                        getAssets().open(path.substring(8)));
            }
        } catch (IOException | SecurityException ignored) {
        }
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found",
                Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }

    private static String mime(String path) {
        if (path.endsWith(".html")) return "text/html";
        if (path.endsWith(".js") || path.endsWith(".mjs")) return "text/javascript";
        if (path.endsWith(".css")) return "text/css";
        if (path.endsWith(".wasm")) return "application/wasm";
        return "application/octet-stream";
    }

    /** Markings and reading position per document (keyed by the page: a hash of the PDF bytes); the mark-mode line. */
    private class Bridge {
        @JavascriptInterface
        public String load(String key) {
            return marks.getString(key, "[]");
        }

        @JavascriptInterface
        public void setMode(String mode) {
            // Deeper tones of the pastel highlight (orange) and comment (blue) colors.
            boolean comment = "comment".equals(mode);
            boolean on = comment || "mark".equals(mode);
            runOnUiThread(() -> {
                markLine.setBackgroundColor(comment ? 0xFF5B9BE0 : 0xFFF0A060);
                markLine.setVisibility(on ? View.VISIBLE : View.GONE);
            });
        }

        // Export of the annotated copy: base64 chunks into a cache file, then the "save as" dialog.
        // Each returns false on a write error.
        @JavascriptInterface
        public synchronized boolean exportBegin() {
            try {
                if (exportOut != null) exportOut.close();
                exportOut = new FileOutputStream(exportFile());
                return true;
            } catch (IOException e) {
                exportOut = null;
                return false;
            }
        }

        @JavascriptInterface
        public synchronized boolean exportChunk(String b64) {
            try {
                if (exportOut == null) return false;
                exportOut.write(Base64.decode(b64, Base64.DEFAULT));
                return true;
            } catch (IOException | IllegalArgumentException e) {
                return false;
            }
        }

        @JavascriptInterface
        public synchronized boolean exportEnd() {
            if (exportOut == null) return false;
            try {
                exportOut.close();
            } catch (IOException e) {
                return false;
            } finally {
                exportOut = null;
            }
            runOnUiThread(MainActivity.this::askWhereToSave);
            return true;
        }

        /** External links (after the page asked the user): opens the browser or mail app. */
        @JavascriptInterface
        public void openUrl(String url) {
            Uri u = Uri.parse(url);
            String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
            if (!scheme.equals("http") && !scheme.equals("https") && !scheme.equals("mailto")) return;
            runOnUiThread(() -> {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, u));
                } catch (ActivityNotFoundException ignored) {
                }
            });
        }

        @JavascriptInterface
        public void save(String key, String json) {
            if (json == null || json.equals("[]")) marks.edit().remove(key).apply();
            else marks.edit().putString(key, json).apply();
        }
    }
}
