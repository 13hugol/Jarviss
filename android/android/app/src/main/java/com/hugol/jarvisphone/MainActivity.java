package com.hugol.jarvisphone;

import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.webkit.WebView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final int BG_COLOR = Color.parseColor("#051214");
    public static volatile String pendingAction = "";
    public static volatile String pendingUtterance = "";
    private static volatile MainActivity activeInstance = null;

    public static void dispatchHangUp() {
        MainActivity inst = activeInstance;
        if (inst == null || inst.bridge == null) return;
        WebView wv = inst.bridge.getWebView();
        if (wv != null) {
            wv.post(() -> wv.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('jarvis-hangup'))", null));
        }
    }

    private void captureIntent(Intent intent, boolean dispatchNow) {
        if (intent == null) return;
        String action = intent.getStringExtra("jarvis_action");
        String utt = intent.getStringExtra("jarvis_utterance");
        if (action == null || action.isEmpty()) {
            String ia = intent.getAction();
            if (Intent.ACTION_ASSIST.equals(ia) || Intent.ACTION_VOICE_COMMAND.equals(ia)) {
                action = "live";
            }
        }
        if (action != null && !action.isEmpty()) {
            pendingAction = action;
            pendingUtterance = utt != null ? utt : "";
            if (dispatchNow) dispatchPendingAction();
        }
    }

    private void dispatchPendingAction() {
        if (bridge == null) return;
        final String act = pendingAction;
        final String utt = pendingUtterance;
        if (act == null || act.isEmpty()) return;
        WebView wv = bridge.getWebView();
        if (wv != null) {
            String detailJson = "{\"action\":" + org.json.JSONObject.quote(act)
                + ",\"text\":" + org.json.JSONObject.quote(utt != null ? utt : "") + "}";
            wv.post(() -> wv.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('jarvis-launch-action',{detail:" + detailJson + "}))", null));
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Must register custom plugins before super.onCreate() builds the Capacitor Bridge.
        registerPlugin(JarvisDevicePlugin.class);
        super.onCreate(savedInstanceState);
        activeInstance = this;

        Window window = getWindow();
        if (window != null) {
            View decor = window.getDecorView();
            decor.setBackgroundColor(BG_COLOR);
            WindowInsetsControllerCompat controller = new WindowInsetsControllerCompat(window, decor);
            controller.setAppearanceLightStatusBars(false);
            controller.setAppearanceLightNavigationBars(false);
        }

        if (bridge != null) {
            WebView webView = bridge.getWebView();
            if (webView != null) {
                webView.setBackgroundColor(BG_COLOR);
            }
        }

        View content = findViewById(android.R.id.content);
        if (content != null) {
            content.setBackgroundColor(BG_COLOR);
            ViewCompat.setOnApplyWindowInsetsListener(content, (view, insets) -> {
                Insets bars = insets.getInsets(
                    WindowInsetsCompat.Type.systemBars()
                        | WindowInsetsCompat.Type.displayCutout()
                        | WindowInsetsCompat.Type.ime()
                );
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsetsCompat.CONSUMED;
            });
            ViewCompat.requestApplyInsets(content);
        }
        // Cold start leaves pendingAction for boot() -> consumeLaunchAction() so WebView doesn't miss it.
        captureIntent(getIntent(), false);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        captureIntent(intent, true);
    }

    @Override
    public void onPause() {
        super.onPause();
        keepWebViewAliveIfCalling();
    }

    @Override
    public void onStop() {
        super.onStop();
        keepWebViewAliveIfCalling();
    }

    @Override
    public void onDestroy() {
        if (activeInstance == this) activeInstance = null;
        super.onDestroy();
    }

    private void keepWebViewAliveIfCalling() {
        if (!JarvisCallService.isRunning || bridge == null) return;
        WebView wv = bridge.getWebView();
        if (wv != null) {
            // Prevent Android/Capacitor from throttling WebAudio mic capture & WebSocket timers during an active call.
            wv.onResume();
            wv.resumeTimers();
        }
    }
}
