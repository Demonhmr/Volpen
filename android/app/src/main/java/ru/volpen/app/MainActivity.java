package ru.volpen.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.util.Base64;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedDispatcher;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

/**
 * Игра — это веб-приложение с сайта (тот же код, что и в браузере).
 * Здесь только «оболочка»: окно на весь экран, системные полосы, кнопка «Назад»,
 * меню «Поделиться» для картинки карты, документы поверх игры и экран «нет связи».
 */
public class MainActivity extends Activity {

    private static final String BACK_JS =
        "(function(){" +
        " var d=document.querySelector('dialog[open]'); if(d){d.close();return 'h';}" +
        " var ob=document.getElementById('onboard');" +
        " if(ob&&!ob.hidden){document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return 'h';}" +
        " var h=location.hash.slice(1);" +
        " if(h&&h!=='game'&&h!=='login'){location.hash='#game';return 'h';}" +
        " return 'exit';" +
        "})()";

    private WebView web;          // игра
    private WebView docWeb;       // документы (соглашение, политика…) поверх игры
    private View docLayer;
    private View errorLayer;
    private View statusBg, navBg;
    private String bridgeJs = "";
    private boolean loadFailed;
    private String lastPayUrl;    // последняя открытая страница оплаты
    private boolean payInBrowser; // оплата ушла в браузер — по возвращении проверить счёт

    // ---------------------------------------------------------------- запуск

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        bridgeJs = readAsset("bridge.js").replace("%%VER%%", BuildConfig.VERSION_NAME);
        buildUi();
        setupEdgeToEdge();
        setupBack();

