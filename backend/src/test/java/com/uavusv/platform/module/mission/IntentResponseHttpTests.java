package com.uavusv.platform.module.mission;

import com.uavusv.platform.config.SecurityConfig;
import com.uavusv.platform.module.mission.controller.AlgorithmRuntimeController;
import com.uavusv.platform.module.mission.dto.response.AlgorithmRuntimeStatusResponse;
import com.uavusv.platform.module.mission.service.AlgorithmRuntimeManager;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.WebMvcTest;
import org.springframework.test.context.ContextConfiguration;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;

import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.user;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@WebMvcTest(AlgorithmRuntimeController.class)
@ContextConfiguration(classes = {AlgorithmRuntimeController.class, SecurityConfig.class})
class IntentResponseHttpTests {
    private static final String API = "/api/algorithm-runs/27/intent-response";
    @Autowired MockMvc mvc;
    @MockitoBean AlgorithmRuntimeManager manager;

    @Test void requiresAnAuthenticatedAdminWithCsrf() throws Exception {
        mvc.perform(post(API).with(csrf())).andExpect(status().isUnauthorized());
        mvc.perform(post(API).with(user("viewer").roles("VIEWER")).with(csrf())).andExpect(status().isForbidden());
        mvc.perform(post(API).with(user("admin").roles("ADMIN"))).andExpect(status().isForbidden());
        verifyNoInteractions(manager);
    }

    @Test void acceptsConfirmationWithoutClientProvidedTargetsOrActions() throws Exception {
        when(manager.confirmIntentResponse(27L)).thenReturn(
                new AlgorithmRuntimeStatusResponse(27L, "ESCORT_GUARD", "RUNNING", 32, null, null));
        mvc.perform(post(API).with(user("admin").roles("ADMIN")).with(csrf()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value("SUCCESS"))
                .andExpect(jsonPath("$.data.runId").value(27))
                .andExpect(jsonPath("$.data.state").value("RUNNING"));
    }
}
