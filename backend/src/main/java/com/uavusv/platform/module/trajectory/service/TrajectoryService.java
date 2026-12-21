package com.uavusv.platform.module.trajectory.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

/** Fixed inference endpoints. Browser cookies, headers and query parameters stay in Spring. */
@Service
public class TrajectoryService {
    public static final int MAX_REQUEST_BYTES = 64 * 1024;
    private final HttpClient client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1)
            .connectTimeout(Duration.ofSeconds(2)).followRedirects(HttpClient.Redirect.NEVER).build();
    private final ObjectMapper mapper;
    private final URI base;

    public TrajectoryService(ObjectMapper mapper, @Value("${app.trajectory.service-url}") URI origin) {
        if (!("http".equals(origin.getScheme()) || "https".equals(origin.getScheme()))
                || origin.getHost() == null || origin.getUserInfo() != null
                || origin.getQuery() != null || origin.getFragment() != null
                || !(origin.getPath().isEmpty() || origin.getPath().equals("/"))) {
            throw new IllegalArgumentException("TRAJECTORY_SERVICE_URL must be an HTTP(S) origin");
        }
        this.mapper = mapper;
        this.base = origin.resolve("/api/trajectory/");
    }

    public JsonNode labels() {
        JsonNode labels = request("labels", null);
        if (!labels.path("class_display_zh").isObject() || !labels.path("stage_display_zh").isObject()) {
            throw badResponse();
        }
        return labels;
    }

    public JsonNode presets() {
        JsonNode data = request("presets", null);
        if (!data.path("presets").isArray()) throw badResponse();
        return data;
    }

    public JsonNode classify(byte[] body) {
        if (body.length == 0) throw new TrajectoryException(400, "INVALID_WINDOW");
        if (body.length > MAX_REQUEST_BYTES) throw new TrajectoryException(413, "REQUEST_TOO_LARGE");
        JsonNode result = request("classify", body);
        JsonNode confidence = result.path("confidence");
        JsonNode stages = result.path("stages");
        if (!result.path("class_id").asText().matches("CLASS_(0[1-9]|1[01])")
                || !confidence.isNumber() || !Double.isFinite(confidence.doubleValue())
                || confidence.doubleValue() < 0 || confidence.doubleValue() > 1
                || !stages.isArray() || stages.size() != 3) {
            throw badResponse();
        }
        for (JsonNode stage : stages) {
            if (!stage.asText().matches("MODE_[A-Z0-9_]+")) throw badResponse();
        }
        return result;
    }

    private JsonNode request(String endpoint, byte[] body) {
        HttpRequest.Builder builder = HttpRequest.newBuilder(base.resolve(endpoint))
                .timeout(Duration.ofSeconds(10)).header("Accept", "application/json");
        if (body != null) {
            builder.header("Content-Type", "application/json").POST(HttpRequest.BodyPublishers.ofByteArray(body));
        }
        HttpResponse<byte[]> response;
        try {
            response = client.send(builder.build(), HttpResponse.BodyHandlers.ofByteArray());
        } catch (HttpTimeoutException exception) {
            throw new TrajectoryException(504, "TRAJECTORY_TIMEOUT");
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            throw new TrajectoryException(503, "TRAJECTORY_UNAVAILABLE");
        } catch (IOException exception) {
            throw new TrajectoryException(503, "TRAJECTORY_UNAVAILABLE");
        }
        try {
            JsonNode data = mapper.readTree(response.body());
            int status = response.statusCode();
            if (status == 200 && data.isObject()) return data;
            String code = data.path("detail").asText();
            if (status >= 400 && status <= 599 && code.matches("[A-Z][A-Z0-9_]{1,63}")) {
                throw new TrajectoryException(status, code);
            }
            throw badResponse();
        } catch (IOException exception) {
            throw badResponse();
        }
    }

    private static TrajectoryException badResponse() {
        return new TrajectoryException(502, "TRAJECTORY_BAD_RESPONSE");
    }

    public static class TrajectoryException extends RuntimeException {
        private final int status;

        public TrajectoryException(int status, String code) {
            super(code);
            this.status = status;
        }

        public int status() {
            return status;
        }
    }
}
