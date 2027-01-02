package com.dimadzhinarium.host;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.List;
import java.util.Locale;

/**
 * «Димаджинариум хост» — игровой сервер на телефоне.
 *
 * Запускает встроенный Node.js с исходниками dimadzhinarium (без внешних
 * зависимостей) и раздаёт страницы команды/админки/экрана зала по Wi-Fi или
 * hotspot телефона. Банк LQUIZ в APK не входит, поэтому ботовые команды
 * недоступны — играют люди: команды заходят со своих телефонов (браузер или
 * клиентское приложение), ведущий открывает админку прямо здесь.
 */
public class MainActivity extends Activity {

    private static final String PREFS = "dimadzhinarium_host";
    private static final String KEY_PORT = "port";
    private static final String KEY_TOKEN = "token";

    private static final int COLOR_BG = Color.parseColor("#F8FAFC");
    private static final int COLOR_PRIMARY = Color.parseColor("#0F766E");
    private static final int COLOR_TEXT = Color.parseColor("#0F172A");
    private static final int COLOR_MUTED = Color.parseColor("#64748B");

    private SharedPreferences prefs;
    private EditText portInput;
    private EditText tokenInput;
    private Button startBtn;
    private Button stopBtn;
    private Button adminBtn;
    private Button screenBtn;
    private Button viewerBtn;
    private Button clientBtn;
    private TextView statusText;
    private TextView addressesText;
    private TextView logText;
    private ScrollView logScroll;
    private String lastLog = "";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setStatusBarColor(COLOR_PRIMARY);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(COLOR_BG);

