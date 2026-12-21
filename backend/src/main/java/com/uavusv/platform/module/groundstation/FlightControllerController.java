package com.uavusv.platform.module.groundstation;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.uavusv.platform.common.api.ApiResponse;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/api/ground-station/fcu")
@PreAuthorize("hasRole('ADMIN')")
public class FlightControllerController {
    private final FlightControllerService service;
    public FlightControllerController(FlightControllerService service){this.service=service;}
    private ResponseEntity<ApiResponse<JsonNode>> result(JsonNode value){
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(ApiResponse.success(value));
    }
    @GetMapping("/status/{deviceCode}")
    public ResponseEntity<ApiResponse<JsonNode>> status(@PathVariable String deviceCode){return result(service.snapshot(deviceCode));}
    @GetMapping("/operations/{id}")
    public ResponseEntity<ApiResponse<JsonNode>> operation(@PathVariable String id){return result(service.operation(id));}
    @PostMapping("/read")
    public ResponseEntity<ApiResponse<JsonNode>> read(@RequestBody ObjectNode body,Authentication auth){return result(service.read(body,auth.getName()));}
    @PostMapping("/upload")
    public ResponseEntity<ApiResponse<JsonNode>> upload(@RequestBody ObjectNode body,Authentication auth){return result(service.upload(body,auth.getName()));}
    @PostMapping("/flight-action")
    public ResponseEntity<ApiResponse<JsonNode>> flightAction(@RequestBody ObjectNode body,Authentication auth){return result(service.flightAction(body,auth.getName()));}
}
