package com.uavusv.platform.module.groundstation;

import com.uavusv.platform.config.SecurityConfig;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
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
}
