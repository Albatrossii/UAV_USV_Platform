package com.uavusv.platform.module.sensor.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class San60LiveServiceTests {
    private final ObjectMapper mapper = new ObjectMapper();

    @Test void pairsOnlyCurrentPositionAndRejectsDuplicatesAndJumps() throws Exception {
        var service = new San60LiveService("uav-01/uav_01_san60");
        var data = mapper.createObjectNode().put("vehicle_id", "uav-01").put("stream_id", "uav_01_san60")
                .put("start_hz", 2460000000L).put("stop_hz", 2464000000L);
        data.putArray("powers_dbm").add(-65).add(-55).add(-68);
        var fix = data.putObject("gnss").put("valid", true).put("fix_type", 6).put("satellites_used", 9)
                .put("age_s", 0.2).put("latitude", 29.53).put("longitude", 106.6).put("altitude_m", 100);
        var frame = mapper.createObjectNode().put("sequence", 1);
        service.observe(frame, data);
        service.observe(frame, data);
        assertEquals(1, service.state().path("frames").asInt());
        assertEquals(1, service.state().at("/spatial/track").size());
        fix.put("age_s", 5);
        service.observe(frame.put("sequence", 2), data);
        assertEquals(1, service.state().path("unpaired").asInt());
        fix.put("age_s", 0.1).put("latitude", 30.0);
        service.observe(frame.put("sequence", 3), data);
        assertEquals(1, service.state().path("rejected_jumps").asInt());
        assertEquals(1, service.state().at("/spatial/track").size());
        service.control(mapper.createObjectNode().put("action", "stop"));
        assertFalse(service.state().path("streaming").asBoolean());
        service.control(mapper.createObjectNode().put("action", "clear"));
        assertEquals(0, service.state().at("/spatial/track").size());
    }

    @Test
    @org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable(named = "SAN60_INTERPOLATION_WORKER", matches = ".+")
    void runsNativeWorkerOnASparseGrid() {
        var service = new San60InterpolationService(mapper, System.getenv("SAN60_INTERPOLATION_WORKER"));
        var grid = mapper.createObjectNode().put("rows", 3).put("cols", 3).put("frequency", 2462);
        grid.putArray("values").add(.00001).add(0).add(.0001).add(0).add(0).add(0).add(.000001).add(0).add(.000003);
        var output = service.interpolate(grid);
        assertEquals("ei2d.dll", output.path("engine").asText());
        assertEquals(9, output.path("values").size());
        assertTrue(output.at("/values/4").asDouble() > 0);
    }

    @Test void interpolatesOnlyMissingLinearPowerAndValidatesGrid() {
        var service = new San60InterpolationService(mapper, "");
        var grid = mapper.createObjectNode().put("rows", 2).put("cols", 2).put("frequency", 2462);
        var cells = grid.putArray("values").add(1).add(2).add(3).add(0);
        var output = service.interpolate(grid);
        assertEquals("IDW", output.path("engine").asText());
        assertEquals(3, output.at("/values/2").asDouble());
        assertEquals(2.2, output.at("/values/3").asDouble(), 1e-8);
        cells.removeAll().add(1).add(2).add(0).add(0);
        assertThrows(San60Service.San60Exception.class, () -> service.interpolate(grid));
        grid.put("rows", 129);
        assertThrows(San60Service.San60Exception.class, () -> service.interpolate(grid));
    }
}
