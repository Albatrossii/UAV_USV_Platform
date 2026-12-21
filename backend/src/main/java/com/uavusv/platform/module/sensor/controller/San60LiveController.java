package com.uavusv.platform.module.sensor.controller;

import com.fasterxml.jackson.databind.JsonNode;
import com.uavusv.platform.common.api.ApiResponse;
import com.uavusv.platform.module.sensor.service.San60Service;
import com.uavusv.platform.module.sensor.service.San60InterpolationService;
import com.uavusv.platform.module.sensor.service.San60LiveService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/san60")
public class San60LiveController {
    private final San60InterpolationService interpolation;
    private final San60LiveService live;
    private final ObjectMapper mapper;

    public San60LiveController(San60InterpolationService interpolation,
                           San60LiveService live, ObjectMapper mapper) {
        this.interpolation = interpolation;
        this.live = live;
        this.mapper = mapper;
    }

    @GetMapping("/live/state")
    public ResponseEntity<ApiResponse<JsonNode>> liveState() {
        var state = live.state();
        var result = mapper.createObjectNode();
        result.put("serviceUrl", "local://san60-live");
        result.set("state", state);
        result.put("serviceAvailable", true);
        result.put("connected", state.path("streaming").asBoolean());
        result.put("message", state.path("message").asText());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(ApiResponse.success(result));
    }

    @PostMapping("/live/control")
    public ApiResponse<JsonNode> liveControl(@RequestBody JsonNode command) {
        return ApiResponse.success(live.control(command));
    }

    @PostMapping("/interpolate")
    public ApiResponse<JsonNode> interpolate(@RequestBody JsonNode grid) { return ApiResponse.success(interpolation.interpolate(grid)); }

    @ExceptionHandler(San60Service.San60Exception.class)
    public ResponseEntity<ApiResponse<Void>> error(San60Service.San60Exception exception) {
        return ResponseEntity.status(exception.status()).cacheControl(CacheControl.noStore())
                .body(ApiResponse.failure("SAN60_" + exception.status(), exception.getMessage()));
    }
}
