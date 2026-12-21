package com.uavusv.platform.module.gimbalcamera.service;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.Base64;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/** One lazy CPU worker, owned by the optical module. No listener or shared credentials. */
final class GreenBoatLocalInference implements AutoCloseable {
    private static final Set<String> SYSTEM_ENV = Set.of("SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP",
            "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PROGRAMDATA", "HOME", "LANG", "SYSTEMDRIVE", "COMSPEC");
    private final Path root;
    private final java.util.concurrent.ScheduledExecutorService watchdog =
            Executors.newSingleThreadScheduledExecutor(task -> {
                Thread thread = new Thread(task, "green-boat-timeout");
                thread.setDaemon(true);
                return thread;
            });
    private Process process;
    private BufferedReader reader;
    private boolean closed;

    GreenBoatLocalInference(Path root) { this.root = root.toAbsolutePath().normalize(); }

    private synchronized Process ensureStarted() throws IOException {
        if (closed) throw new IOException("Inference has stopped");
        if (process == null || !process.isAlive()) {
            Path python = root.resolve(".local-tools/green-boat/venv")
                    .resolve(java.io.File.separatorChar == '\\' ? "Scripts/python.exe" : "bin/python");
            var builder = new ProcessBuilder(python.toString(), "-B", "-X", "utf8",
                    root.resolve("extras/green-boat/web_adapter/server.py").toString(), "--stdio");
            builder.directory(root.toFile()).redirectError(ProcessBuilder.Redirect.INHERIT);
            builder.environment().keySet().removeIf(name -> !SYSTEM_ENV.contains(name.toUpperCase(Locale.ROOT)));
            process = builder.start();
            reader = process.inputReader(StandardCharsets.UTF_8);
        }
        return process;
    }

    // Calls are serialized by the recognition scheduler. A restart discards stale replies.
    String infer(byte[] jpeg) throws IOException {
        if (jpeg.length == 0 || jpeg.length > 3 * 1024 * 1024) throw new IOException("Invalid frame size");
        Process current = ensureStarted();
        var timeout = watchdog.schedule(() -> terminate(current), 35, TimeUnit.SECONDS);
        try {
            var input = current.getOutputStream();
            input.write(Base64.getEncoder().encode(jpeg));
            input.write('\n');
            input.flush();
            String reply = reader.readLine();
            if (reply == null || reply.length() > 8 * 1024 * 1024) throw new IOException("Invalid inference response");
            return reply;
        } catch (IOException error) {
            terminate(current);
            throw error;
        } finally {
            timeout.cancel(false);
        }
    }

    private static void terminate(Process worker) {
        worker.descendants().forEach(ProcessHandle::destroyForcibly);
        worker.destroyForcibly();
    }

    @Override public synchronized void close() {
        closed = true;
        watchdog.shutdownNow();
        if (process != null && process.isAlive()) terminate(process);
    }
}
