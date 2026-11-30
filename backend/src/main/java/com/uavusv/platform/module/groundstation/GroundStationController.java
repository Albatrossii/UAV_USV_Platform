package com.uavusv.platform.module.groundstation;

import com.fasterxml.jackson.databind.node.ObjectNode;
import com.uavusv.platform.common.api.ApiResponse;
import jakarta.servlet.http.HttpSession;
import jakarta.validation.Valid;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/ground-station")
public class GroundStationController {
    private final GroundStationService service;
    public GroundStationController(GroundStationService service) { this.service=service; }

    @GetMapping("/status")
    public ApiResponse<?> status(HttpSession session) { return ApiResponse.success(service.snapshot(session.getId())); }

    @PostMapping("/missions/read")
    @PreAuthorize("hasRole('ADMIN')")
    public ResponseEntity<ApiResponse<ObjectNode>> readMission(@Valid @RequestBody GroundStationService.MissionRead request) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(ApiResponse.success(service.readMission(request)));
    }

    @PostMapping("/leases/{deviceCode}")
    @PreAuthorize("hasRole('ADMIN')")
    public ApiResponse<?> lease(@PathVariable String deviceCode, HttpSession session) {
        return ApiResponse.success(service.lease(deviceCode,session.getId(),false));
    }

    @DeleteMapping("/leases/{deviceCode}")
    @PreAuthorize("hasRole('ADMIN')")
    public ApiResponse<?> release(@PathVariable String deviceCode, HttpSession session) {
        return ApiResponse.success(service.lease(deviceCode,session.getId(),true));
    }

    @PostMapping("/commands")
    @PreAuthorize("hasRole('ADMIN')")
    public ApiResponse<?> command(@jakarta.validation.Valid @RequestBody GroundStationService.Command request, HttpSession session, Authentication auth) {
        return ApiResponse.success(service.command(request,session.getId(),auth.getName()));
    }
}
