package com.uavusv.platform.module.groundstation;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpServer;
import com.uavusv.platform.common.exception.BusinessException;
import com.uavusv.platform.common.exception.ErrorCode;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.springframework.core.io.ClassPathResource;
import java.net.InetSocketAddress;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import static org.junit.jupiter.api.Assertions.*;

class GroundStationServiceTests {
    final ObjectMapper mapper=new ObjectMapper();
    JdbcTemplate jdbc;
    HttpServer server;
    ExecutorService serverExecutor;
    GroundStationService service;
    ObjectNode state;
    AtomicInteger sends=new AtomicInteger();
    volatile boolean reject;
    final AtomicInteger missionReads = new AtomicInteger();
    volatile ObjectNode missionResult;
    volatile int missionStatus = 200;
    volatile CountDownLatch missionEntered;
    volatile CountDownLatch missionMayComplete;

    @BeforeEach void setup() throws Exception {
        var ds=new JdbcDataSource();ds.setURL("jdbc:h2:mem:"+UUID.randomUUID()+";MODE=MySQL;DB_CLOSE_DELAY=-1");
        new ResourceDatabasePopulator(new ClassPathResource("db/migration/V22__create_ground_station_audit.sql")).execute(ds);
        jdbc=new JdbcTemplate(ds);
        state=(ObjectNode)mapper.readTree("{\"adapterOnline\":true,\"controlEnabled\":true,\"devices\":[{\"deviceCode\":\"uav-01\",\"online\":true,\"missionReadEnabled\":true,\"supportedCommands\":[\"UAV_RETURN\"]}],\"commands\":[]}");
        missionResult = (ObjectNode) mapper.readTree("""
                {"deviceCode":"uav-01","type":"MISSION","items":[
                  {"seq":0,"frame":6,"command":16,"current":0,"autocontinue":true,
                   "x":100000000,"y":200000000,"z":20.0,"param1":0,"param2":1,"param3":null,"param4":0}
                ]}
                """);
        server=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
        serverExecutor = Executors.newCachedThreadPool();
        server.setExecutor(serverExecutor);
        server.createContext("/",exchange->{
            assertEquals("x".repeat(32),exchange.getRequestHeaders().getFirst("X-Adapter-Token"));
            byte[] body;
            String path = exchange.getRequestURI().getPath();
            int status = 200;
            if (path.equals("/status")) body=mapper.writeValueAsBytes(state);
            else if (path.equals("/missions/read")) {
                missionReads.incrementAndGet();
                var request = mapper.readTree(exchange.getRequestBody());
                assertEquals("POST", exchange.getRequestMethod());
                assertEquals("uav-01", request.path("deviceCode").textValue());
                assertEquals("MISSION", request.path("type").textValue());
                if (missionEntered != null) {
                    missionEntered.countDown();
                    try {
                        if (!missionMayComplete.await(5, TimeUnit.SECONDS)) throw new AssertionError("Mission read fixture timed out");
                    } catch (InterruptedException exception) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                }
                status = missionStatus;
                body = mapper.writeValueAsBytes(missionResult);
            }
            else {
                sends.incrementAndGet(); var request=mapper.readTree(exchange.getRequestBody());
                assertEquals(1,jdbc.queryForObject("SELECT COUNT(*) FROM ground_station_command",Integer.class));
                body=mapper.writeValueAsBytes(mapper.createObjectNode().put("commandId",request.path("commandId").asText()).put("status","SENT").put("detail","waiting"));
                if (reject) status = 400;
            }
            exchange.sendResponseHeaders(status,body.length);exchange.getResponseBody().write(body);exchange.close();
        });server.start();
        service = createService(true, true);
        service.poll();
    }
    @AfterEach void stop(){server.stop(0);serverExecutor.shutdownNow();}

    private GroundStationService createService(boolean controlEnabled, boolean missionReadEnabled) {
        return new GroundStationService(mapper, jdbc, true, controlEnabled, missionReadEnabled,
                "http://127.0.0.1:" + server.getAddress().getPort(), "x".repeat(32));
    }

