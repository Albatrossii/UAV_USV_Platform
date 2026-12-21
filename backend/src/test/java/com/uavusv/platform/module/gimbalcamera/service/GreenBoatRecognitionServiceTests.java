package com.uavusv.platform.module.gimbalcamera.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.uavusv.platform.common.exception.BusinessException;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class GreenBoatRecognitionServiceTests {
    @Test
    @org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable(named = "GREEN_BOAT_LOCAL_ROOT", matches = ".+")
    void recognisesBlankFramesWithoutStartingAWebListener() throws Exception {
        var root = java.nio.file.Path.of(System.getenv("GREEN_BOAT_LOCAL_ROOT"));
        var bytes = new java.io.ByteArrayOutputStream();
        javax.imageio.ImageIO.write(new java.awt.image.BufferedImage(480, 320, 1), "jpg", bytes);
        try (var worker = new GreenBoatLocalInference(root)) {
            var mapper = new ObjectMapper();
            for (int i = 0; i < 2; i++) {
                var response = mapper.readTree(worker.infer(bytes.toByteArray()));
                assertEquals(GreenBoatRecognitionService.MODEL_HASH, response.path("modelSha256").asText());
                assertEquals(480, response.path("width").asInt());
                assertEquals(0, response.path("detections").size());
            }
        }
    }

    @Test void requiresThreeDifferentFreshFramesAndOnlyPreviewsOnce() {
        var mapper = new ObjectMapper();
        var service = new GreenBoatRecognitionService(new GimbalCameraFrameService(), mapper, true, "a".repeat(32), "");
        var result = mapper.createObjectNode().put("model", "green_boat_v3")
                .put("modelSha256", GreenBoatRecognitionService.MODEL_HASH)
                .put("width", 320).put("height", 240).put("imageBase64", "YWJj");
        var boat = result.putArray("detections").addObject().put("classId", 0).put("className", "green_boat_hull")
                .put("confidence", .8);
        boat.putArray("bbox").add(10).add(25).add(86).add(107);
        long now = System.currentTimeMillis() - 200;
        service.applyInference(result, now);
        service.applyInference(result, now);
        service.applyInference(result, now + 10);
        assertNull(service.status().eventId());
        service.applyInference(result, now + 20);
        assertEquals("CONFIRMED", service.status().state());
        assertEquals(.8, service.status().detections().get(0).confidence());
        String id = service.status().eventId();
        var preview = service.trigger(id, "test");
        assertEquals("PREVIEW_ONLY", preview.state());
        assertSame(preview, service.trigger(id, "test"));
        assertNull(preview.command());
        boat.put("confidence", .2);
        service.applyInference(result, now + 30);
        assertTrue(service.status().detections().isEmpty());
        assertThrows(BusinessException.class, () -> service.trigger(id, "test"));
        result.put("modelSha256", "invalid");
        assertThrows(IllegalArgumentException.class, () -> service.applyInference(result, now + 40));
        service.stop();
    }
}
