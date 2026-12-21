package com.uavusv.platform.module.trajectory.controller;

import com.fasterxml.jackson.databind.JsonNode;
import com.uavusv.platform.common.api.ApiResponse;
import com.uavusv.platform.module.trajectory.service.TrajectoryService;
import com.uavusv.platform.module.trajectory.service.TrajectoryService.TrajectoryException;
import java.io.IOException;
import java.io.InputStream;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/trajectory")
public class TrajectoryController {
    private final TrajectoryService service;

    public TrajectoryController(TrajectoryService service) {
        this.service = service;
    }

    @GetMapping("/labels")
    public ResponseEntity<ApiResponse<JsonNode>> labels() {
        return success(service.labels());
    }

    @GetMapping("/presets")
    public ResponseEntity<ApiResponse<JsonNode>> presets() {
        return success(service.presets());
    }

    @PostMapping(value = "/classify", consumes = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<ApiResponse<JsonNode>> classify(InputStream body) throws IOException {
        // Bound the body even for chunked requests and preserve the original coordinate precision.
        return success(service.classify(body.readNBytes(TrajectoryService.MAX_REQUEST_BYTES + 1)));
    }

    private ResponseEntity<ApiResponse<JsonNode>> success(JsonNode result) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(ApiResponse.success(result));
    }

    @ExceptionHandler(TrajectoryException.class)
    public ResponseEntity<ApiResponse<Void>> failure(TrajectoryException exception) {
        String code = exception.getMessage();
        return ResponseEntity.status(exception.status()).cacheControl(CacheControl.noStore())
                .body(ApiResponse.failure(code, code));
    }
}
