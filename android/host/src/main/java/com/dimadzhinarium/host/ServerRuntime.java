package com.dimadzhinarium.host;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.res.AssetManager;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.LinkedList;
import java.util.Map;
import java.util.concurrent.TimeUnit;

/**
 * Управление процессом игрового сервера «Димаджинариума» внутри приложения-хоста.
 *
 * Сервер — это исходники dimadzhinarium/src (без внешних зависимостей: node:http,
 * node:sqlite, node:fs, node:crypto) + schema.sql. Запускается встроенным Node.js
 * (Termux-сборка под arm64), лежащим в nativeLibraryDir как libdimnode.so.
 * Приложение только запускает процесс и показывает его лог; игровая логика и API —
 * те же, что у настольного сервера. Банк LQUIZ в APK не входит, поэтому ботовые
 * команды недоступны (они требуют банк) — игра идёт людьми.
 */
final class ServerRuntime {

    interface Listener {
        void onUpdate();
    }

    private static final Object LOCK = new Object();
    private static final LinkedList<String> LOG = new LinkedList<>();
    private static final int MAX_LOG = 500;

    private static Process process;
    private static Thread readerThread;
    private static Thread exitThread;

    private static volatile boolean running = false;
    private static volatile int exitCode = 0;
    private static volatile String phase = "Остановлен";
    private static volatile int port = 3010;
    private static volatile String adminToken = "";
    private static volatile Listener listener;

    private ServerRuntime() {}

    static void setListener(Listener l) {
        listener = l;
    }

    private static void notifyUi() {
        Listener l = listener;
        if (l != null) l.onUpdate();
    }

    static void log(String line) {
        synchronized (LOG) {
            LOG.addLast(line);
            while (LOG.size() > MAX_LOG) LOG.removeFirst();
        }
        notifyUi();
    }

    static String logText() {
        synchronized (LOG) {
            StringBuilder sb = new StringBuilder();
            for (String s : LOG) sb.append(s).append('\n');
            return sb.toString();
        }
    }

    static boolean isRunning() {
        return running;
    }

    static String getPhase() {
        return phase;
    }

    static int getPort() {
        return port;
    }

    static String getAdminToken() {
        return adminToken;
    }

    static int getExitCode() {
        return exitCode;
    }

    /** Копирует исходники сервера из assets в filesDir/host/server (раскладка как в репозитории). */
    static void ensureAssets(Context ctx) throws IOException {
        File filesDir = ctx.getFilesDir();
        File serverDir = new File(filesDir, "host/server");
        if (!serverDir.exists() && !serverDir.mkdirs()) {
            throw new IOException("Не удалось создать " + serverDir);
        }
        copyAssetDir(ctx.getAssets(), "server", serverDir);
    }

    private static void copyAssetDir(AssetManager am, String assetDir, File targetDir) throws IOException {
        String[] items;
        try {
            items = am.list(assetDir);
        } catch (IOException e) {
            throw new IOException("Нет ассетов " + assetDir + ": " + e.getMessage());
        }
        if (items == null || items.length == 0) {
            // не каталог, а файл
            copyAsset(am, assetDir, targetDir);
            return;
        }
        if (!targetDir.exists() && !targetDir.mkdirs()) {
            throw new IOException("Не удалось создать " + targetDir);
        }
        for (String name : items) {
            copyAssetDir(am, assetDir + "/" + name, new File(targetDir, name));
        }
    }

