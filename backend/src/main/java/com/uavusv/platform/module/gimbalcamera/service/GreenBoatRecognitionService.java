package com.uavusv.platform.module.gimbalcamera.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.uavusv.platform.common.exception.BusinessException;
import com.uavusv.platform.common.exception.ErrorCode;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Base64;
import java.util.List;
import java.util.ArrayList;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

@Service
public class GreenBoatRecognitionService {
    public static final String MODEL_HASH = "f087d37907ba756561b02f423bd60d6178299eaf3f3737a2153cc5833bf57275";
    private static final long FRESH_MS = 3000;
    private final GimbalCameraFrameService frames;
    private final ObjectMapper mapper;
    private final boolean enabled;
    private final String token;
    private final GreenBoatLocalInference localInference;
    private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
    private final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread thread = new Thread(r, "green-boat-recognition");
        thread.setDaemon(true);
        return thread;
    });
    private String state = "WAITING_FRAME";
    private String detail = "等待语义链路云台画面";
    private long frameTimestamp;
    private long lastAttempt;
    private int consecutive;
    private double inferenceMs;
    private int imageWidth;
    private int imageHeight;
    private List<Detection> detections = List.of();
    private byte[] annotatedImage;
    private String eventId;
    private boolean consumed;
    private TriggerResult lastResult;

    public record Detection(double confidence, List<Double> bbox) {}
    public record Status(boolean enabled, boolean executeEnabled, String state, String detail,
                         String model, long frameTimestamp, double inferenceMs,
                         int imageWidth, int imageHeight,
                         List<Detection> detections, int consecutive, String eventId,
                         boolean consumed, TriggerResult lastResult) {}
    public record TriggerResult(String state, String eventId, String action, String deviceCode,
                                String detail, String command) {}

    public GreenBoatRecognitionService(GimbalCameraFrameService frames,
            ObjectMapper mapper,
            @Value("${GREEN_BOAT_ENABLED:false}") boolean enabled,
            @Value("${GREEN_BOAT_TOKEN:}") String token,
            @Value("${GREEN_BOAT_LOCAL_ROOT:}") String localRoot) {
        this.localInference = localRoot.isBlank() ? null : new GreenBoatLocalInference(java.nio.file.Path.of(localRoot));
        this.frames = frames;
        this.mapper = mapper;
        this.enabled = enabled && (localInference != null || token.length() >= 32);
        this.token = token;
    }

    @PostConstruct public void start() {
        if (enabled) worker.scheduleWithFixedDelay(this::poll, 0, 500, TimeUnit.MILLISECONDS);
    }
    @PreDestroy public void stop() {
        worker.shutdownNow();
        if (localInference != null) localInference.close();
    }

    private void poll() {
        try {
            var frame = frames.snapshot();
            if (frame.jpeg() == null || System.currentTimeMillis() - frame.timestamp() > FRESH_MS) {
                synchronized (this) { reset("WAITING_FRAME", "等待新的语义链路云台画面"); }
                return;
            }
            if (frame.timestamp() == lastAttempt) return;
            lastAttempt = frame.timestamp();
            if (localInference != null) {
                applyInference(mapper.readTree(localInference.infer(frame.jpeg())), frame.timestamp());
                return;
            }
            var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:18084/infer"))
                    .timeout(Duration.ofSeconds(8)).header("Authorization", "Bearer " + token)
                    .header("Content-Type", "image/jpeg")
                    .POST(HttpRequest.BodyPublishers.ofByteArray(frame.jpeg())).build();
            var response = client.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200) throw new IllegalStateException("Inference unavailable");
            applyInference(mapper.readTree(response.body()), frame.timestamp());
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
        } catch (Exception exception) {
            synchronized (this) { reset("UNAVAILABLE", "识别服务暂不可用，等待恢复"); }
        }
    }

    synchronized void applyInference(JsonNode result, long timestamp) {
        if (!MODEL_HASH.equals(result.path("modelSha256").asText())
                || !"green_boat_v3".equals(result.path("model").asText())) {
            throw new IllegalArgumentException("Model identity mismatch");
        }
        if (timestamp > System.currentTimeMillis() || System.currentTimeMillis() - timestamp > FRESH_MS) {
            reset("STALE", "识别结果已过期，等待新画面");
            return;
        }
        var next = new ArrayList<Detection>();
        for (JsonNode item : result.path("detections")) {
            double confidence = item.path("confidence").asDouble(0);
            if (item.path("classId").asInt(-1) != 0
                    || !"green_boat_hull".equals(item.path("className").asText())
                    || !Double.isFinite(confidence) || confidence < 0.65 || confidence > 1) continue;
            JsonNode box = item.path("bbox");
            if (box.size() != 4) continue;
            var bounds = new ArrayList<Double>();
            for (JsonNode coordinate : box) bounds.add(coordinate.asDouble(Double.NaN));
            if (bounds.stream().anyMatch(v -> !Double.isFinite(v) || v < 0)
                    || bounds.get(2) > result.path("width").asInt() || bounds.get(3) > result.path("height").asInt()
                    || bounds.get(2) <= bounds.get(0) || bounds.get(3) <= bounds.get(1)) continue;
            next.add(new Detection(confidence, List.copyOf(bounds)));
        }
        // Count distinct, consecutive camera frames, never a replay of the same JPEG.
        if (timestamp <= frameTimestamp) return;
        if (timestamp - frameTimestamp > FRESH_MS) reset("SEARCHING", "等待连续画面");
        frameTimestamp = timestamp;
        inferenceMs = result.path("inferenceMs").asDouble();
        imageWidth = result.path("width").asInt();
        imageHeight = result.path("height").asInt();
        annotatedImage = Base64.getDecoder().decode(result.path("imageBase64").asText());
        detections = List.copyOf(next);
        if (next.isEmpty()) {
            reset("SEARCHING", "正在识别，尚未稳定确认绿船");
            return;
        }
        consecutive++;
        state = consecutive >= 3 ? "CONFIRMED" : "CONFIRMING";
        detail = consecutive >= 3 ? "已连续确认绿船，可预览本次识别事件" : "正在连续确认绿船";
        if (consecutive >= 3 && eventId == null) eventId = UUID.randomUUID().toString();
    }

    private void reset(String nextState, String message) {
        state = nextState;
        detail = message;
        consecutive = 0;
        detections = List.of();
        eventId = null;
        consumed = false;
    }

    public synchronized Status status() {
        if (!"UNAVAILABLE".equals(state) && System.currentTimeMillis() - frameTimestamp > FRESH_MS) {
            reset("WAITING_FRAME", "等待新的语义链路云台画面");
        }
        return new Status(enabled, false, enabled ? state : "DISABLED", detail,
                "green_boat_v3", frameTimestamp, inferenceMs, imageWidth, imageHeight, detections, consecutive,
                eventId, consumed, lastResult);
    }

    public synchronized byte[] image() {
        return System.currentTimeMillis() - frameTimestamp <= FRESH_MS && annotatedImage != null
                ? annotatedImage.clone() : null;
    }

    public synchronized TriggerResult trigger(String requestedEvent, String username) {
        if (!enabled || eventId == null || !eventId.equals(requestedEvent)
                || System.currentTimeMillis() - frameTimestamp > FRESH_MS) {
            throw new BusinessException(ErrorCode.BAD_REQUEST, "绿船识别事件不存在或已过期");
        }
        if (consumed) return lastResult;
        consumed = true;
        lastResult = new TriggerResult("PREVIEW_ONLY", eventId, "RECOGNITION_PREVIEW", null,
                "已确认本次绿船识别事件，未发送设备指令", null);
        return lastResult;
    }
}
