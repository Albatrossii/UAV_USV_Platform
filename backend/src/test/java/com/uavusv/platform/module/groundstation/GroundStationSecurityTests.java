package com.uavusv.platform.module.groundstation;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.uavusv.platform.config.SecurityConfig;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import static org.mockito.Mockito.*;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@WebMvcTest(GroundStationController.class)
@org.springframework.test.context.ContextConfiguration(classes={GroundStationController.class,SecurityConfig.class})
@Import(SecurityConfig.class)
class GroundStationSecurityTests {
    @Autowired MockMvc mvc;
    @MockitoBean GroundStationService service;
    @Test void telemetryRequiresLogin() throws Exception {mvc.perform(get("/api/ground-station/status")).andExpect(status().isUnauthorized());}
    @Test void writesRequireCsrf() throws Exception {mvc.perform(post("/api/ground-station/leases/uav-01").with(user("admin").roles("ADMIN"))).andExpect(status().isForbidden());}
    @Test void viewerCannotAcquireControl() throws Exception {mvc.perform(post("/api/ground-station/leases/uav-01").with(user("viewer").roles("VIEWER")).with(csrf())).andExpect(status().isForbidden());}
    @Test void adminCanAcquireWithCsrf() throws Exception {mvc.perform(post("/api/ground-station/leases/uav-01").with(user("admin").roles("ADMIN")).with(csrf())).andExpect(status().isOk());}

    private MockHttpServletRequestBuilder missionRead(String body) {
        return post("/api/ground-station/missions/read").contentType(MediaType.APPLICATION_JSON).content(body);
    }

    @Test void missionReadRequiresLoginAdminAndCsrf() throws Exception {
        String body = "{\"deviceCode\":\"uav-01\",\"type\":\"MISSION\"}";
        mvc.perform(missionRead(body).with(csrf())).andExpect(status().isUnauthorized());
        mvc.perform(missionRead(body).with(user("viewer").roles("VIEWER")).with(csrf())).andExpect(status().isForbidden());
        mvc.perform(missionRead(body).with(user("admin").roles("ADMIN"))).andExpect(status().isForbidden());
        verifyNoInteractions(service);
    }

    @Test void missionReadRejectsUnknownTypeOrBlankDevice() throws Exception {
        mvc.perform(missionRead("{\"deviceCode\":\"uav-01\",\"type\":\"UPLOAD\"}").with(user("admin").roles("ADMIN")).with(csrf()))
                .andExpect(status().isBadRequest());
        mvc.perform(missionRead("{\"deviceCode\":\" \",\"type\":\"MISSION\"}").with(user("admin").roles("ADMIN")).with(csrf()))
                .andExpect(status().isBadRequest());
        verifyNoInteractions(service);
    }

    @Test void adminCanReadWithCsrfAndResponseIsNotCached() throws Exception {
        var request = new GroundStationService.MissionRead("uav-01", "FENCE");
        var result = new ObjectMapper().createObjectNode().put("deviceCode", "uav-01").put("type", "FENCE");
        result.putArray("items");
        when(service.readMission(request)).thenReturn(result);
        mvc.perform(missionRead("{\"deviceCode\":\"uav-01\",\"type\":\"FENCE\"}").with(user("admin").roles("ADMIN")).with(csrf()))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.data.items").isArray());
        verify(service).readMission(request);
    }
}