        if (saved != null && web.restoreState(saved) != null) return;
        web.loadUrl(urlFromIntent(getIntent()));
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        Uri data = intent.getData();
        if (data != null && isGameUrl(data)) {   // ссылка-приглашение пришла, когда игра уже открыта
            closeDoc();
            web.loadUrl(data.toString());
        }
    }

    private String urlFromIntent(Intent intent) {
        Uri data = intent != null ? intent.getData() : null;
        if (data != null && isGameUrl(data)) return data.toString();
        return BuildConfig.START_URL + "#game";
    }

    @Override protected void onResume() {
        super.onResume();
        web.onResume();
        if (docWeb != null) docWeb.onResume();
        if (payInBrowser) {   // вернулись из браузера после оплаты: игра покажет «Проверяем оплату…»
            payInBrowser = false;
            closeDoc();
            web.loadUrl(BuildConfig.START_URL + "?pay=check#wallet");
        }
    }
    @Override protected void onPause() { web.onPause(); if (docWeb != null) docWeb.onPause(); super.onPause(); }
    @Override protected void onSaveInstanceState(Bundle out) { super.onSaveInstanceState(out); web.saveState(out); }

    @Override
    protected void onDestroy() {
        if (web != null) web.destroy();
        if (docWeb != null) docWeb.destroy();
        super.onDestroy();
    }

    // ---------------------------------------------------------------- экран

    private int dp(float v) { return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics())); }

    private void buildUi() {
        int night2 = getColor(R.color.night2);

        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setBackgroundColor(night2);

        statusBg = new View(this);
        statusBg.setBackgroundColor(getColor(R.color.band));
        column.addView(statusBg, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0));

        FrameLayout content = new FrameLayout(this);
        column.addView(content, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        navBg = new View(this);
        navBg.setBackgroundColor(night2);
        column.addView(navBg, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0));

        web = makeWebView(true);
        web.addJavascriptInterface(new Bridge(), "MKAndroid");
        content.addView(web, new FrameLayout.LayoutParams(-1, -1));

        docLayer = buildDocLayer();
        docLayer.setVisibility(View.GONE);
        content.addView(docLayer, new FrameLayout.LayoutParams(-1, -1));

        errorLayer = buildErrorLayer();
        errorLayer.setVisibility(View.GONE);
        content.addView(errorLayer, new FrameLayout.LayoutParams(-1, -1));

        setContentView(column);
    }

    @SuppressLint("SetJavaScriptEnabled")
    private WebView makeWebView(boolean main) {
        WebView w = new WebView(this);
        w.setBackgroundColor(getColor(R.color.night2));
        w.setOverScrollMode(View.OVER_SCROLL_NEVER);
        WebSettings s = w.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);           // вход и настройки игры хранятся в localStorage
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);                     // вёрстка карт рассчитана на обычный размер шрифта
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportMultipleWindows(false);     // target="_blank" — в том же окне, разбираем в shouldOverrideUrlLoading
        s.setUserAgentString(s.getUserAgentString() + " MKAndroid/" + BuildConfig.VERSION_NAME);
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);

        w.setWebChromeClient(new WebChromeClient());   // нужен, чтобы работали alert/confirm
        w.setWebViewClient(main ? new GameClient() : new DocClient());
        w.setDownloadListener((url, ua, cd, mime, len) -> {
            if (url.startsWith("http")) openExternal(Uri.parse(url));
        });
        return w;
    }

    private View buildDocLayer() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setBackgroundColor(Color.WHITE);
        box.setClickable(true);

        TextView back = new TextView(this);
        back.setText(R.string.doc_back);
        back.setTextColor(Color.WHITE);
        back.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        back.setTypeface(Typeface.DEFAULT_BOLD);
        back.setGravity(Gravity.CENTER_VERTICAL);
        back.setPadding(dp(16), 0, dp(16), 0);
        back.setBackgroundColor(getColor(R.color.band));
        back.setOnClickListener(v -> closeDoc());
        box.addView(back, new LinearLayout.LayoutParams(-1, dp(52)));
        return box;
    }

    private View buildErrorLayer() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setPadding(dp(32), dp(32), dp(32), dp(32));
        box.setBackgroundColor(getColor(R.color.night2));
        box.setClickable(true);

        ImageView img = new ImageView(this);
        img.setImageResource(R.mipmap.ic_launcher);
        box.addView(img, new LinearLayout.LayoutParams(dp(96), dp(96)));

        TextView title = new TextView(this);
        title.setText("Нет связи с игрой");
        title.setTextColor(Color.WHITE);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        title.setTypeface(Typeface.SERIF, Typeface.BOLD);
        title.setGravity(Gravity.CENTER);
        title.setPadding(0, dp(20), 0, dp(8));
        box.addView(title);

        TextView text = new TextView(this);
        text.setText("Проверьте интернет и попробуйте ещё раз.\nПосле первого запуска игра открывается и без сети — новые карты придут, когда связь вернётся.");
        text.setTextColor(0xFFBDB2DF);
        text.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        text.setGravity(Gravity.CENTER);
        box.addView(text);

        Button retry = new Button(this);
        retry.setText("Повторить");
        retry.setAllCaps(false);
        retry.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-2, -2);
        lp.topMargin = dp(24);
        box.addView(retry, lp);
        retry.setOnClickListener(v -> {
            errorLayer.setVisibility(View.GONE);
            String url = web.getUrl();
            if (url == null || url.startsWith("about:") || url.startsWith("data:")) web.loadUrl(BuildConfig.START_URL + "#game");
            else web.reload();
        });
        return box;
    }

    /** Android 15+ рисует приложение под системными полосами — подкладываем под них цветные полоски сами. */
    private void setupEdgeToEdge() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return;   // до Android 11 цвета полос берутся из темы
        getWindow().setDecorFitsSystemWindows(false);
        WindowInsetsController c = getWindow().getInsetsController();
        if (c != null) c.setSystemBarsAppearance(0,
            WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
        View column = (View) statusBg.getParent();
        column.setOnApplyWindowInsetsListener((v, insets) -> {
            Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            Insets ime = insets.getInsets(WindowInsets.Type.ime());
            setHeight(statusBg, bars.top);
            setHeight(navBg, Math.max(bars.bottom, ime.bottom));   // клавиатура не закрывает поле телефона
            v.setPadding(bars.left, 0, bars.right, 0);
            return WindowInsets.CONSUMED;
        });
    }

    private static void setHeight(View v, int h) {
        ViewGroup.LayoutParams lp = v.getLayoutParams();
        if (lp.height != h) { lp.height = h; v.setLayoutParams(lp); }
    }

    // ---------------------------------------------------------------- «Назад»

    private void setupBack() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() { handleBack(); }   // Android 12 и старше

    private void handleBack() {
        if (docLayer.getVisibility() == View.VISIBLE) {
            if (docWeb != null && docWeb.canGoBack()) docWeb.goBack(); else closeDoc();
            return;
        }
        if (errorLayer.getVisibility() == View.VISIBLE) { moveTaskToBack(true); return; }
        Uri u = web.getUrl() != null ? Uri.parse(web.getUrl()) : null;
        if (u == null || !isGameUrl(u)) {   // ушли со страницы игры (оплата и т. п.)
            if (web.canGoBack()) web.goBack(); else web.loadUrl(BuildConfig.START_URL + "#game");
            return;
        }
        // внутри игры: закрыть окно → вернуться на экран игры → свернуть приложение
        web.evaluateJavascript(BACK_JS, res -> {
            if (res == null || res.contains("exit")) moveTaskToBack(true);
        });
    }

    // ---------------------------------------------------------------- ссылки

    private static boolean isSiteHost(Uri u) {
        String h = u.getHost();
        return h != null && (h.equals(BuildConfig.SITE_HOST) || h.equals("www." + BuildConfig.SITE_HOST));
    }

    private static boolean isGameUrl(Uri u) {
        String p = u.getPath();
        return "https".equals(u.getScheme()) && isSiteHost(u) && p != null && p.startsWith("/app");
    }

    private static boolean isPaymentHost(Uri u) {
        String h = u.getHost();
        return h != null && (h.endsWith("robokassa.ru") || h.endsWith("robokassa.com"));
    }

    private void openDoc(String url) {
        if (docWeb == null) {
            docWeb = makeWebView(false);
            ((LinearLayout) docLayer).addView(docWeb, new LinearLayout.LayoutParams(-1, 0, 1f));
        }
        docWeb.loadUrl(url);
        docLayer.setVisibility(View.VISIBLE);
    }

    private void closeDoc() {
        if (docLayer.getVisibility() != View.VISIBLE) return;
        docLayer.setVisibility(View.GONE);
        if (docWeb != null) { docWeb.loadUrl("about:blank"); docWeb.clearHistory(); }
    }

    private boolean openExternal(Uri uri) {
        try {
            Intent i;
            if ("intent".equals(uri.getScheme())) {   // ссылки банков из СБП и т. п.
                i = Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME);
                i.addCategory(Intent.CATEGORY_BROWSABLE);
                i.setComponent(null);
                i.setSelector(null);
                try { startActivity(i); return true; } catch (ActivityNotFoundException e) {
                    String fb = i.getStringExtra("browser_fallback_url");
                    if (fb == null) throw e;
                    i = new Intent(Intent.ACTION_VIEW, Uri.parse(fb));
                }
            } else {
                i = new Intent(Intent.ACTION_VIEW, uri);
            }
            i.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(i);
            return true;
        } catch (Exception e) {
            Toast.makeText(this, R.string.no_app, Toast.LENGTH_SHORT).show();
            return false;
        }
    }

    /** Решает, где открыть ссылку. true — открыли сами, WebView грузить не должен. */
    private boolean route(WebView view, WebResourceRequest req) {
        Uri u = req.getUrl();
        String scheme = u.getScheme();
        if (!"http".equals(scheme) && !"https".equals(scheme)) { openExternal(u); return true; }   // tel:, mailto:, intent:, банки
        if (view == docWeb) {
            if (isSiteHost(u) && !isGameUrl(u)) return false;
            if (isGameUrl(u)) { closeDoc(); return true; }   // «вернуться в игру» со страницы документа
            openExternal(u); return true;
        }
        if (isGameUrl(u)) return false;
        if (isSiteHost(u)) { openDoc(u.toString()); return true; }   // соглашение, политика, оферта — поверх игры
        if (isPaymentHost(u)) { lastPayUrl = u.toString(); return false; }   // страница оплаты — внутри
        // уже ушли с игры на оплату: страницы банка (3-D Secure, СБП) — тоже внутри, даже после нажатия кнопки,
        // иначе форма банка ушла бы в браузер без своих данных
        String cur = view.getUrl();
        if (cur != null && cur.startsWith("http") && !isGameUrl(Uri.parse(cur))) return false;
        if (!req.hasGesture() || req.isRedirect()) return false;
        openExternal(u); return true;   // прочие сайты, на которые нажал человек, — в браузере
    }

    private class GameClient extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) { return route(view, req); }

        @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) { loadFailed = false; }

        @Override public void onPageCommitVisible(WebView view, String url) { inject(view, url); }

        @Override public void onPageFinished(WebView view, String url) {
            inject(view, url);
            if (!loadFailed) errorLayer.setVisibility(View.GONE);
        }

        @Override public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
            if (!req.isForMainFrame()) return;
            loadFailed = true;
            errorLayer.setVisibility(View.VISIBLE);
        }

        @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            recreate();   // движок страницы упал — перезапускаем экран вместо падения приложения
            return true;
        }

        /** Сертификат не прошёл проверку. Никогда не пропускаем такую страницу. Если это оплата —
         *  открываем её в браузере телефона, а когда человек вернётся, игра проверит счёт. */
        @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            handler.cancel();
            String url = error.getUrl();
            if (url == null || !isPaymentHost(Uri.parse(url)) || lastPayUrl == null || payInBrowser) return;
            if (openExternal(Uri.parse(lastPayUrl))) {
                payInBrowser = true;
                Toast.makeText(MainActivity.this, R.string.pay_in_browser, Toast.LENGTH_LONG).show();
            }
            if (!isGameUrl(Uri.parse(String.valueOf(view.getUrl())))) view.loadUrl(BuildConfig.START_URL + "#wallet");
        }

        private void inject(WebView view, String url) {
            if (url != null && isGameUrl(Uri.parse(url))) view.evaluateJavascript(bridgeJs, null);
        }
    }

    private class DocClient extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) { return route(view, req); }
        @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) { recreate(); return true; }
    }

    // ---------------------------------------------------------------- мост для страницы (window.MKAndroid)

    private class Bridge {
        /** Картинка карты / итогов недели → системное меню «Поделиться». */
        @android.webkit.JavascriptInterface
        public boolean shareFile(String base64, String mime, String name, String text) {
            try {
                byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                File dir = new File(getCacheDir(), ShareProvider.DIR);
                if (!dir.exists() && !dir.mkdirs()) return false;
                File[] old = dir.listFiles();
                if (old != null) for (File f : old) //noinspection ResultOfMethodCallIgnored
                    f.delete();
                String safe = name == null ? "card.jpg" : name.replaceAll("[^A-Za-z0-9._-]", "_");
                if (safe.isEmpty()) safe = "card.jpg";
                File out = new File(dir, safe);
                try (FileOutputStream fo = new FileOutputStream(out)) { fo.write(bytes); }

                Uri uri = Uri.parse("content://" + getPackageName() + ".share/" + Uri.encode(safe));
                String type = mime == null || mime.isEmpty() ? "image/jpeg" : mime;
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType(type);
                send.putExtra(Intent.EXTRA_STREAM, uri);
                if (text != null && !text.isEmpty()) send.putExtra(Intent.EXTRA_TEXT, text);
                send.setClipData(ClipData.newUri(getContentResolver(), safe, uri));
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                runOnUiThread(() -> startActivity(Intent.createChooser(send, getString(R.string.share_card))));
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        /** Ссылка-приглашение → «Поделиться» текстом. */
        @android.webkit.JavascriptInterface
        public void shareText(String text, String title) {
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("text/plain");
            send.putExtra(Intent.EXTRA_TEXT, text == null ? "" : text);
            if (title != null && !title.isEmpty()) send.putExtra(Intent.EXTRA_SUBJECT, title);
            runOnUiThread(() -> startActivity(Intent.createChooser(send, getString(R.string.share_invite))));
        }

        @android.webkit.JavascriptInterface
        public boolean copyText(String text) {
            runOnUiThread(() -> {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("link", text == null ? "" : text));
            });
            return true;
        }

        @android.webkit.JavascriptInterface
        public String version() { return BuildConfig.VERSION_NAME; }
    }

    private String readAsset(String name) {
        try (InputStream in = getAssets().open(name); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return out.toString(StandardCharsets.UTF_8.name());
        } catch (Exception e) {
            return "";
        }
    }
}
