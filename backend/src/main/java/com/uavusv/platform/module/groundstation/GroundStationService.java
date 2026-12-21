package com.uavusv.platform.module.groundstation;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.uavusv.platform.common.exception.BusinessException;
import com.uavusv.platform.common.exception.ErrorCode;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/** Ground-station telemetry never updates ROS/Unity's authoritative runtime. */
@Service
public class GroundStationService {
    private static final Duration MISSION_READ_TIMEOUT = Duration.ofSeconds(10);
    private static final int MAX_MISSION_ITEMS = 256;
    private static final int MAX_MISSION_RESPONSE_BYTES = 256 * 1024;
    private static final List<String> MISSION_ITEM_COORDINATES = List.of("x", "y");
    private static final List<String> MISSION_ITEM_OPTIONAL_NUMBERS = List.of("z", "param1", "param2", "param3", "param4");
    private final ObjectMapper mapper;
    private final JdbcTemplate jdbc;
    private final boolean enabled;
    private final boolean controlEnabled;
    private final boolean missionReadEnabled;
    private final String gateway;
    private final String token;
    private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
    private volatile AdapterSnapshot cached;
    private final Map<String, Lease> leases = new HashMap<>();
    private final Set<String> missionReads = ConcurrentHashMap.newKeySet();
    private record AdapterSnapshot(JsonNode payload, long fetchedAt) {}
    private record Lease(String session, long expires) {}
    private static class AdapterRejected extends RuntimeException {
        AdapterRejected() { super("适配器明确拒绝请求，未下发设备命令"); }
    }

    public GroundStationService(ObjectMapper mapper, JdbcTemplate jdbc,
            @Value("${app.ground-station.enabled:false}") boolean enabled,
            @Value("${app.ground-station.control-enabled:false}") boolean controlEnabled,
            @Value("${app.ground-station.mission-read-enabled:false}") boolean missionReadEnabled,
            @Value("${app.ground-station.gateway-url:http://127.0.0.1:18089}") String gateway,
            @Value("${app.ground-station.token:}") String token) {
        this.mapper=mapper; this.jdbc=jdbc; this.enabled=enabled; this.controlEnabled=controlEnabled;
        this.missionReadEnabled = missionReadEnabled;
        this.gateway=gateway.replaceAll("/+$", ""); this.token=token;
    }

    private BusinessException bad(String detail) { return new BusinessException(ErrorCode.BAD_REQUEST, detail); }

    private JsonNode call(String path, JsonNode body) throws Exception {
        var request=HttpRequest.newBuilder(URI.create(gateway+path)).timeout(Duration.ofSeconds(3))
                .header("X-Adapter-Token", token).header("Content-Type", "application/json");
        if (body==null) request.GET();
        else request.POST(HttpRequest.BodyPublishers.ofString(mapper.writeValueAsString(body)));
        var response=client.send(request.build(),HttpResponse.BodyHandlers.ofString());
        if (response.statusCode()>=400 && response.statusCode()<500) throw new AdapterRejected();
        if (response.statusCode()/100!=2) throw new java.io.IOException("Adapter response unavailable");
        return mapper.readTree(response.body());
    }

    @Scheduled(fixedDelay=1000)
    public synchronized void poll() {
        if (!enabled) return;
        try {
            jdbc.update("UPDATE ground_station_command SET status='UNKNOWN', detail='回执超过等待期限，结果未知；未自动重发' WHERE status IN ('PENDING','SENT','IN_PROGRESS') AND requested_at < ?",
                    new java.sql.Timestamp(System.currentTimeMillis()-45000));
        } catch (Exception e) { cached=null; leases.clear(); return; }
        if (token.length()<32) return;
        try {
            JsonNode next=call("/status",null);
            if (!next.path("devices").isArray() || !next.path("commands").isArray()) throw bad("适配器响应格式错误");
            cached = new AdapterSnapshot(next, System.currentTimeMillis());
            for (var command:next.path("commands")) {
                String status=command.path("status").asText();
                if (Set.of("ACK_ACCEPTED","IN_PROGRESS","REJECTED","UNKNOWN").contains(status)) {
                    jdbc.update("UPDATE ground_station_command SET status=?, detail=? WHERE command_id=? AND status IN ('SENT','IN_PROGRESS')",
                            status,command.path("detail").asText().substring(0,Math.min(500,command.path("detail").asText().length())),
                            command.path("commandId").asText());
                }
            }
        } catch (Exception e) {
            cached=null; leases.clear();
        }
    }

