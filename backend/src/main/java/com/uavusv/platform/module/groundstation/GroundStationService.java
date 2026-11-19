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

import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.*;

/** Ground-station telemetry never updates ROS/Unity's authoritative runtime. */
@Service
public class GroundStationService {
    private final ObjectMapper mapper;
    private final JdbcTemplate jdbc;
    private final boolean enabled;
    private final boolean controlEnabled;
    private final String gateway;
    private final String token;
    private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
    private volatile JsonNode cached;
    private volatile long fetchedAt;
    private final Map<String, Lease> leases = new HashMap<>();
    private record Lease(String session, long expires) {}
    private static class AdapterRejected extends RuntimeException {
        AdapterRejected() { super("适配器明确拒绝请求，未下发设备命令"); }
    }

    public GroundStationService(ObjectMapper mapper, JdbcTemplate jdbc,
            @Value("${app.ground-station.enabled:false}") boolean enabled,
            @Value("${app.ground-station.control-enabled:false}") boolean controlEnabled,
            @Value("${app.ground-station.gateway-url:http://127.0.0.1:18089}") String gateway,
            @Value("${app.ground-station.token:}") String token) {
        this.mapper=mapper; this.jdbc=jdbc; this.enabled=enabled; this.controlEnabled=controlEnabled;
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
        } catch (Exception e) { cached=null; fetchedAt=0; leases.clear(); return; }
        if (token.length()<32) return;
        try {
            JsonNode next=call("/status",null);
            if (!next.path("devices").isArray() || !next.path("commands").isArray()) throw bad("适配器响应格式错误");
            cached=next; fetchedAt=System.currentTimeMillis();
            for (var command:next.path("commands")) {
                String status=command.path("status").asText();
                if (Set.of("ACK_ACCEPTED","IN_PROGRESS","REJECTED","UNKNOWN").contains(status)) {
                    jdbc.update("UPDATE ground_station_command SET status=?, detail=? WHERE command_id=? AND status IN ('SENT','IN_PROGRESS')",
                            status,command.path("detail").asText().substring(0,Math.min(500,command.path("detail").asText().length())),
                            command.path("commandId").asText());
                }
            }
        } catch (Exception e) {
            cached=null; fetchedAt=0; leases.clear();
        }
    }

    private boolean available() { return enabled && cached!=null && System.currentTimeMillis()-fetchedAt<5000 && cached.path("adapterOnline").asBoolean(); }

    public synchronized ObjectNode snapshot(String session) {
        var result=mapper.createObjectNode();
        boolean online=available();
        result.put("enabled",enabled).put("adapterOnline",online)
                .put("controlEnabled",online && controlEnabled && cached.path("controlEnabled").asBoolean())
                .put("detail", !enabled?"地面站接入尚未启用，请按联调文档配置适配服务":!online?"适配服务不可达或数据已过期":cached.path("detail").asText())
                .put("gatewayUrl",gateway).put("protocol","MAVLink / ardupilotmega");
        result.set("devices",online?cached.path("devices").deepCopy():mapper.createArrayNode());
        result.put("udpPort",online?cached.path("udpPort").asInt():0);
        for (var device:result.path("devices")) {
            var d=(ObjectNode)device;
            d.put("leaseOwned", owns(d.path("deviceCode").asText(),session));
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

    private JsonNode device(String code) {
        if (!available()) throw bad("适配器不可达，未发送设备指令");
        for (var d:cached.path("devices")) if (code.equals(d.path("deviceCode").asText()) && d.path("online").asBoolean()) return d;
        throw bad("设备不在线或未配置");
    }

    public synchronized Map<String,Object> lease(String code, String session, boolean release) {
        if (release) { if (owns(code,session)) leases.remove(code); return Map.of("owned",false); }
        device(code);
        if (!controlEnabled || !cached.path("controlEnabled").asBoolean()) throw bad("平台或适配器的控制开关未启用");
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
        if (!controlEnabled || !cached.path("controlEnabled").asBoolean() || !owns(request.deviceCode(),session)) throw bad("需要有效的设备控制权限");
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
}
