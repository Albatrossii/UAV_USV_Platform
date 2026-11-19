package com.uavusv.platform.module.groundstation;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpServer;
import com.uavusv.platform.common.exception.BusinessException;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.springframework.core.io.ClassPathResource;
import java.net.InetSocketAddress;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import static org.junit.jupiter.api.Assertions.*;

class GroundStationServiceTests {
    final ObjectMapper mapper=new ObjectMapper();
    JdbcTemplate jdbc;
    HttpServer server;
    GroundStationService service;
    ObjectNode state;
    AtomicInteger sends=new AtomicInteger();
    boolean reject;

    @BeforeEach void setup() throws Exception {
        var ds=new JdbcDataSource();ds.setURL("jdbc:h2:mem:"+UUID.randomUUID()+";MODE=MySQL;DB_CLOSE_DELAY=-1");
        new ResourceDatabasePopulator(new ClassPathResource("db/migration/V22__create_ground_station_audit.sql")).execute(ds);
        jdbc=new JdbcTemplate(ds);
        state=(ObjectNode)mapper.readTree("{\"adapterOnline\":true,\"controlEnabled\":true,\"devices\":[{\"deviceCode\":\"uav-01\",\"online\":true,\"supportedCommands\":[\"UAV_RETURN\"]}],\"commands\":[]}");
        server=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
        server.createContext("/",exchange->{
            assertEquals("x".repeat(32),exchange.getRequestHeaders().getFirst("X-Adapter-Token"));
            byte[] body;
            if(exchange.getRequestURI().getPath().equals("/status"))body=mapper.writeValueAsBytes(state);
            else {
                sends.incrementAndGet(); var request=mapper.readTree(exchange.getRequestBody());
                assertEquals(1,jdbc.queryForObject("SELECT COUNT(*) FROM ground_station_command",Integer.class));
                body=mapper.writeValueAsBytes(mapper.createObjectNode().put("commandId",request.path("commandId").asText()).put("status","SENT").put("detail","waiting"));
            }
            exchange.sendResponseHeaders(reject && exchange.getRequestURI().getPath().equals("/commands")?400:200,body.length);exchange.getResponseBody().write(body);exchange.close();
        });server.start();
        service=new GroundStationService(mapper,jdbc,true,true,"http://127.0.0.1:"+server.getAddress().getPort(),"x".repeat(32));
        service.poll();
    }
    @AfterEach void stop(){server.stop(0);}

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
}
