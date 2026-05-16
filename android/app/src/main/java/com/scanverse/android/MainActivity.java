package com.scanverse.android;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.app.Activity;

import androidx.activity.OnBackPressedCallback;
import androidx.core.content.FileProvider;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Hosts the Capacitor BridgeWebView and bolts on two ScanVerse-specific
 * pieces:
 *
 *   1. A JavaScript interface called "SVPrefs" that wraps Android
 *      SharedPreferences. The injected bridge JS (scanverse-bridge.js)
 *      reads/writes the user's Discord token through it. Going through
 *      native SharedPreferences instead of the WebView's localStorage
 *      keeps the token out of the scanverse.online cookie/origin scope —
 *      even if the site were ever compromised it couldn't introspect the
 *      stored value via document.cookie or localStorage APIs (it'd have
 *      to call SVPrefs.getString, which we're aware would be a vector
 *      and accept).
 *
 *   2. A WebViewClient that injects scanverse-bridge.js into every page
 *      load (including SPA navigations within scanverse.online). The
 *      script is idempotent: a top-of-file guard bails on re-injection
 *      so an in-page route change can re-run onPageStarted without
 *      reopening the Discord gateway.
 *
 * Deep links (scanverse://) are picked up via the Activity's onCreate /
 * onNewIntent — same handler in both because launchMode="singleTask" in
 * the manifest means the running activity gets the new Intent rather
 * than a fresh one being spawned.
 */
public class MainActivity extends BridgeActivity {
    private static final String TAG = "ScanVerseMain";
    private static final String PREFS_FILE = "scanverse";
    /** Path inside the APK's assets/ — populated by Capacitor sync. */
    private static final String BRIDGE_ASSET = "public/scanverse-bridge.js";

    /** Cached bridge script — read once on boot, re-used on every navigation. */
    private String bridgeScript = null;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        bridgeScript = readAssetUtf8(BRIDGE_ASSET);
        if (bridgeScript == null) {
            Log.e(TAG, "Failed to read " + BRIDGE_ASSET + " from assets — RPC bridge will be disabled");
        }

        WebView webView = bridge.getWebView();
        // addJavascriptInterface attaches a Java object to the JS context
        // as window.SVPrefs. Suppressed lint: the @JavascriptInterface
        // annotation on each exposed method already takes care of the
        // API-17 security model.
        webView.addJavascriptInterface(new ScanVersePrefs(getApplicationContext()), "SVPrefs");
        // window.SVUpdater is what scanverse-bridge.js calls to download
        // a newer APK from GitHub Releases and trigger the system install
        // prompt. See the inner class below.
        webView.addJavascriptInterface(new ScanVerseUpdater(this), "SVUpdater");

        // Replace Capacitor's default WebViewClient with one that re-runs
        // our injection on every navigation. We extend Capacitor's own
        // BridgeWebViewClient so the native bridge keeps working (handling
        // navigation events the Capacitor framework cares about).
        webView.setWebViewClient(new InjectingWebViewClient(bridge));

        // Cold-start deep link handling: Activity launched via a
        // scanverse:// link (singleTask + intent-filter). The site itself
        // handles routes like /manga/xxx natively in the SPA, so we just
        // translate scanverse://manga/xxx → https://www.scanverse.online/manga/xxx
        // and let the WebView load that URL.
        handleDeepLinkIntent(getIntent());

        // The OS back button (or back gesture) defaulted to finishing
        // the Activity, which closed the app even when the user was deep
        // in the SPA. Override it: if the WebView has history, go back
        // one entry; otherwise fall through to the default Activity close.
        // Using OnBackPressedDispatcher (modern API) instead of the
        // deprecated onBackPressed() so Android 14's predictive back
        // gesture animates correctly.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView wv = bridge.getWebView();
                if (wv != null && wv.canGoBack()) {
                    wv.goBack();
                    return;
                }
                // No history → let the system handle it (closes the Activity).
                setEnabled(false);
                getOnBackPressedDispatcher().onBackPressed();
                setEnabled(true);
            }
        });
    }

    /**
     * onStop fires when ScanVerse goes fully off-screen (home, recents,
     * another app foregrounded — *not* when the screen merely turns off).
     * We call __sv_pause() in the WebView which tells the gateway client
     * to push an empty activity then close the socket, so Discord clears
     * the presence within ~1 s rather than waiting for its server-side
     * timeout (~45 s). Without this hook, users reported the activity
     * lingering on Discord long after they'd left the app.
     */
    @Override
    protected void onStop() {
        super.onStop();
        WebView wv = bridge.getWebView();
        if (wv != null) wv.evaluateJavascript("window.__sv_pause && window.__sv_pause();", null);
    }

    /** Symmetric to onStop — reconnect the gateway when the user comes back. */
    @Override
    protected void onStart() {
        super.onStart();
        WebView wv = bridge.getWebView();
        if (wv != null) wv.evaluateJavascript("window.__sv_resume && window.__sv_resume();", null);
    }

    /**
     * Belt-and-braces for cases where Android skips onStop and tears the
     * Activity down directly (low-memory kill, user swipes from recents).
     * The evaluateJavascript may not finish before the WebView is
     * destroyed, but on a clean finish() it usually does.
     */
    @Override
    protected void onDestroy() {
        WebView wv = bridge.getWebView();
        if (wv != null) wv.evaluateJavascript("window.__sv_pause && window.__sv_pause();", null);
        super.onDestroy();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleDeepLinkIntent(intent);
    }

    private void handleDeepLinkIntent(Intent intent) {
        if (intent == null) return;
        Uri data = intent.getData();
        if (data == null || !"scanverse".equalsIgnoreCase(data.getScheme())) return;
        String path = mapProtocolUrlToSitePath(data);
        if (path == null) return;
        String target = "https://www.scanverse.online" + path;
        Log.i(TAG, "Deep link → " + target);
        WebView wv = bridge.getWebView();
        if (wv != null) wv.loadUrl(target);
    }

    /**
     *   scanverse://manga/<id>           → /manga/<id>
     *   scanverse://read/<id>/<chapter>  → /read/<id>/<chapter>
     *   scanverse://m/<id>     (short)   → /manga/<id>
     *   scanverse://r/<id>/<chapter>     → /read/<id>/<chapter>
     */
    private String mapProtocolUrlToSitePath(Uri uri) {
        String host = uri.getHost() == null ? "" : uri.getHost();
        java.util.List<String> segs = uri.getPathSegments();
        if (("manga".equalsIgnoreCase(host) || "m".equalsIgnoreCase(host)) && segs.size() >= 1) {
            return "/manga/" + Uri.encode(segs.get(0));
        }
        if (("read".equalsIgnoreCase(host) || "r".equalsIgnoreCase(host)) && segs.size() >= 2) {
            return "/read/" + Uri.encode(segs.get(0)) + "/" + Uri.encode(segs.get(1));
        }
        return null;
    }

    private String readAssetUtf8(String relPath) {
        try (InputStream is = getAssets().open(relPath);
             InputStreamReader r = new InputStreamReader(is, StandardCharsets.UTF_8);
             BufferedReader br = new BufferedReader(r)) {
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null) sb.append(line).append('\n');
            return sb.toString();
        } catch (IOException e) {
            Log.e(TAG, "readAsset failed for " + relPath, e);
            return null;
        }
    }

    /**
     * Native SharedPreferences exposed to JS as window.SVPrefs.
     * Only string-typed values for simplicity — the bridge JS does its
     * own JSON encoding when it needs to store structured data.
     */
    public static class ScanVersePrefs {
        private final Context appCtx;

        ScanVersePrefs(Context ctx) {
            // Always hold the application context — using the Activity
            // context would leak the Activity if we accidentally retained
            // a reference past its lifecycle.
            this.appCtx = ctx.getApplicationContext();
        }

        private SharedPreferences prefs() {
            return appCtx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE);
        }

        @JavascriptInterface
        public String getString(String key) {
            return prefs().getString(key, null);
        }

        @JavascriptInterface
        public void setString(String key, String value) {
            prefs().edit().putString(key, value).apply();
        }

        @JavascriptInterface
        public void remove(String key) {
            prefs().edit().remove(key).apply();
        }
    }

    /**
     * In-app updater bridge — JS calls SVUpdater.downloadAndInstall(url, name)
     * after the user taps "Installer" on the update banner. This object
     * downloads the .apk into the app's cache dir, streaming progress
     * events back to the WebView, then fires Intent.ACTION_VIEW with the
     * APK MIME type which makes Android open its native install prompt.
     *
     * Important: Android 8+ requires REQUEST_INSTALL_PACKAGES *and* the
     * user must have granted "Install unknown apps" permission to us
     * via system settings. If they haven't, the install Intent throws a
     * SecurityException — we catch it and surface a helpful message back
     * to the JS so the user knows what to do.
     *
     * Same signing key is required for an in-place upgrade. The project-
     * level scanverse.keystore committed in android/app/ guarantees CI
     * builds carry the same signature across versions, so the installer
     * will accept the new APK as an update rather than rejecting it as
     * a different app.
     */
    public static class ScanVerseUpdater {
        private final MainActivity host;
        private final ExecutorService io = Executors.newSingleThreadExecutor();
        private volatile boolean downloading = false;

        ScanVerseUpdater(MainActivity host) { this.host = host; }

        @JavascriptInterface
        public void downloadAndInstall(final String url, final String filename) {
            if (downloading) {
                Log.w(TAG, "downloadAndInstall ignored — already downloading");
                return;
            }
            downloading = true;
            io.execute(() -> {
                try {
                    File apk = downloadApk(url, sanitizeName(filename));
                    host.runOnUiThread(() -> {
                        host.dispatchJsEvent("sv:update-installing", null);
                        host.fireInstallIntent(apk);
                    });
                } catch (Exception e) {
                    Log.e(TAG, "download/install failed", e);
                    final String msg = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
                    host.runOnUiThread(() -> host.dispatchJsEvent("sv:update-failed",
                            "{\"message\":\"" + escapeJs(msg) + "\"}"));
                } finally {
                    downloading = false;
                }
            });
        }

        /**
         * Strip path separators from a filename we got from JS — we trust
         * the JS layer (it's our own code) but defensive coding matters
         * here because the value lands as a literal File path. "../foo"
         * would let JS write anywhere in the cache dir hierarchy.
         */
        private String sanitizeName(String name) {
            if (name == null || name.isEmpty()) return "scanverse-update.apk";
            String stripped = name.replace('\\', '/');
            int slash = stripped.lastIndexOf('/');
            if (slash >= 0) stripped = stripped.substring(slash + 1);
            // Force the .apk extension so the install intent's MIME match works.
            if (!stripped.toLowerCase().endsWith(".apk")) stripped += ".apk";
            return stripped;
        }

        private File downloadApk(String urlStr, String filename) throws IOException {
            File dir = new File(host.getCacheDir(), "updates");
            if (!dir.exists() && !dir.mkdirs()) throw new IOException("cache dir mkdir failed");
            // Wipe stale .apk files (previous failed downloads, older
            // versions) so we don't accumulate hundreds of MB across
            // multiple updates.
            File[] existing = dir.listFiles();
            if (existing != null) for (File f : existing) { try { f.delete(); } catch (Exception ignored) {} }

            File out = new File(dir, filename);
            HttpURLConnection conn = null;
            InputStream in = null;
            OutputStream fos = null;
            try {
                URL url = new URL(urlStr);
                conn = (HttpURLConnection) url.openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setConnectTimeout(10_000);
                conn.setReadTimeout(30_000);
                conn.setRequestProperty("User-Agent", "ScanVerse-Android-Updater");
                int code = conn.getResponseCode();
                if (code < 200 || code >= 300) throw new IOException("HTTP " + code);
                long total = conn.getContentLengthLong();
                in = conn.getInputStream();
                fos = new FileOutputStream(out);
                byte[] buf = new byte[16 * 1024];
                long downloaded = 0;
                long lastEmit = 0;
                int n;
                while ((n = in.read(buf)) > 0) {
                    fos.write(buf, 0, n);
                    downloaded += n;
                    long now = System.currentTimeMillis();
                    if (now - lastEmit > 120) {
                        lastEmit = now;
                        final long dl = downloaded;
                        final long tot = total;
                        host.runOnUiThread(() -> host.dispatchJsEvent("sv:update-progress",
                                "{\"downloaded\":" + dl + ",\"total\":" + tot + "}"));
                    }
                }
                fos.flush();
                return out;
            } finally {
                try { if (in != null) in.close(); } catch (Exception ignored) {}
                try { if (fos != null) fos.close(); } catch (Exception ignored) {}
                if (conn != null) conn.disconnect();
            }
        }

        private static String escapeJs(String s) {
            return s.replace("\\", "\\\\").replace("\"", "\\\"");
        }
    }

    /**
     * Open the system "Install this update?" prompt for the given APK.
     * We wrap the file in a content:// URI via the FileProvider declared
     * in the manifest — direct file:// URIs are blocked on N+ for security
     * reasons. The Intent.FLAG_GRANT_READ_URI_PERMISSION lets the package
     * installer service open our cache file even though it doesn't have
     * normal access to our app's private cache.
     */
    private void fireInstallIntent(File apk) {
        Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", apk);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            startActivity(intent);
        } catch (SecurityException se) {
            // Most common cause on Android 8+: the user hasn't granted
            // "Install unknown apps" to us yet. We can't prompt for that
            // permission directly — only deep-link to the relevant Settings
            // page. The OS itself will show the request when the user
            // taps the link.
            Log.w(TAG, "install Intent denied (permission missing) — opening Settings", se);
            Uri pkgUri = Uri.parse("package:" + getPackageName());
            try {
                startActivity(new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, pkgUri));
            } catch (Exception ignored) {}
            dispatchJsEvent("sv:update-failed",
                    "{\"message\":\"Autorise l'installation depuis cette source dans les Réglages Android, puis réessaye.\"}");
        }
    }

    /**
     * Bridge custom event to the WebView. The detail payload is a raw
     * JSON literal — callers are responsible for valid JSON. JS catches
     * the event with window.addEventListener('sv:update-progress', ...).
     */
    private void dispatchJsEvent(String name, String detailJsonOrNull) {
        WebView wv = bridge.getWebView();
        if (wv == null) return;
        String detail = detailJsonOrNull == null ? "null" : detailJsonOrNull;
        String js = "window.dispatchEvent(new CustomEvent(" + jsQuote(name) +
                    ",{detail:" + detail + "}));";
        wv.evaluateJavascript(js, null);
    }

    private static String jsQuote(String s) {
        return "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
    }

    /**
     * WebViewClient that injects the bridge script on every page load.
     *
     * We inject in onPageStarted rather than onPageFinished because:
     *   - At onPageStarted the document is being parsed but the JS engine
     *     is alive; we can install window.scanverse *before* the site's
     *     own scripts evaluate, so the React useDiscordPresence hook
     *     sees it on its first render rather than racing against us.
     *   - The site uses the same { window.scanverse?.isElectron } gate
     *     as the desktop wrapper, so as long as the shim is in place
     *     when the hook component mounts, setPresence calls reach us.
     *
     * Idempotency is guaranteed by the script itself
     * (window.__sv_bridge_installed__).
     */
    private class InjectingWebViewClient extends BridgeWebViewClient {
        InjectingWebViewClient(Bridge b) { super(b); }

        @SuppressLint("RequiresFeature")
        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            super.onPageStarted(view, url, favicon);
            injectBridge(view);
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            // Belt-and-braces: a few SPA frameworks swallow onPageStarted
            // synchronously and clobber globals before settle. Re-injecting
            // on finished is a no-op thanks to the idempotency guard.
            injectBridge(view);
        }

        private void injectBridge(WebView view) {
            if (bridgeScript == null) return;
            view.evaluateJavascript(bridgeScript, null);
        }
    }
}