        // Шапка
        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.VERTICAL);
        header.setBackgroundColor(COLOR_PRIMARY);
        header.setPadding(dp(20), dp(16), dp(20), dp(14));

        TextView title = new TextView(this);
        title.setText("Димаджинариум · хост");
        title.setTextColor(Color.WHITE);
        title.setTextSize(22);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        header.addView(title);

        TextView subtitle = new TextView(this);
        subtitle.setText("Сервер на телефоне · игроки по Wi-Fi");
        subtitle.setTextColor(Color.parseColor("#CCFBF1"));
        subtitle.setTextSize(13);
        header.addView(subtitle);
        root.addView(header, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        ScrollView scroll = new ScrollView(this);
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(16), dp(12), dp(16), dp(20));

        // Статус
        statusText = new TextView(this);
        statusText.setTextSize(15);
        statusText.setTypeface(Typeface.DEFAULT_BOLD);
        statusText.setTextColor(COLOR_TEXT);
        statusText.setPadding(dp(12), dp(10), dp(12), dp(10));
        statusText.setBackgroundColor(Color.WHITE);
        content.addView(statusText);

        // Настройки
        content.addView(label("Порт"));
        portInput = input(String.valueOf(prefs.getInt(KEY_PORT, 3010)));
        portInput.setInputType(InputType.TYPE_CLASS_NUMBER);
        content.addView(portInput);

        content.addView(label("Токен админки"));
        String savedToken = prefs.getString(KEY_TOKEN, "");
        if (savedToken == null || savedToken.isEmpty()) {
            savedToken = newToken();
            prefs.edit().putString(KEY_TOKEN, savedToken).apply();
        }
        tokenInput = input(savedToken);
        tokenInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        content.addView(tokenInput);

        // Кнопки запуска/остановки
        LinearLayout row1 = new LinearLayout(this);
        row1.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams half = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        half.topMargin = dp(14);
        startBtn = button("▶ Запустить сервер", COLOR_PRIMARY, Color.WHITE);
        startBtn.setOnClickListener(v -> startServer());
        row1.addView(startBtn, half);
        LinearLayout.LayoutParams half2 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        half2.topMargin = dp(14);
        half2.leftMargin = dp(8);
        stopBtn = button("■ Остановить", Color.parseColor("#E2E8F0"), COLOR_TEXT);
        stopBtn.setOnClickListener(v -> stopServer());
        row1.addView(stopBtn, half2);
        content.addView(row1);

        // Кнопки открытия страниц (внутри приложения — хост остаётся foreground)
        adminBtn = button("🛠 Админка ведущего", Color.parseColor("#E2E8F0"), COLOR_TEXT);
        adminBtn.setOnClickListener(v -> openWeb("/admin?token=" + tokenInput.getText().toString().trim(), "Админка"));
        content.addView(adminBtn, fullLp(dp(10)));

        screenBtn = button("📺 Экран зала", Color.parseColor("#E2E8F0"), COLOR_TEXT);
        screenBtn.setOnClickListener(v -> openWeb("/screen", "Экран зала"));
        content.addView(screenBtn, fullLp(dp(8)));

        viewerBtn = button("👀 Просмотр для зрителей", Color.parseColor("#E2E8F0"), COLOR_TEXT);
        viewerBtn.setOnClickListener(v -> openWeb("/view", "Просмотр"));
        content.addView(viewerBtn, fullLp(dp(8)));

        clientBtn = button("📱 Страница команды (на этом телефоне)", Color.parseColor("#E2E8F0"), COLOR_TEXT);
        clientBtn.setOnClickListener(v -> openWeb("/", "Команда"));
        content.addView(clientBtn, fullLp(dp(8)));

        // Адреса для игроков
        content.addView(label("Адреса для игроков"));
        addressesText = new TextView(this);
        addressesText.setTextSize(14);
        addressesText.setTextColor(COLOR_TEXT);
        addressesText.setPadding(dp(12), dp(10), dp(12), dp(10));
        addressesText.setBackgroundColor(Color.WHITE);
        addressesText.setText("Запустите сервер, чтобы увидеть адреса.");
        content.addView(addressesText);

        TextView addrHint = hint("Игроки в той же Wi-Fi сети открывают адрес в браузере или в клиентском приложении "
                + "«Димаджинариум» (там: адрес сервера, комната, название команды).\n"
                + "Комната по умолчанию — main (адрес http://IP:ПОРТ/). Другие комнаты создаются в админке "
                + "(«Создать комнату»): её адрес — http://IP:ПОРТ/r/<код>, экран — /screen?room=<код>, просмотр — /view?room=<код>.\n"
                + "Ботовые команды в этом APK недоступны (для них нужен банк LQUIZ) — играют люди.");
        content.addView(addrHint);

        // Лог сервера
        content.addView(label("Лог сервера"));
        logScroll = new ScrollView(this);
        logScroll.setBackgroundColor(Color.parseColor("#0F172A"));
        logScroll.setPadding(dp(8), dp(8), dp(8), dp(8));
        LinearLayout.LayoutParams logLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(190));
        logText = new TextView(this);
        logText.setTextSize(11);
        logText.setTextColor(Color.parseColor("#E2E8F0"));
        logText.setTypeface(Typeface.MONOSPACE);
        logText.setText("");
        logScroll.addView(logText);
        content.addView(logScroll, logLp);

        TextView footer = hint("Совет: держите это приложение открытым на экране (или подключите зарядку) — "
                + "вендорские power-менеджеры (OnePlus/OxygenOS и др.) могут заморозить фоновый процесс даже с "
                + "foreground-сервисом. Админку и экран зала открывайте кнопками выше — они внутри приложения.");
        content.addView(footer);

        scroll.addView(content);
        root.addView(scroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        setContentView(root);
        refresh();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private TextView label(String text) {
        TextView v = new TextView(this);
        v.setText(text);
        v.setTextColor(COLOR_TEXT);
        v.setTextSize(14);
        v.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(14);
        lp.bottomMargin = dp(6);
        v.setLayoutParams(lp);
        return v;
    }

    private TextView hint(String text) {
        TextView v = new TextView(this);
        v.setText(text);
        v.setTextColor(COLOR_MUTED);
        v.setTextSize(12);
        v.setLineSpacing(0, 1.15f);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(6);
        v.setLayoutParams(lp);
        return v;
    }

    private EditText input(String value) {
        EditText e = new EditText(this);
        e.setText(value);
        e.setTextSize(16);
        e.setTextColor(COLOR_TEXT);
        e.setSingleLine(true);
        e.setPadding(dp(12), dp(10), dp(12), dp(10));
        e.setBackgroundColor(Color.WHITE);
        return e;
    }

    private Button button(String text, int bg, int fg) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextSize(15);
        b.setTextColor(fg);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setBackgroundColor(bg);
        b.setPadding(dp(12), dp(10), dp(12), dp(10));
        return b;
    }

    private LinearLayout.LayoutParams fullLp(int topMargin) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = topMargin;
        return lp;
    }

    private static String newToken() {
        byte[] b = new byte[4];
        new SecureRandom().nextBytes(b);
        StringBuilder sb = new StringBuilder();
        for (byte x : b) sb.append(String.format(Locale.ROOT, "%02x", x));
        return sb.toString();
    }

    private int readPort() {
        try {
            int p = Integer.parseInt(portInput.getText().toString().trim());
            return p;
        } catch (Exception e) {
            return -1;
        }
    }

    private void startServer() {
        int port = readPort();
        if (port < 1024 || port > 65535) {
            Toast.makeText(this, "Порт: число от 1024 до 65535", Toast.LENGTH_SHORT).show();
            portInput.requestFocus();
            return;
        }
        String token = tokenInput.getText().toString().trim();
        if (token.isEmpty()) {
            token = newToken();
            tokenInput.setText(token);
        }
        prefs.edit().putInt(KEY_PORT, port).putString(KEY_TOKEN, token).apply();

        Intent svc = new Intent(this, ServerService.class)
                .setAction(ServerService.ACTION_START)
                .putExtra(ServerService.EXTRA_PORT, port)
                .putExtra(ServerService.EXTRA_TOKEN, token);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(svc);
        } else {
            startService(svc);
        }
    }

    private void stopServer() {
        Intent svc = new Intent(this, ServerService.class).setAction(ServerService.ACTION_STOP);
        startService(svc);
    }

    private void openWeb(String path, String title) {
        if (!ServerRuntime.isRunning()) {
            Toast.makeText(this, "Сначала запустите сервер", Toast.LENGTH_SHORT).show();
            return;
        }
        startActivity(new Intent(this, WebActivity.class)
                .putExtra(WebActivity.EXTRA_PATH, path)
                .putExtra(WebActivity.EXTRA_TITLE, title));
    }

    private List<String> localIps() {
        List<String> ips = new ArrayList<>();
        try {
            Enumeration<NetworkInterface> nis = NetworkInterface.getNetworkInterfaces();
            if (nis == null) return ips;
            for (NetworkInterface ni : Collections.list(nis)) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                for (InetAddress addr : Collections.list(ni.getInetAddresses())) {
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress() && !addr.isLinkLocalAddress()) {
                        String ip = addr.getHostAddress();
                        if (ip != null && !ips.contains(ip)) ips.add(ip);
                    }
                }
            }
        } catch (Exception ignored) {
            // без списка интерфейсов покажем только localhost
        }
        return ips;
    }

    private void refresh() {
        boolean running = ServerRuntime.isRunning();
        String phase = ServerRuntime.getPhase();
        int port = ServerRuntime.getPort();

        statusText.setText(running ? "● " + phase + " · порт " + port : "○ " + phase);
        statusText.setTextColor(running ? Color.parseColor("#047857") : COLOR_TEXT);
        startBtn.setEnabled(!running);
        stopBtn.setEnabled(running || !phase.equals("Остановлен"));
        adminBtn.setEnabled(running);
        screenBtn.setEnabled(running);
        viewerBtn.setEnabled(running);
        clientBtn.setEnabled(running);
        portInput.setEnabled(!running);
        tokenInput.setEnabled(!running);

        if (running) {
            StringBuilder sb = new StringBuilder();
            sb.append("Комната main: http://127.0.0.1:").append(port).append("/\n");
            List<String> ips = localIps();
            for (String ip : ips) {
                sb.append("Игроки (Wi-Fi): http://").append(ip).append(":").append(port).append("/\n");
            }
            if (ips.isEmpty()) {
                sb.append("Wi-Fi адрес не найден — включите Wi-Fi или точку доступа.\n");
            }
            sb.append("Другие комнаты: http://IP:").append(port).append("/r/<код> · экран /screen?room=<код> · просмотр /view?room=<код>\n");
            sb.append("Админка (в приложении или с ПК): /admin?token=").append(tokenInput.getText().toString().trim());
            addressesText.setText(sb.toString());
        } else {
            addressesText.setText("Запустите сервер, чтобы увидеть адреса.");
        }

        String log = ServerRuntime.logText();
        if (!log.equals(lastLog)) {
            lastLog = log;
            logText.setText(log);
            logScroll.post(() -> logScroll.fullScroll(View.FOCUS_DOWN));
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        ServerRuntime.setListener(() -> runOnUiThread(this::refresh));
        refresh();
    }

    @Override
    protected void onPause() {
        ServerRuntime.setListener(null);
        super.onPause();
    }
}
