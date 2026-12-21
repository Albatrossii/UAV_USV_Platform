package com.uavusv.platform.module.gimbalcamera.controller;
import com.uavusv.platform.common.api.ApiResponse;
import com.uavusv.platform.module.gimbalcamera.dto.*;
import com.uavusv.platform.module.gimbalcamera.service.GimbalCameraService;
import com.uavusv.platform.module.gimbalcamera.service.GimbalCameraFrameService;
import jakarta.validation.Valid;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
@RestController @RequestMapping("/api/gimbal-camera")
public class GimbalCameraController {
 private final GimbalCameraService service;
 private final GimbalCameraFrameService frames;
 public GimbalCameraController(GimbalCameraService service,GimbalCameraFrameService frames){this.service=service;this.frames=frames;}
 @GetMapping("/status") public ApiResponse<GimbalCameraStatusResponse> status(){return ApiResponse.success(service.status());}
 @PreAuthorize("hasRole('ADMIN')")
 @PostMapping("/commands") public ApiResponse<GimbalCameraCommandResponse> command(@Valid @RequestBody GimbalCameraCommandRequest request){return ApiResponse.success(service.send(request));}
 @ExceptionHandler(ResponseStatusException.class)
 public ResponseEntity<ApiResponse<Void>> commandError(ResponseStatusException error) {
  return ResponseEntity.status(error.getStatusCode()).cacheControl(CacheControl.noStore())
   .body(ApiResponse.failure("GIMBAL_COMMAND", error.getReason()));
 }
 @GetMapping(value="/frame", produces=MediaType.IMAGE_JPEG_VALUE)
 public ResponseEntity<byte[]> frame(@RequestParam(defaultValue="0") long since){
  var snapshot=frames.snapshot();
  byte[] jpeg=snapshot.jpeg();
  if(jpeg==null||snapshot.timestamp()<=since||System.currentTimeMillis()-snapshot.timestamp()>2500)return ResponseEntity.status(HttpStatus.NO_CONTENT).cacheControl(CacheControl.noStore()).build();
  return ResponseEntity.ok().cacheControl(CacheControl.noStore()).header(HttpHeaders.PRAGMA,"no-cache")
   .header("X-Frame-Timestamp",Long.toString(snapshot.timestamp())).body(jpeg);
 }
}
