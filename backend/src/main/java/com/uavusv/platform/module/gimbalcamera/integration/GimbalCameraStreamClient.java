package com.uavusv.platform.module.gimbalcamera.integration;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.uavusv.platform.module.gimbalcamera.service.GimbalCameraFrameService;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.time.Duration;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/** Receives the gateway's broadcast camera_frame JSON without sending control messages. */
@Component
@ConditionalOnProperty(name = "app.gimbal-camera.stream-enabled", havingValue = "true")
public class GimbalCameraStreamClient implements WebSocket.Listener {
    private static final Logger log = LoggerFactory.getLogger(GimbalCameraStreamClient.class);
    private final ObjectMapper mapper;
    private final GimbalCameraFrameService frames;
    private final URI endpoint;
    private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();
    private final ScheduledExecutorService executor = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread thread = new Thread(r, "gimbal-camera-stream");
        thread.setDaemon(true);
        return thread;
    });
    private final AtomicBoolean connecting = new AtomicBoolean();
    private final StringBuilder message = new StringBuilder();
    private static final long FRAME_TIMEOUT_NANOS = TimeUnit.SECONDS.toNanos(5);
    private WebSocket socket;
    private long lastFrameNanos;
    private volatile boolean stopping;

    public GimbalCameraStreamClient(ObjectMapper mapper, GimbalCameraFrameService frames,
            @Value("${app.gimbal-camera.stream-websocket-url:ws://127.0.0.1:8765/ws}") String endpoint) {
        this.mapper = mapper;
        this.frames = frames;
        this.endpoint = URI.create(endpoint);
    }

    @PostConstruct public void start() { executor.scheduleWithFixedDelay(this::connect, 0, 2, TimeUnit.SECONDS); }

    private synchronized void connect() {
        if (stopping || connecting.get()) return;
        if (socket != null) {
            if (System.nanoTime() - lastFrameNanos < FRAME_TIMEOUT_NANOS) return;
            log.warn("Gimbal video stream stalled; reconnecting to {}", endpoint);
            WebSocket stalled = socket;
            socket = null;
            message.setLength(0);
            stalled.abort();
        }
        if (!connecting.compareAndSet(false, true)) return;
        client.newWebSocketBuilder().connectTimeout(Duration.ofSeconds(3)).buildAsync(endpoint, this)
                .whenComplete((ws, error) -> {
                    connecting.set(false);
                    if (error != null && !stopping) {
                        log.warn("Gimbal video gateway connection failed: {}", error.getClass().getSimpleName());

                    }
                });
    }

    @Override public synchronized void onOpen(WebSocket webSocket) {
        if (stopping) {
            webSocket.abort();
            return;
        }
        socket = webSocket;
        message.setLength(0);
        lastFrameNanos = System.nanoTime();
        log.info("Connected to gimbal video gateway {}", endpoint);
        webSocket.request(1);
    }

    @Override public synchronized CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
        if (socket != webSocket) return CompletableFuture.completedFuture(null);
        if (message.length() + data.length() > 4 * 1024 * 1024) {
            disconnect(webSocket);
            webSocket.abort();
            return CompletableFuture.completedFuture(null);
        }
        message.append(data);
        if (last) {
            try {
                if (frames.accept(mapper.readTree(message.toString()))) {
                    lastFrameNanos = System.nanoTime();
                    log.debug("Received gimbal JPEG frame {}x{}", frames.width(), frames.height());
                }
            } catch (Exception ignored) {
                // Ignore non-frame JSON messages such as gateway_hello and fleet_snapshot.
            } finally {
                message.setLength(0);
            }
        }
        webSocket.request(1);
        return CompletableFuture.completedFuture(null);
    }

    @Override public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
        disconnect(webSocket);
        return CompletableFuture.completedFuture(null);
    }

    @Override public void onError(WebSocket webSocket, Throwable error) { disconnect(webSocket); }

    private synchronized void disconnect(WebSocket webSocket) {
        if (socket != webSocket) return;
        socket = null;
        message.setLength(0);
    }

    @PreDestroy public synchronized void stop() {
        stopping = true;
        WebSocket current = socket;
        socket = null;
        if (current != null) current.sendClose(WebSocket.NORMAL_CLOSURE, "shutdown");
        executor.shutdownNow();
    }
}
