package com.uavusv.platform.module.groundstation;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.uavusv.platform.common.exception.BusinessException;
import com.uavusv.platform.common.exception.ErrorCode;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.UUID;
@Service
public class FlightControllerService {
    private final ObjectMapper mapper;
    private final String gateway;
    private final String token;
    private final boolean enabled;
    private final boolean readEnabled;
    private final boolean controlEnabled;
    private final HttpClient client=HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
    public FlightControllerService(ObjectMapper mapper,
        @Value("${app.ground-station.gateway-url:http://127.0.0.1:18089}") String gateway,
        @Value("${app.ground-station.token:}") String token,
        @Value("${app.ground-station.enabled:false}") boolean enabled,
        @Value("${app.ground-station.mission-read-enabled:false}") boolean readEnabled,
        @Value("${app.ground-station.control-enabled:false}") boolean controlEnabled) {
        this.enabled = enabled;
        this.readEnabled = readEnabled;
        this.controlEnabled = controlEnabled;
        this.mapper=mapper;this.gateway=gateway.replaceAll("/+$","");this.token=token;
    }
    private String device(String code) {
        if (code==null || !code.matches("[A-Za-z0-9_-]{1,48}")) throw new BusinessException(ErrorCode.BAD_REQUEST,"设备编号无效");
        return code;
    }
    public JsonNode snapshot(String code) { return call("/fcu/status/"+device(code),null); }
    public JsonNode operation(String id) {
        try {UUID.fromString(id);}catch(Exception e){throw new BusinessException(ErrorCode.BAD_REQUEST,"操作编号无效");}
        return call("/fcu/operations/"+id,null);
    }
    public JsonNode read(ObjectNode body,String actor) {
        device(body.path("deviceCode").asText(null));
        var request=mapper.createObjectNode().put("deviceCode",body.path("deviceCode").asText())
            .put("clientRequestId",body.path("clientRequestId").asText(UUID.randomUUID().toString())).put("actor",actor);
        return call("/fcu/read",request);
    }
    public JsonNode upload(ObjectNode body,String actor) {
        if(body.hasNonNull("motorTestAfterUpload") && (!body.path("motorTestAfterUpload").isBoolean() || body.path("motorTestAfterUpload").asBoolean()))
            throw new BusinessException(ErrorCode.BAD_REQUEST,"地面站五秒电机测试已移除，请刷新页面");
        device(body.path("deviceCode").asText(null));
        if (!body.path("confirmReplace").isBoolean() || !body.path("confirmReplace").asBoolean()
            || !body.path("items").isArray() || body.path("items").size()<2 || body.path("items").size()>254)
            throw new BusinessException(ErrorCode.BAD_REQUEST,"需要确认替换任务，并提供有效任务项");
        boolean arm=body.path("armAfterUpload").asBoolean();
        boolean auto=body.path("autoMissionAfterUpload").asBoolean();
        if(auto) {
            if(!body.path("autoMissionAfterUpload").isBoolean() || !body.path("flightConfirmed").isBoolean() || !body.path("flightConfirmed").asBoolean())
                throw new BusinessException(ErrorCode.BAD_REQUEST,"真实 AUTO 启动需要独立的本次飞行确认");
            uuid(body.path("clientRequestId").asText(null));
            arm=true;
        }
        if (arm && (!body.path("safetyConfirmed").isBoolean() || !body.path("safetyConfirmed").asBoolean()))
            throw new BusinessException(ErrorCode.BAD_REQUEST,"解锁或飞行需要本次现场确认");
        var request=body.deepCopy();request.put("actor",actor);
        return call("/fcu/upload",request);
    }
    private void uuid(String value) {
        try {UUID.fromString(value);}catch(Exception e){throw new BusinessException(ErrorCode.BAD_REQUEST,"操作编号必须为 UUID");}
    }
    public JsonNode flightAction(ObjectNode body,String actor) {
        device(body.path("deviceCode").asText(null));uuid(body.path("clientRequestId").asText(null));
        String action=body.path("action").asText("");
        if(!java.util.Set.of("HOLD","RTL","LAND").contains(action) || !body.path("flightConfirmed").isBoolean() || !body.path("flightConfirmed").asBoolean())
            throw new BusinessException(ErrorCode.BAD_REQUEST,"飞行操作需要有效动作和本次确认");
        var request=body.deepCopy();request.put("actor",actor);
        return call("/fcu/flight-action",request);
    }
    private JsonNode call(String path,JsonNode body) {
        if (!enabled || token.length() < 32) {
            throw new BusinessException(ErrorCode.GROUND_MISSION_UNAVAILABLE, "地面站适配器未配置或未启用");
        }
        if (body != null && !readEnabled) {
            throw new BusinessException(ErrorCode.FORBIDDEN, "请先启用飞控任务读取与回读校验");
        }
        if (body != null && !"/fcu/read".equals(path) && !controlEnabled) {
            throw new BusinessException(ErrorCode.FORBIDDEN, "地面站实机控制未启用");
        }
        try {
            var builder=HttpRequest.newBuilder(URI.create(gateway+path)).timeout(Duration.ofSeconds(6))
                .header("X-Adapter-Token",token).header("Content-Type","application/json");
            if(body==null)builder.GET();else builder.POST(HttpRequest.BodyPublishers.ofString(mapper.writeValueAsString(body)));
            var response=client.send(builder.build(),HttpResponse.BodyHandlers.ofString());
            if(response.body().length()>2*1024*1024)throw new BusinessException(ErrorCode.GROUND_MISSION_ADAPTER_ERROR,"飞控响应过大");
            var data=mapper.readTree(response.body());
            if(response.statusCode()!=200){
                var code=switch(response.statusCode()){
                    case 400->ErrorCode.BAD_REQUEST;case 403->ErrorCode.FORBIDDEN;
                    case 404->ErrorCode.NOT_FOUND;case 409->ErrorCode.GROUND_MISSION_BUSY;
                    case 504->ErrorCode.GROUND_MISSION_TIMEOUT;default->ErrorCode.GROUND_MISSION_ADAPTER_ERROR;};
                throw new BusinessException(code,data.path("detail").asText("飞控适配器拒绝请求"));
            }
            return data;
        } catch(BusinessException e){throw e;}
        catch(InterruptedException e){Thread.currentThread().interrupt();throw new BusinessException(ErrorCode.GROUND_MISSION_UNAVAILABLE);}
        catch(Exception e){throw new BusinessException(ErrorCode.GROUND_MISSION_UNAVAILABLE,"适配器响应未确认；任务操作不会自动重发");}
    }
}
