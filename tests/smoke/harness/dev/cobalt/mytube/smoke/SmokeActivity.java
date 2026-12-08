package dev.cobalt.mytube.smoke;

import android.app.Activity;
import android.content.res.AssetManager;
import android.graphics.Bitmap;
import android.os.Bundle;
import android.util.Log;
import android.webkit.ConsoleMessage;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

/**
 * Loads the built userscript into a plain WebView on the TV image and forwards
 * its console to logcat, so the smoke check can assert the bundle boots and
 * every feature installs on a real device.
 *
 * It is not the Cobalt shell: no Android TV image at API 31 or later can
 * install the armeabi-v7a release, and a second Cobalt build does not fit the
 * cache budget or the job cap. What it does run is the same bundle, in a real
 * Chromium, at the emulator's TV resolution, on the page the userscript hooks.
 */
public final class SmokeActivity extends Activity {
  private static final String TAG = "MyTube";
  private static final String BUNDLE_ASSET = "userscript.js";
  private static final String TV_URL = "https://www.youtube.com/tv";

  // The TV page picks its shell from the user agent; this is a Cobalt 27 TV
  // user agent, which is what the app sends, so the harness gets the same page.
  private static final String USER_AGENT =
      "Mozilla/5.0 (Linux; Android 12; ADT-3 Build/SQ3A.220402.001; ) AppleWebKit/537.36"
          + " (KHTML, like Gecko) Cobalt/27.lts.0-gold (unlike SamsungBrowser; No Payload)"
          + " 108.0.5359.0 Safari/537.36";

  private WebView webView;

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    // First line out: if the activity dies before this, the run says so
    // instead of reporting an app that logged nothing at all.
    Log.i(TAG, "[MyTube] harness started");

    String bundle;
    try {
      bundle = readAsset(BUNDLE_ASSET);
    } catch (IOException error) {
      // Never a silent pass: a harness without its asset is a failed build.
      Log.e(TAG, "[MyTube] harness bundle=missing", error);
      finish();
      return;
    }

    try {
      webView = new WebView(this);
    } catch (Throwable error) {
      // An AOSP TV image ships no WebView provider, and the failure can be an
      // Error rather than an exception: catch both, so the run names the
      // image instead of reporting a crash.
      Log.e(TAG, "[MyTube] harness webview=missing", error);
      finish();
      return;
    }

    // The bundle targets Chromium 138, so an older WebView cannot even parse
    // it. Naming the version here makes that visible instead of surfacing as
    // a marker that never appears.
    Log.i(TAG, "[MyTube] harness webview=" + WebSettings.getDefaultUserAgent(this));

    WebSettings settings = webView.getSettings();
    settings.setJavaScriptEnabled(true);
    settings.setDomStorageEnabled(true);
    settings.setMediaPlaybackRequiresUserGesture(false);
    settings.setUserAgentString(USER_AGENT);

    final String script = bundle;
    webView.setWebChromeClient(
        new WebChromeClient() {
          @Override
          public boolean onConsoleMessage(ConsoleMessage message) {
            if (message.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
              Log.e(TAG, message.message());
            } else {
              Log.i(TAG, message.message());
            }
            return true;
          }
        });
    webView.setWebViewClient(
        new WebViewClient() {
          @Override
          public void onPageStarted(WebView view, String url, Bitmap favicon) {
            // The URL says which page the run actually tested, so a block or
            // consent page is visible in the log instead of invisible.
            Log.i(TAG, "[MyTube] harness page=" + url);
            // Document-start injection: ahead of the page's own scripts, which
            // is where the app injects the bundle too. The callback reports
            // whether the bundle evaluated at all, so a bundle the WebView
            // cannot parse does not look like a bundle that ran and did nothing.
            view.evaluateJavascript(
                script, result -> Log.i(TAG, "[MyTube] harness injected=" + result));
          }
        });

    setContentView(webView);
    Log.i(TAG, "[MyTube] harness bundle=" + bundle.length() + " chars, loading " + TV_URL);
    webView.loadUrl(TV_URL);
  }

  @Override
  protected void onDestroy() {
    if (webView != null) {
      webView.destroy();
    }
    super.onDestroy();
  }

  /** Reads one asset into memory; the bundle is a single ~120 KB file. */
  private String readAsset(String name) throws IOException {
    AssetManager assets = getAssets();
    try (InputStream input = assets.open(name);
        ByteArrayOutputStream output = new ByteArrayOutputStream()) {
      byte[] buffer = new byte[64 * 1024];
      int read = input.read(buffer);
      while (read != -1) {
        output.write(buffer, 0, read);
        read = input.read(buffer);
      }
      return output.toString(StandardCharsets.UTF_8.name());
    }
  }
}
