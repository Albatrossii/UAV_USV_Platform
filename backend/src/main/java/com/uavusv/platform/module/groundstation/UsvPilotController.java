package com.uavusv.platform.module.groundstation;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.uavusv.platform.common.api.ApiResponse;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.*;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.time.Duration;
import java.util.HexFormat;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

@RestController
@RequestMapping("/api/ground-station/usv-pilot")
@PreAuthorize("hasRole('ADMIN')")
public class UsvPilotController {
    @Value("${USV_PILOT_URL:}") private String receiver;
    @Value("${USV_PILOT_KEY_FILE:}") private String keyFile;
    @Value("${app.ground-station.enabled:false}") private boolean enabled;
    @Value("${app.ground-station.control-enabled:false}") private boolean controlEnabled;
    private static final Set<String> ACTIONS = Set.of("forward", "reverse", "left", "right", "stop");
    private static final Set<String> MODES = Set.of("HOLD", "MANUAL", "GUIDED");
    private static final double MAX_LINEAR_MPS = 0.15;
    private static final double MAX_YAW_RAD_S = 0.12;
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofMillis(450)).version(HttpClient.Version.HTTP_1_1).build();
    private final ObjectMapper mapper;

    public UsvPilotController(ObjectMapper mapper) { this.mapper = mapper; }

    @GetMapping("/status")
    public ResponseEntity<ApiResponse<?>> status() {
        return forward("GET", "/status", "");
    }

    @GetMapping("/mission")
    public ResponseEntity<ApiResponse<?>> missionStatus() {
        var response = forward("GET", "/mission", "");
        if (response.getBody() != null && "USV_PILOT_DENIED".equals(response.getBody().code())
                && forward("GET", "/status", "", 1200).getStatusCode().is2xxSuccessful()) {
            return failure(503, "USV_MISSION_UNAVAILABLE", "船端控制器在线，航点服务尚未接通");
        }
        return response;
    }

    @PostMapping("/mission")
    public ResponseEntity<ApiResponse<?>> uploadMission(@RequestBody JsonNode mission) {
        if (mission == null || !mission.isObject() || !mission.path("confirmReplace").isBoolean() || !mission.path("confirmReplace").booleanValue()
                || !mission.path("points").isArray() || mission.path("points").size() < 1
                || mission.path("points").size() > 80 || mission.toString().length() > 8192) {
            return failure(400, "请确认替换任务并提交 1 到 80 个航点");
        }
        if (!validMissionPoints(mission.path("points"))) return failure(400, "航点经纬度无效");
        return forward("POST", "/mission", mission.toString());
    }

    @PostMapping("/mission/verify")
    public ResponseEntity<ApiResponse<?>> verifyMission(@RequestBody JsonNode request) {
        if (request == null || !request.isObject() || !request.path("points").isArray()
                || request.path("points").size() < 1 || request.path("points").size() > 80
                || request.toString().length() > 8192) {
            return failure(400, "请提交 1 到 80 个航点进行核对");
        }
        if (!validMissionPoints(request.path("points"))) return failure(400, "航点经纬度无效");
        return forward("POST", "/mission/verify",
                mapper.createObjectNode().set("points", request.path("points")).toString());
    }

    @PostMapping("/mission/start")
    public ResponseEntity<ApiResponse<?>> startMission(@RequestBody JsonNode request) {
        if (request == null || !request.isObject() || !request.path("confirmStart").isBoolean()
                || !request.path("confirmStart").booleanValue() || !request.path("missionId").isTextual()
                || !request.path("missionId").asText().matches("[0-9a-f]{32}")) {
            return failure(400, "请确认航向、接管条件和本次航线");
        }
        return forward("POST", "/mission/start",
                mapper.createObjectNode().put("missionId", request.path("missionId").asText())
                        .put("confirmStart", true).toString());
    }

    @PostMapping("/motion")
    public ResponseEntity<ApiResponse<?>> motion(@RequestBody Motion request) {
        if (request.action() == null || !ACTIONS.contains(request.action())) {
            return failure(400, "未知无人船操作");
        }
        if (!request.action().equals("stop")) {
            var status = forward("GET", "/status", "", 750).getBody();
            if (status == null || !(status.data() instanceof JsonNode boat) || !hasLowMotionLimits(boat)) {
                return failure(409, "船端未确认低速上限，运动指令已阻止");
            }
        }
        return forward("POST", "/motion", "{\"action\":\"" + request.action() + "\"}");
    }

    @PostMapping("/mode")
    public ResponseEntity<ApiResponse<?>> mode(@RequestBody ModeChange request) {
        if (request.mode() == null || !MODES.contains(request.mode())) {
            return failure(400, "不支持该无人船飞控模式");
        }
        return forward("POST", "/mode", "{\"mode\":\"" + request.mode() + "\"}");
    }

    @PostMapping("/manual-motion")
    public ResponseEntity<ApiResponse<?>> manualMotion(@RequestBody Motion request) {
        if (request.action() == null || !ACTIONS.contains(request.action()) || "stop".equals(request.action())) {
            return failure(400, "未知台架动作");
        }
        return forward("POST", "/manual-motion", "{\"action\":\"" + request.action() + "\"}");
    }

    @PostMapping("/arming")
    public ResponseEntity<ApiResponse<?>> arming(@RequestBody ArmingChange request) {
        if (request.armed() == null) {
            return failure(400, "无效的无人船解锁状态请求");
        }
        return forward("POST", "/arming", "{\"armed\":" + request.armed() + "}");
    }

    private ResponseEntity<ApiResponse<?>> forward(String method, String path, String body) {
        long timeoutMillis = 750;
        if (method.equals("GET")) timeoutMillis = 2500;
        else if (path.equals("/mission")) timeoutMillis = 32000;
        else if (path.equals("/mission/start") || path.equals("/mission/verify")) timeoutMillis = 12000;
        else if (path.equals("/mode") || path.equals("/arming")) timeoutMillis = 4200;
        return forward(method, path, body, timeoutMillis);
    }

    private ResponseEntity<ApiResponse<?>> forward(String method, String path, String body, long timeoutMillis) {
        if (!enabled || receiver.isBlank() || keyFile.isBlank()) {
            return failure(503, "无人船控制链路未配置或未启用");
        }
        if (!"GET".equals(method) && !controlEnabled) {
            return failure(403, "地面站实机控制未启用");
        }
        long started = System.nanoTime();
        try {
            String key = Files.readString(Path.of(keyFile), StandardCharsets.US_ASCII).strip();
            if (!key.matches("[0-9a-f]{64}")) return failure(503, "本机尚未配置无人船控制密钥");
            String timestamp = Long.toString(System.currentTimeMillis());
            String nonce = UUID.randomUUID().toString();
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key.getBytes(StandardCharsets.US_ASCII), "HmacSHA256"));
            String signed = String.join("\n", method, path, timestamp, nonce, body);
            String signature = HexFormat.of().formatHex(mac.doFinal(signed.getBytes(StandardCharsets.UTF_8)));
            HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(receiver.replaceAll("/+$", "") + path))
                    .timeout(Duration.ofMillis(timeoutMillis))
                    .header("X-USV-Time", timestamp).header("X-USV-Nonce", nonce)
                    .header("X-USV-Signature", signature);
            if (method.equals("POST")) {
                builder.header("Content-Type", "application/json").POST(HttpRequest.BodyPublishers.ofString(body));
            } else {
                builder.GET();
            }
            HttpResponse<String> response = http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
            JsonNode payload = mapper.readTree(response.body());
            if (response.statusCode() == 403) {
                return failure(502, "USV_PILOT_DENIED", payload.path("detail").asText("船端未通过请求校验"));
            }
            if (response.statusCode() != 200) {
                return failure(response.statusCode() == 409 ? 409 : 502, payload.path("detail").asText("船端拒绝请求"));
            }
            if (path.equals("/status") && payload instanceof ObjectNode boat) {
                boat.put("motionLimitsVerified", hasLowMotionLimits(boat));
                boat.put("roundTripMs", TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started));
            }
            return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(ApiResponse.success(payload));
        } catch (HttpTimeoutException exception) {
            return failure(503, method.equals("GET")
                    ? "船端状态查询超时"
                    : "未及时收到船端动作回执，请先核对状态");
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            return failure(503, "无人船控制请求已中断");
        } catch (IOException | GeneralSecurityException | IllegalArgumentException exception) {
            return failure(503, "无人船控制链路暂不可达");
        }
    }

    private static boolean validMissionPoints(JsonNode points) {
        for (JsonNode point : points) {
            var lat = point.path("lat");
            var lon = point.path("lon");
            if (!point.isObject() || point.size() != 2 || !lat.isNumber() || !lon.isNumber()
                    || !Double.isFinite(lat.asDouble()) || !Double.isFinite(lon.asDouble())
                    || Math.abs(lat.asDouble()) > 90 || Math.abs(lon.asDouble()) > 180
                    || (lat.asDouble() == 0 && lon.asDouble() == 0)) return false;
        }
        return true;
    }

    private static boolean hasLowMotionLimits(JsonNode boat) {
        JsonNode limits = boat.path("motionLimits");
        JsonNode linear = limits.path("linearMps");
        JsonNode yaw = limits.path("yawRadPerSecond");
        return boat.path("reachable").asBoolean(false) && linear.isNumber() && yaw.isNumber()
                && linear.asDouble() > 0 && linear.asDouble() <= MAX_LINEAR_MPS
                && yaw.asDouble() > 0 && yaw.asDouble() <= MAX_YAW_RAD_S;
    }

    private ResponseEntity<ApiResponse<?>> failure(int status, String message) {
        return failure(status, "USV_PILOT", message);
    }

    private ResponseEntity<ApiResponse<?>> failure(int status, String code, String message) {
        return ResponseEntity.status(status).cacheControl(CacheControl.noStore())
                .body(ApiResponse.failure(code, message));
    }

    public record Motion(String action) {}
    public record ModeChange(String mode) {}
    public record ArmingChange(Boolean armed) {}
}