    private JsonNode availableAdapter() {
        var adapter = cached;
        return enabled && adapter != null && System.currentTimeMillis() - adapter.fetchedAt() < 5000
                && adapter.payload().path("adapterOnline").asBoolean() ? adapter.payload() : null;
    }

    public synchronized ObjectNode snapshot(String session) {
        var result=mapper.createObjectNode();
        var adapter = availableAdapter();
        boolean online = adapter != null;
        result.put("enabled",enabled).put("adapterOnline",online)
                .put("controlEnabled",online && controlEnabled && adapter.path("controlEnabled").asBoolean())
                .put("missionReadEnabled", online && missionReadEnabled)
                .put("detail", !enabled?"地面站接入尚未启用，请按联调文档配置适配服务":!online?"适配服务不可达或数据已过期":adapter.path("detail").asText())
                .put("gatewayUrl",gateway).put("protocol","MAVLink / ardupilotmega");
        result.set("devices",online?adapter.path("devices").deepCopy():mapper.createArrayNode());
        result.put("udpPort",online?adapter.path("udpPort").asInt():0);
        for (var device:result.path("devices")) {
            var d=(ObjectNode)device;
            d.put("leaseOwned", owns(d.path("deviceCode").asText(),session));
            d.put("missionReadEnabled", missionReadEnabled && allowsMissionRead(d));
            if (!result.path("controlEnabled").asBoolean() || !d.path("missionReadEnabled").asBoolean()) {
                d.put("missionUploadEnabled", false);
                d.put("missionExecutionEnabled", false);
            }
            if (!result.path("controlEnabled").asBoolean()) d.set("supportedCommands",mapper.createArrayNode());
        }
        result.set("commands",mapper.valueToTree(jdbc.query("SELECT * FROM ground_station_command ORDER BY requested_at DESC LIMIT 100",
                (rs,row)->Map.of("commandId",rs.getString("command_id"),"deviceCode",rs.getString("device_code"),
                        "command",rs.getString("command_name"),"requestedBy",rs.getString("requested_by"),
                        "requestedAt",rs.getTimestamp("requested_at").toString(),"status",rs.getString("status"),
                        "detail",Objects.toString(rs.getString("detail"),"")))));
        return result;
    }

    private boolean owns(String device, String session) {
        var lease=leases.get(device);
        return lease!=null && lease.expires()>System.nanoTime() && lease.session().equals(session);
    }

    private JsonNode findOnlineDevice(JsonNode adapter, String code) {
        for (var device : adapter.path("devices")) {
            if (code.equals(device.path("deviceCode").asText()) && device.path("online").asBoolean()) return device;
        }
        return null;
    }

    private JsonNode device(String code) {
        var adapter = availableAdapter();
        if (adapter == null) throw bad("适配器不可达，未发送设备指令");
        var device = findOnlineDevice(adapter, code);
        if (device == null) throw bad("设备不在线或未配置");
        return device;
    }

    private boolean allowsMissionRead(JsonNode device) {
        return device.path("online").asBoolean()
                && com.fasterxml.jackson.databind.node.BooleanNode.TRUE.equals(device.path("missionReadEnabled"));
    }

    public ObjectNode readMission(MissionRead request) {
        if (!enabled || !missionReadEnabled) throw bad("平台尚未启用任务数据读取");
        var adapter = availableAdapter();
        if (adapter == null) throw new BusinessException(ErrorCode.GROUND_MISSION_UNAVAILABLE, "适配器离线或设备状态已过期");
        var device = findOnlineDevice(adapter, request.deviceCode());
        if (device == null) throw bad("目标设备未配置或不在线");
        if (!allowsMissionRead(device)) throw bad("该设备未启用任务数据读取");
        if (!missionReads.add(request.deviceCode())) throw new BusinessException(ErrorCode.GROUND_MISSION_BUSY);
        try {
            // The configured adapter independently checks the device before sending a read request.
            return parseMissionResponse(request, queryMissionAdapter(request));
        } finally {
            missionReads.remove(request.deviceCode());
        }
    }