    @Test void sessionLeaseIsExclusiveAndRequiredForCommand() {
        var r=new GroundStationService.Command(UUID.randomUUID().toString(),"uav-01","UAV_RETURN",null);
        assertThrows(BusinessException.class,()->service.command(r,"one","admin"));
        service.lease("uav-01","one",false);
        assertThrows(BusinessException.class,()->service.lease("uav-01","two",false));
        assertThrows(BusinessException.class,()->service.command(r,"two","admin"));
        assertEquals(0,sends.get());
        service.lease("uav-01","one",true);
        service.lease("uav-01","two",false);
    }
    @Test void auditPrecedesNetworkAndRequestIdPreventsDuplicateDispatch() {
        service.lease("uav-01","one",false);
        var r=new GroundStationService.Command(UUID.randomUUID().toString(),"uav-01","UAV_RETURN",null);
        var result=service.command(r,"one","admin");
        service.command(r,"one","admin");
        assertEquals(1,sends.get());
        assertThrows(BusinessException.class,()->service.command(r,"one","other-user"));
        var ack=mapper.createObjectNode().put("commandId",result.path("commandId").asText()).put("status","ACK_ACCEPTED").put("detail","accepted only");
        state.withArray("commands").add(ack);service.poll();
        assertEquals("ACK_ACCEPTED",jdbc.queryForObject("SELECT status FROM ground_station_command",String.class));
        assertFalse(service.snapshot("one").toString().contains("SUCCEEDED"));
    }
    @Test void adapterFailureClearsLeaseAndTelemetryInsteadOfFakingOnline() {
        service.lease("uav-01","one",false);
        state.remove("devices");service.poll();
        var snapshot=service.snapshot("one");
        assertFalse(snapshot.path("adapterOnline").asBoolean());
        assertEquals(0,snapshot.path("devices").size());
        assertThrows(BusinessException.class,()->service.lease("uav-01","one",false));
    }
    @Test void explicitAdapterRefusalIsRejectedRatherThanUnknownAndNeverRetried() {
        reject=true;service.lease("uav-01","one",false);
        var request=new GroundStationService.Command(UUID.randomUUID().toString(),"uav-01","UAV_RETURN",null);
        service.command(request,"one","admin");service.command(request,"one","admin");
        assertEquals("REJECTED",jdbc.queryForObject("SELECT status FROM ground_station_command",String.class));
        assertEquals(1,sends.get());
    }

    @Test void checksFeatureCapabilityAndDevicePresenceBeforeRequestingMissionData() {
        var request = new GroundStationService.MissionRead("uav-01", "MISSION");
        var disabled = createService(false, false);
        disabled.poll();
        assertFalse(disabled.snapshot("session").path("devices").get(0).path("missionReadEnabled").asBoolean());
        assertThrows(BusinessException.class, () -> disabled.readMission(request));

        assertThrows(BusinessException.class, () -> service.readMission(new GroundStationService.MissionRead("unknown", "MISSION")));
        ((ObjectNode) state.path("devices").get(0)).put("missionReadEnabled", "true");
        service.poll();
        assertFalse(service.snapshot("session").path("devices").get(0).path("missionReadEnabled").asBoolean());
        assertThrows(BusinessException.class, () -> service.readMission(request));
        assertEquals(0, missionReads.get());
    }

    @Test void readIsAvailableWithoutControlOrLeaseAndDoesNotWriteCommandAudit() {
        var readOnly = createService(false, true);
        readOnly.poll();
        missionResult.put("internalField", "remove this field");
        ((ObjectNode) missionResult.path("items").get(0)).put("debug", "remove this field too");
        var result = readOnly.readMission(new GroundStationService.MissionRead("uav-01", "MISSION"));
        assertEquals(1, result.path("items").size());
        var item = result.path("items").get(0);
        assertEquals(100000000, item.path("x").asInt());
        assertTrue(item.path("param3").isNull());
        assertFalse(result.has("internalField"));
        assertFalse(item.has("debug"));
        assertEquals(1, missionReads.get());
        assertEquals(0, sends.get());
        assertEquals(0, jdbc.queryForObject("SELECT COUNT(*) FROM ground_station_command", Integer.class));
    }

    @Test void rejectsMismatchedMissionResponseAndPreservesTimeoutStatus() {
        var request = new GroundStationService.MissionRead("uav-01", "MISSION");
        missionResult.put("type", "FENCE");
        var invalid = assertThrows(BusinessException.class, () -> service.readMission(request));
        assertEquals(ErrorCode.GROUND_MISSION_ADAPTER_ERROR, invalid.getErrorCode());
        missionStatus = 504;
        var timeout = assertThrows(BusinessException.class, () -> service.readMission(request));
        assertEquals(ErrorCode.GROUND_MISSION_TIMEOUT, timeout.getErrorCode());
        assertEquals(2, missionReads.get());
    }

    @Test void pendingReadDoesNotBlockPollingAndRejectsDuplicateDeviceRead() throws Exception {
        var request = new GroundStationService.MissionRead("uav-01", "MISSION");
        missionEntered = new CountDownLatch(1);
        missionMayComplete = new CountDownLatch(1);
        var pending = CompletableFuture.supplyAsync(() -> service.readMission(request));
        try {
            assertTrue(missionEntered.await(2, TimeUnit.SECONDS));
            CompletableFuture.runAsync(service::poll).get(2, TimeUnit.SECONDS);
            var busy = assertThrows(BusinessException.class, () -> service.readMission(request));
            assertEquals(ErrorCode.GROUND_MISSION_BUSY, busy.getErrorCode());
            assertEquals(1, missionReads.get());
        } finally {
            missionMayComplete.countDown();
        }
        assertEquals(1, pending.get(2, TimeUnit.SECONDS).path("items").size());
    }
}
