package com.uavusv.platform.module.mission;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.uavusv.platform.common.exception.BusinessException;
import com.uavusv.platform.common.exception.ErrorCode;
import com.uavusv.platform.module.mission.entity.MissionRun;
import com.uavusv.platform.module.mission.repository.MissionRunRepository;
import com.uavusv.platform.module.mission.service.AlgorithmCatalogService;
import com.uavusv.platform.module.mission.service.AlgorithmRuntimeManager;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class IntentResponseTests {
    private static final long RUN = 27L;
    private static final String ESCORT = "ESCORT_GUARD";
    private final ObjectMapper json = new ObjectMapper();
    private final ObjectNode intent = json.createObjectNode()
            .put("model", "double_99").put("mode", "manual").put("status", "RECOGNIZED")
            .put("responseActive", false).put("operatorOverride", false)
            .put("class_id", "CLASS_09").put("responseAction", "converge").put("observedFrames", 32);
    @TempDir Path directory;
    private AlgorithmRuntimeManager manager;

    // Exercise the public NDJSON boundary with a JDK-only runner. No Python, model or network is needed.
    private void prepare(String algorithm, boolean standalone, String state) throws IOException {
        var repository = mock(MissionRunRepository.class);
        if (!standalone) {
            var run = mock(MissionRun.class);
            when(run.getAlgorithmCode()).thenReturn(algorithm);
            when(repository.findById(RUN)).thenReturn(Optional.of(run));
        }
        var frame = Map.of("sequence", 1, "metrics", Map.of("enemyIntent", intent));
        Files.writeString(directory.resolve("events"), json.writeValueAsString(Map.of("event", "runtimeReady", "state", state))
                + "\n" + json.writeValueAsString(Map.of("event", "frame", "payload", frame)));
        var runner = Files.writeString(directory.resolve("Runner.java"), """
                import java.nio.file.*;
                class Runner {
                    public static void main(String[] args) throws Exception {
                        System.out.println(Files.readString(Path.of("events")));
                        Files.copy(System.in, Path.of("commands"));
                    }
                }
                """);
        var java = Path.of(System.getProperty("java.home"), "bin", "java");
        manager = new AlgorithmRuntimeManager(json, repository, mock(AlgorithmCatalogService.class),
                java.toString(), runner.toString());
        manager.prepare(RUN, algorithm, Map.of("standaloneVirtualSimulation", standalone));
    }

    @AfterEach void close() {
        if (manager != null) manager.close();
    }

    private String commands() throws IOException {
        manager.close(); // Close stdin and let the runner finish recording complete lines.
        return Files.readString(directory.resolve("commands"));
    }

    @Test void manualConfirmationSendsOnlyTheReleaseSignalForTheMatchingRun() throws IOException {
        prepare(ESCORT, true, "RUNNING");
        assertThat(assertThrows(BusinessException.class, () -> manager.confirmIntentResponse(RUN + 1)).getErrorCode())
                .isEqualTo(ErrorCode.NOT_FOUND);
        assertThat(manager.confirmIntentResponse(RUN).runId()).isEqualTo(RUN);
        var lines = commands().lines().toList();
        assertThat(lines).hasSize(1);
        assertThat(json.readTree(lines.get(0))).isEqualTo(json.createObjectNode().put("kind", "SIMULATION_INTENT_CONFIRM"));
    }

    @ParameterizedTest
    @CsvSource({
            "ESCORT_GUARD, false, RUNNING",
            "GB_SFLA_CS, true, RUNNING",
            "ESCORT_GUARD, true, PAUSED",
            "ESCORT_GUARD, true, PREPARED"
    })
    void rejectsIneligibleRuntimes(String algorithm, boolean standalone, String state) throws IOException {
        prepare(algorithm, standalone, state);
        assertNotPending();
    }

    @ParameterizedTest
    @CsvSource({
            "model, legacy", "mode, automatic", "status, OBSERVING", "status, CLASSIFYING",
            "status, ERROR", "responseActive, true", "operatorOverride, true"
    })
    void rejectsWhenTheAuthoritativeFrameIsNotWaitingForConfirmation(String key, String value) throws IOException {
        if ("true".equals(value)) intent.put(key, true);
        else intent.put(key, value);
        prepare(ESCORT, true, "RUNNING");
        assertNotPending();
    }

    private void assertNotPending() throws IOException {
        var error = assertThrows(BusinessException.class, () -> manager.confirmIntentResponse(RUN));
        assertThat(error.getErrorCode()).isEqualTo(ErrorCode.BAD_REQUEST);
        assertThat(error.getMessage()).isEqualTo("INTENT_RESPONSE_NOT_PENDING");
        assertThat(commands()).isEmpty();
    }

    @ParameterizedTest
    @ValueSource(strings = {"OBSERVING", "RECOGNIZED", "ERROR"})
    void protectsBothTargetsThroughoutTheDisplay(String status) throws IOException {
        intent.put("status", status);
        prepare(ESCORT, true, "RUNNING");
        var placement = assertThrows(BusinessException.class, () -> manager.placeThreat(RUN, 1, 2));
        var capture = assertThrows(BusinessException.class, () -> manager.activateCapture(RUN, "THREAT-002"));
        for (var error : new BusinessException[] {placement, capture}) {
            assertThat(error.getErrorCode()).isEqualTo(ErrorCode.BAD_REQUEST);
            assertThat(error.getMessage()).isEqualTo("FORMATION_DISPLAY_ONLY");
        }
        assertThat(commands()).isEmpty();
    }

    @Test void targetProtectionIsScopedToTheTrajectoryDisplay() throws IOException {
        intent.removeAll();
        prepare(ESCORT, true, "RUNNING");
        manager.placeThreat(RUN, 1, 2);
        var lines = commands().lines().toList();
        assertThat(lines).hasSize(1);
        assertThat(json.readTree(lines.get(0)).path("action").asText()).isEqualTo("PLACE_THREAT");
    }
}