    private HttpResponse<byte[]> queryMissionAdapter(MissionRead request) {
        var body = mapper.createObjectNode().put("deviceCode", request.deviceCode()).put("type", request.type());
        var httpRequest = HttpRequest.newBuilder(URI.create(gateway + "/missions/read"))
                .timeout(MISSION_READ_TIMEOUT)
                .header("X-Adapter-Token", token)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body.toString()))
                .build();
        var response = client.sendAsync(httpRequest, HttpResponse.BodyHandlers.ofByteArray());
        try {
            return response.get(MISSION_READ_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS);
        } catch (TimeoutException exception) {
            response.cancel(true);
            throw new BusinessException(ErrorCode.GROUND_MISSION_TIMEOUT);
        } catch (InterruptedException exception) {
            response.cancel(true);
            Thread.currentThread().interrupt();
            throw new BusinessException(ErrorCode.GROUND_MISSION_UNAVAILABLE);
        } catch (ExecutionException exception) {
            if (exception.getCause() instanceof HttpTimeoutException) {
                throw new BusinessException(ErrorCode.GROUND_MISSION_TIMEOUT);
            }
            throw new BusinessException(ErrorCode.GROUND_MISSION_UNAVAILABLE);
        }
    }

    private ObjectNode parseMissionResponse(MissionRead request, HttpResponse<byte[]> response) {
        switch (response.statusCode()) {
            case 200 -> { /* The complete list is validated below. */ }
            case 400 -> throw bad("适配器拒绝了任务数据读取请求");
            case 403 -> throw new BusinessException(ErrorCode.GROUND_MISSION_UNAVAILABLE, "适配器未授权任务数据读取");
            case 409 -> throw new BusinessException(ErrorCode.GROUND_MISSION_BUSY);
            case 502 -> throw new BusinessException(ErrorCode.GROUND_MISSION_ADAPTER_ERROR, "设备不支持读取该数据，或适配器未收到有效设备响应");
            case 504 -> throw new BusinessException(ErrorCode.GROUND_MISSION_TIMEOUT);
            default -> throw new BusinessException(ErrorCode.GROUND_MISSION_UNAVAILABLE);
        }

        if (response.body().length > MAX_MISSION_RESPONSE_BYTES) throw invalidMissionResponse();
        JsonNode data;
        try {
            data = mapper.readTree(response.body());
        } catch (IOException exception) {
            throw invalidMissionResponse();
        }
        if (data == null || !data.isObject()
                || !request.deviceCode().equals(data.path("deviceCode").textValue())
                || !request.type().equals(data.path("type").textValue())) throw invalidMissionResponse();
        var items = data.path("items");
        if (!items.isArray() || items.size() > MAX_MISSION_ITEMS) throw invalidMissionResponse();

        var result = mapper.createObjectNode().put("deviceCode", request.deviceCode()).put("type", request.type());
        var resultItems = result.putArray("items");
        for (int index = 0; index < items.size(); index++) {
            var item = items.get(index);
            var validated = mapper.createObjectNode();
            if (!item.isObject() || readUnsigned(item, "seq", MAX_MISSION_ITEMS - 1) != index) throw invalidMissionResponse();
            validated.put("seq", index);
            validated.put("frame", readUnsigned(item, "frame", 255));
            validated.put("command", readUnsigned(item, "command", 65535));
            for (var flag : List.of("current", "autocontinue")) {
                if (item.path(flag).isBoolean()) validated.set(flag, item.get(flag));
                else validated.put(flag, readUnsigned(item, flag, 255));
            }
            for (var field : MISSION_ITEM_COORDINATES) validated.set(field, readNumber(item, field, false));
            for (var field : MISSION_ITEM_OPTIONAL_NUMBERS) validated.set(field, readNumber(item, field, true));
            resultItems.add(validated);
        }
        return result;
    }

    private int readUnsigned(JsonNode item, String field, int max) {
        var node = item.path(field);
        if (!node.isIntegralNumber() || !node.canConvertToInt() || node.intValue() < 0 || node.intValue() > max) {
            throw invalidMissionResponse();
        }
        return node.intValue();
    }

    private JsonNode readNumber(JsonNode item, String field, boolean nullable) {
        var node = item.path(field);
        if (nullable && node.isNull()) return node;
        if (!node.isNumber() || !Double.isFinite(node.doubleValue())) throw invalidMissionResponse();
        return node;
    }

    private BusinessException invalidMissionResponse() {
        return new BusinessException(ErrorCode.GROUND_MISSION_ADAPTER_ERROR, "适配器返回的任务数据无效");
    }

    public synchronized Map<String,Object> lease(String code, String session, boolean release) {
        if (release) { if (owns(code,session)) leases.remove(code); return Map.of("owned",false); }
        device(code);
        if (!controlEnabled || !cached.payload().path("controlEnabled").asBoolean()) throw bad("平台或适配器的控制开关未启用");
        var old=leases.get(code);
        if (old!=null && old.expires()>System.nanoTime() && !old.session().equals(session)) throw bad("设备已由另一会话控制");
        leases.put(code,new Lease(session,System.nanoTime()+Duration.ofSeconds(30).toNanos()));
        return Map.of("owned",true,"expiresInSeconds",30);
    }

    public synchronized JsonNode command(Command request, String session, String user) {
        try { UUID.fromString(request.clientRequestId()); } catch (Exception e) { throw bad("clientRequestId 必须为 UUID"); }
        if (!Set.of("UAV_TAKEOFF","UAV_RETURN","UAV_LAND","USV_RETURN").contains(request.command())) throw bad("该操作尚未适配");
        var body=mapper.valueToTree(request);
        String fingerprint=body.toString();
        var existing=jdbc.queryForList("SELECT command_id, request_json, requested_by FROM ground_station_command WHERE client_request_id=?",request.clientRequestId());
        if (!existing.isEmpty()) {
            var row=existing.get(0);
            if (!user.equals(row.get("requested_by")) || !fingerprint.equals(row.get("request_json"))) throw bad("请求编号已被使用");
            return mapper.valueToTree(Map.of("commandId",row.get("command_id"),"duplicate",true));
        }
        var d=device(request.deviceCode());
        if (!controlEnabled || !cached.payload().path("controlEnabled").asBoolean() || !owns(request.deviceCode(),session)) throw bad("需要有效的设备控制权限");
        boolean supported=false;
        for (var c:d.path("supportedCommands")) if (request.command().equals(c.asText())) supported=true;
        if (!supported) throw bad("设备未声明支持该操作");
        if (request.command().equals("UAV_TAKEOFF") && (request.altitudeM()==null || !Double.isFinite(request.altitudeM()) || request.altitudeM()<1 || request.altitudeM()>120)) throw bad("起飞高度范围为 1–120 米");
        String id=UUID.randomUUID().toString();
        // Commit the audit row BEFORE network I/O. A timeout must never trigger a resend.
        jdbc.update("INSERT INTO ground_station_command(command_id,client_request_id,device_code,command_name,request_json,requested_by,status,detail) VALUES(?,?,?,?,?,?,?,?)",
                id,request.clientRequestId(),request.deviceCode(),request.command(),fingerprint,user,"PENDING","等待适配器响应");
        ((ObjectNode)body).put("commandId",id);
        try {
            JsonNode reply=call("/commands",body);
            String status=reply.path("status").asText();
            if (!Set.of("SENT","ACK_ACCEPTED","IN_PROGRESS","REJECTED","UNKNOWN").contains(status)) throw bad("适配器状态无效");
            jdbc.update("UPDATE ground_station_command SET status=?,detail=? WHERE command_id=?",status,reply.path("detail").asText(),id);
        } catch (AdapterRejected e) {
            jdbc.update("UPDATE ground_station_command SET status='REJECTED',detail=? WHERE command_id=?",e.getMessage(),id);
        } catch (Exception e) {
            jdbc.update("UPDATE ground_station_command SET status='UNKNOWN',detail='适配器响应异常，结果未知；未自动重发' WHERE command_id=?",id);
        }
        return mapper.valueToTree(Map.of("commandId",id));
    }

    public record Command(
            @jakarta.validation.constraints.NotBlank @jakarta.validation.constraints.Size(max=36) String clientRequestId,
            @jakarta.validation.constraints.NotBlank @jakarta.validation.constraints.Size(max=64) String deviceCode,
            @jakarta.validation.constraints.NotBlank @jakarta.validation.constraints.Size(max=32) String command, Double altitudeM) {}

    public record MissionRead(
            @jakarta.validation.constraints.NotBlank @jakarta.validation.constraints.Size(max=64) String deviceCode,
            @jakarta.validation.constraints.NotBlank @jakarta.validation.constraints.Pattern(regexp = "MISSION|FENCE|RALLY") String type) {}
}
