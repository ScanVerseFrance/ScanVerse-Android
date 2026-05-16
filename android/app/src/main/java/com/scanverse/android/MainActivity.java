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

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;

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
