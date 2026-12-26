package com.dimadzhinarium.host;

import android.app.Activity;
import android.os.Bundle;
import android.view.WindowManager;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * Встроенная страница сервера (админка, экран зала, страница команды) внутри
 * приложения-хоста.
 *
 * Открывать админку в системном браузере на телефоне-хосте опасно: браузер
 * становится foreground-приложением, хост уходит в фон, и вендорские
 * power-менеджеры (OnePlus/OxygenOS OplusHansManager и аналоги) могут заморозить
 * процесс вместе с сервером. Внутренняя Activity держит приложение в foreground.
 */
public class WebActivity extends Activity {

    static final String EXTRA_PATH = "path";
    static final String EXTRA_TITLE = "title";

    private WebView webView;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        String path = getIntent().getStringExtra(EXTRA_PATH);
        if (path == null || path.isEmpty()) path = "/";
        String title = getIntent().getStringExtra(EXTRA_TITLE);
        if (title != null && !title.isEmpty()) setTitle(title);

        webView = new WebView(this);
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setLoadWithOverviewMode(true);
        ws.setUseWideViewPort(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        // JS alert/confirm в админке без WebChromeClient не показываются.
        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new WebViewClient());

        setContentView(webView);
        webView.loadUrl("http://127.0.0.1:" + ServerRuntime.getPort() + path);
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.loadUrl("about:blank");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
