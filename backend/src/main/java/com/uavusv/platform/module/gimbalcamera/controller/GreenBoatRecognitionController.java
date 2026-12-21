package com.uavusv.platform.module.gimbalcamera.controller;

import com.uavusv.platform.common.api.ApiResponse;
import com.uavusv.platform.module.gimbalcamera.service.GreenBoatRecognitionService;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/gimbal-camera/green-boat")
public class GreenBoatRecognitionController {
    private final GreenBoatRecognitionService recognition;
    public GreenBoatRecognitionController(GreenBoatRecognitionService recognition) {
        this.recognition = recognition;
    }
    @GetMapping("/status")
    public ApiResponse<GreenBoatRecognitionService.Status> status() {
        return ApiResponse.success(recognition.status());
    }
    @GetMapping(value = "/image", produces = MediaType.IMAGE_JPEG_VALUE)
    public ResponseEntity<byte[]> image() {
        byte[] jpeg = recognition.image();
        if (jpeg == null) return ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build();
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(jpeg);
    }
    public record TriggerRequest(@NotBlank String eventId) {}
    @PostMapping("/trigger")
    @PreAuthorize("hasRole('ADMIN')")
    public ApiResponse<GreenBoatRecognitionService.TriggerResult> trigger(
            @Valid @RequestBody TriggerRequest request, Authentication authentication) {
        return ApiResponse.success(recognition.trigger(request.eventId(), authentication.getName()));
    }
}