    private static void copyAsset(AssetManager am, String assetPath, File target) throws IOException {
        File parent = target.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw new IOException("Не удалось создать " + parent);
        }
        try (InputStream in = am.open(assetPath);
             OutputStream out = new FileOutputStream(target)) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        }
    }

    static void start(Context ctx, int p, String token) {
        synchronized (LOCK) {
            if (running || (process != null && process.isAlive())) return;
            port = p;
            adminToken = token;
            exitCode = 0;
            synchronized (LOG) {
                LOG.clear();
            }
            phase = "Подготовка файлов…";
            notifyUi();
        }

        final Context appCtx = ctx.getApplicationContext();
        Thread starter = new Thread(() -> {
            try {
                ensureAssets(appCtx);

                phase = "Запуск Node.js…";
                notifyUi();

                ApplicationInfo ai = appCtx.getApplicationInfo();
                File nodeBin = new File(ai.nativeLibraryDir, "libdimnode.so");
                File runtimeDir = new File(appCtx.getFilesDir(), "host/server");
                File serverJs = new File(runtimeDir, "src/server.mjs");
                if (!nodeBin.exists()) {
                    throw new IOException("Не найден бинарник Node.js: " + nodeBin);
                }
                if (!serverJs.exists()) {
                    throw new IOException("Не найдены исходники сервера: " + serverJs);
                }

                File hostDir = new File(appCtx.getFilesDir(), "host");
                File dbFile = new File(hostDir, "dimadzhinarium.db");
                File mediaDir = new File(hostDir, "media");

                ProcessBuilder pb = new ProcessBuilder(nodeBin.getAbsolutePath(), serverJs.getAbsolutePath());
                pb.redirectErrorStream(true);
                pb.directory(runtimeDir);

                Map<String, String> env = pb.environment();
                env.put("LD_LIBRARY_PATH", ai.nativeLibraryDir);
                env.put("HOME", appCtx.getFilesDir().getAbsolutePath());
                env.put("TMPDIR", appCtx.getCacheDir().getAbsolutePath());
                env.put("NODE_ENV", "production");
                env.put("NODE_OPTIONS", "--no-warnings");
                env.put("PORT", String.valueOf(p));
                env.put("HOST", "0.0.0.0");
                env.put("ADMIN_TOKEN", token);
                env.put("DIM_DB", dbFile.getAbsolutePath());
                env.put("DIM_MEDIA_DIR", mediaDir.getAbsolutePath());

                final Process proc = pb.start();
                synchronized (LOCK) {
                    process = proc;
                    running = true;
                }
                phase = "Сервер запускается…";
                notifyUi();

                readerThread = new Thread(() -> {
                    try (BufferedReader br = new BufferedReader(
                            new InputStreamReader(proc.getInputStream(), StandardCharsets.UTF_8))) {
                        String line;
                        while ((line = br.readLine()) != null) {
                            log(line);
                            if (line.contains("Димаджинариум: http")) {
                                phase = "Сервер работает";
                                notifyUi();
                            }
                        }
                    } catch (IOException ignored) {
                        // поток закрылся при остановке процесса
                    }
                }, "dim-server-reader");
                readerThread.start();

                exitThread = new Thread(() -> {
                    int code;
                    try {
                        code = proc.waitFor();
                    } catch (InterruptedException e) {
                        code = -1;
                    }
                    synchronized (LOCK) {
                        if (process == proc) {
                            process = null;
                            running = false;
                            exitCode = code;
                        }
                    }
                    if (!"Остановлен вручную".equals(phase)) {
                        phase = "Остановлен (код " + code + ")";
                    }
                    notifyUi();
                }, "dim-server-waiter");
                exitThread.start();

            } catch (Throwable t) {
                log("❌ " + t);
                synchronized (LOCK) {
                    running = false;
                    process = null;
                }
                phase = "Ошибка запуска: " + t.getMessage();
                notifyUi();
            }
        }, "dim-starter");
        starter.start();
    }

    static void stop() {
        Process proc;
        synchronized (LOCK) {
            proc = process;
        }
        if (proc != null) {
            phase = "Остановлен вручную";
            proc.destroy();
            try {
                if (!proc.waitFor(3, TimeUnit.SECONDS)) {
                    proc.destroyForcibly();
                }
            } catch (InterruptedException ignored) {
                proc.destroyForcibly();
            }
        }
    }
}
