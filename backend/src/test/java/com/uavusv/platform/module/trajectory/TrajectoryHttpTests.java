package com.uavusv.platform.module.trajectory;

import com.sun.net.httpserver.HttpServer;
import com.uavusv.platform.config.SecurityConfig;
import com.uavusv.platform.module.trajectory.controller.TrajectoryController;
import com.uavusv.platform.module.trajectory.service.TrajectoryService;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.WebMvcTest;
import org.springframework.http.MediaType;
import org.springframework.test.context.ContextConfiguration;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.user;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@WebMvcTest(TrajectoryController.class)
@ContextConfiguration(classes = {TrajectoryController.class, TrajectoryService.class, SecurityConfig.class})
class TrajectoryHttpTests {
    private static final String API = "/api/trajectory/";
    private static final String PRESET = """
            {"preset_id":"PRESET_01"}
            """;
    private static final String RESULT = """
            {"class_id":"CLASS_02","confidence":0.75,
             "stages":["MODE_CRUISE","MODE_CONTINUOUS_OBS","MODE_KEEP_CRUISE"]}
            """;

    private record Request(String method, String uri, String body, String cookie) {}
    private static HttpServer upstream;
    private static volatile Request request;
    private static volatile String response;
    private static volatile int responseStatus;

    @Autowired MockMvc mvc;

    @DynamicPropertySource
    static void start(DynamicPropertyRegistry registry) throws IOException {
        upstream = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        upstream.createContext("/", exchange -> {
            try (exchange) {
                request = new Request(exchange.getRequestMethod(), exchange.getRequestURI().toString(),
                        new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8),
                        exchange.getRequestHeaders().getFirst("Cookie"));
                byte[] bytes = response.getBytes(StandardCharsets.UTF_8);
                if (responseStatus == 307) exchange.getResponseHeaders().set("Location", "/other");
                exchange.sendResponseHeaders(responseStatus, bytes.length);
                exchange.getResponseBody().write(bytes);
            }
        });
        upstream.start();
        registry.add("app.trajectory.service-url", () -> "http://127.0.0.1:" + upstream.getAddress().getPort());
    }

    @AfterAll static void stop() { upstream.stop(0); }

    @BeforeEach void reset() {
        request = null;
        response = RESULT;
        responseStatus = 200;
    }

    private MockHttpServletRequestBuilder classify(String body) {
        return post(API + "classify").contentType(MediaType.APPLICATION_JSON).content(body)
                .with(user("viewer")).with(csrf());
    }

    @Test void requiresLoginAndCsrf() throws Exception {
        mvc.perform(get(API + "presets")).andExpect(status().isUnauthorized());
        mvc.perform(get(API + "labels")).andExpect(status().isUnauthorized());
        mvc.perform(post(API + "classify").with(user("viewer")).contentType(MediaType.APPLICATION_JSON)
                .content(PRESET)).andExpect(status().isForbidden());
        assertThat(request).isNull();
    }

    @Test void sendsOnlyTheOriginalJsonToTheFixedEndpointAndReturnsThePredictedClass() throws Exception {
        mvc.perform(classify(PRESET).queryParam("url", "https://example.org/").header("Cookie", "session=private"))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.code").value("SUCCESS"))
                .andExpect(jsonPath("$.data.class_id").value("CLASS_02"))
                .andExpect(jsonPath("$.data.confidence").value(0.75))
                .andExpect(jsonPath("$.data.stages[2]").value("MODE_KEEP_CRUISE"));
        assertThat(request).isEqualTo(new Request("POST", API + "classify", PRESET, null));
    }

    @Test void readsCurrentLabelsAndPresets() throws Exception {
        response = """
                {"class_display_zh":{"CLASS_02":"B"},"stage_display_zh":{}}
                """;
        mvc.perform(get(API + "labels").with(user("viewer"))).andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.data.class_display_zh.CLASS_02").value("B"));
        assertThat(request.uri()).isEqualTo(API + "labels");
        response = """
                {"data_source":"csv","presets":[{"preset_id":"PRESET_01","rows":[]}]}
                """;
        mvc.perform(get(API + "presets").with(user("viewer"))).andExpect(status().isOk())
                .andExpect(jsonPath("$.data.presets[0].preset_id").value("PRESET_01"));
        assertThat(request.uri()).isEqualTo(API + "presets");
    }

    @Test void delegatesWindowValidationAndPreservesSafeErrorCodesOnly() throws Exception {
        String rows = """
                {"rows":[{"timestamp":1234567.890123456789}]}
                """;
        responseStatus = 422;
        response = "{\"detail\":\"INVALID_WINDOW\"}";
        mvc.perform(classify(rows)).andExpect(status().isUnprocessableEntity())
                .andExpect(jsonPath("$.code").value("INVALID_WINDOW"));
        assertThat(request.body()).isEqualTo(rows);
        responseStatus = 503;
        response = "{\"detail\":\"MODEL_UNAVAILABLE\"}";
        mvc.perform(classify(PRESET)).andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.code").value("MODEL_UNAVAILABLE"));
        response = "{\"detail\":\"failed at /private/path\"}";
        mvc.perform(classify(PRESET)).andExpect(status().isBadGateway())
                .andExpect(jsonPath("$.message").value("TRAJECTORY_BAD_RESPONSE"));
    }

    @Test void neverRepostsCoordinatesToRedirects() throws Exception {
        responseStatus = 307;
        response = "";
        mvc.perform(classify(PRESET)).andExpect(status().isBadGateway());
        assertThat(request.uri()).isEqualTo(API + "classify");
    }

    @Test void rejectsInvalidPredictions() throws Exception {
        for (String invalid : new String[] {"<html>", RESULT.replace("0.75", "2"), RESULT.replace("02", "12"),
                RESULT.replace("MODE_KEEP_CRUISE", "invalid")}) {
            response = invalid;
            mvc.perform(classify(PRESET)).andExpect(status().isBadGateway())
                    .andExpect(jsonPath("$.code").value("TRAJECTORY_BAD_RESPONSE"));
        }
    }

    @Test void boundsInputBeforeForwarding() throws Exception {
        mvc.perform(classify(" ".repeat(TrajectoryService.MAX_REQUEST_BYTES + 1)))
                .andExpect(status().isPayloadTooLarge());
        mvc.perform(classify("")).andExpect(status().isBadRequest());
        assertThat(request).isNull();
    }
}
