package com.uavusv.platform.module.voicecontrol;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;

import org.springframework.stereotype.Service;

import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.time.Duration;
import java.time.Instant;

@Service
public class RuntimeContextRegistry {
    public static final String PROTOCOL = "algorithm.command.v1";
    final Map<String, Channel> channels = new ConcurrentHashMap<>();
    final VoiceStore store;
    final VoiceJson json;
    final VoiceTime time;
    final VoiceAccess access;
    final VoiceSettings settings;

    public static final class Channel {
        public final Object lock = new Object();
        final String ref, generation;
        final Consumer<JsonNode> sender;
        final BooleanSupplier alive;
        volatile Long heartbeatNanos, sceneNanos;
        volatile boolean faulted;
        private volatile FrameSnapshot latestFrame;
        private volatile long persistedFrameSequence;
        private boolean frameInputClosed;

        Channel(String ref, String gen, Consumer<JsonNode> sender, BooleanSupplier alive) {
            this.ref = ref;
            this.generation = gen;
            this.sender = sender;
            this.alive = alive;
        }
    }

    private record FrameSnapshot(long sequence, long membershipVersion, ObjectNode fields) {}

    public RuntimeContextRegistry(
            VoiceStore s, VoiceJson j, VoiceTime t, VoiceAccess a, VoiceSettings settings) {
        store = s;
        json = j;
        time = t;
        access = a;
        this.settings = settings;
    }

    public ObjectNode register(long runId, String algorithmCode, String configHash) {
        long user = access.user(true);
        String username = access.authenticatedUsername();
        if (runId <= 0) throw VoiceFailure.bad();
        return store.locked(
                () -> {
                    for (var old : store.query("SELECT data_json FROM voice_runtime_context")) {
                        var ch = channels.get(old.path("_id").asText());
                        if (ch != null
                                && ch.alive.getAsBoolean()
                                && old.path("_owner").asLong() != user)
                            throw VoiceFailure.conflict("RUNTIME_BUSY");
                    }
                    String ref = VoiceJson.uuid();
                    var c = json.object();
                    c.put("_id", ref)
                            .put("_owner", user)
                            .put("_algorithmCode", algorithmCode)
                            .put("_configHash", configHash)
                            .put("_nextSequence", 0);
                    c.put("runtimeRef", ref)
                            .put("runtimeGeneration", VoiceJson.uuid())
                            .put("contextVersion", 1)
                            .put("stateVersion", 0);
                    c.put("runtimeScope", "MISSION_CENTER")
                            .put("runtimeKind", "STANDALONE_ALGORITHM")
                            .put("executionBackend", "PYTHON_SIMULATION");
                    c.put("algorithmRunId", Long.toString(runId))
                            .putNull("missionId")
                            .putNull("missionRunId")
                            .put("state", "PREPARED");
                    c.put("protocolVersion", settings.enabled() ? PROTOCOL : "legacy")
                            .putNull("lastHeartbeatReceivedAt")
                            .put("latestFrameSequence", 0)
                            .put("sceneReady", false);
                    c.putArray("capabilities");
                    c.putArray("_members");
                    store.context(c);
                    c.put("_frameOwnerUsername", username);
                    return c;
                });
    }

    public void attach(
            String ref, String generation, Consumer<JsonNode> sender, BooleanSupplier alive) {
        channels.compute(ref, (key, previous) -> {
            var next = new Channel(ref, generation, sender, alive);
            if (previous != null && generation.equals(previous.generation)) {
                synchronized (previous) {
                    next.latestFrame = previous.latestFrame;
                    next.persistedFrameSequence = previous.persistedFrameSequence;
                    next.frameInputClosed = previous.frameInputClosed;
                    previous.frameInputClosed = true;
                }
            }
            return next;
        });
    }

    public Channel channel(String ref) {
        return channels.get(ref);
    }

    public ObjectNode require(String ref, long user) {
        VoiceJson.uuid(ref);
        var c = current(ref);
        if (c == null || c.path("_owner").asLong() != user)
            throw new VoiceFailure(404, "RESOURCE_NOT_FOUND");
        return c;
    }

    public boolean freshScene(ObjectNode c) {
        var ch = channel(c.path("_id").asText());
        return ch != null
                && ch.sceneNanos != null
                && time.nanos() - ch.sceneNanos <= 10_000_000_000L;
    }

    public boolean systemOverview(ObjectNode c) {
        return c != null && "SYSTEM_OVERVIEW".equals(c.path("runtimeScope").asText());
    }

    public boolean freshSystemOverview(ObjectNode c) {
        if (!systemOverview(c)) return false;
        try {
            Instant heartbeat = Instant.parse(c.path("lastHeartbeatReceivedAt").asText());
            return Duration.between(heartbeat, time.now()).abs().compareTo(Duration.ofSeconds(5)) <= 0;
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    public ObjectNode view(ObjectNode c) {
        mergeFrame(c, channel(c.path("_id").asText()));
        var v = publicView(c);
        v.put("sceneReady", systemOverview(c) ? c.path("sceneReady").asBoolean() : freshScene(c));
        return v;
    }

    public static ObjectNode publicView(ObjectNode n) {
        var copy = n.deepCopy();
        var remove = new ArrayList<String>();
        copy.fieldNames()
                .forEachRemaining(
                        k -> {
                            if (k.startsWith("_")) remove.add(k);
                        });
        copy.remove(remove);
        return copy;
    }

    public void check(ObjectNode c, String action, boolean scene) {
        access.require(c.path("_owner").asLong(), true);
        if (!PROTOCOL.equals(c.path("protocolVersion").asText()))
            throw new VoiceFailure(422, "PROTOCOL_UNSUPPORTED");
        boolean capable = false;
        for (var n : c.path("capabilities")) capable |= n.asText().equals(action);
        if (!capable) throw new VoiceFailure(422, "UNSUPPORTED_CAPABILITY");
        if (systemOverview(c)) {
            if (!freshSystemOverview(c)) throw VoiceFailure.conflict("HEARTBEAT_STALE");
        } else {
            var ch = channel(c.path("_id").asText());
            if (ch == null
                    || ch.faulted
                    || !ch.alive.getAsBoolean()
                    || ch.heartbeatNanos == null
                    || time.nanos() - ch.heartbeatNanos > 5_000_000_000L)
                throw VoiceFailure.conflict("RUNTIME_UNAVAILABLE");
        }
        var allowed =
                switch (action) {
                    case "START" -> Set.of("PREPARED", "PREVIEW");
                    case "PAUSE" -> Set.of("RUNNING");
                    case "ALGORITHM_PRESET" -> Set.of("RUNNING", "PREVIEW", "PREPARED");
                    case "RESUME" -> Set.of("PAUSED");
                    case "STOP" -> Set.of("PREPARED", "PREVIEW", "RUNNING", "PAUSED");
                    default -> Set.<String>of();
                };
        if (!allowed.contains(c.path("state").asText()))
            throw VoiceFailure.conflict("INVALID_STATE");
        if (c.path("_members").isEmpty()) throw VoiceFailure.conflict("CONTEXT_CHANGED");
        boolean localSimulationResume = action.equals("RESUME")
                && "STANDALONE_ALGORITHM".equals(c.path("runtimeKind").asText())
                && "PYTHON_SIMULATION".equals(c.path("executionBackend").asText());
        // Starting a new simulation run needs a fresh rendered scene. A local simulation
        // resume only needs the same live, paused algorithm instance; renderer
        // recovery can catch up from its latest frame after the command. A real
        // system-overview mission does not have a scene-generation prerequisite.
        if (scene && !systemOverview(c)) {
            if ((action.equals("START")
                                    && (!freshScene(c)
                                            || c.path("latestFrameSequence").asLong() < 1))
                            || (action.equals("RESUME")
                                    && !localSimulationResume
                                    && !freshScene(c))) {
                throw VoiceFailure.conflict("SCENE_NOT_READY");
            }
        }
    }

    /** Backwards-compatible test seam for generic mission-context fixtures. */
    public ObjectNode register(long runId, String configHash) {
        return register(runId, "", configHash);
    }

    public void checkDevice(ObjectNode c, String targetCode, String commandType) {
        checkDeviceTarget(c, targetCode, commandType, true);
    }

    /** Validate a frozen sequence target before START without requiring RUNNING yet. */
    public void checkSequenceTarget(ObjectNode c, String targetCode, String commandType) {
        checkDeviceTarget(c, targetCode, commandType, false);
    }

    private void checkDeviceTarget(
            ObjectNode c, String targetCode, String commandType, boolean requireRunning) {
        access.require(c.path("_owner").asLong(), true);
        if (!PROTOCOL.equals(c.path("protocolVersion").asText()))
            throw new VoiceFailure(422, "PROTOCOL_UNSUPPORTED");
        if (!systemOverview(c)
                && !Set.of("ESCORT_GUARD", "GB_SFLA_CS", "ESCORT_GUARD_SINGLE_DEVICE", "GB_SFLA_CS_SINGLE_DEVICE")
                .contains(c.path("_algorithmCode").asText()))
            throw new VoiceFailure(422, "UNSUPPORTED_TARGETING");
        if (requireRunning && !("RUNNING".equals(c.path("state").asText())
                || (systemOverview(c) && "PAUSED".equals(c.path("state").asText()))))
            throw VoiceFailure.conflict("INVALID_STATE");
        boolean capable = false;
        for (var n : c.path("capabilities")) capable |= "DEVICE_COMMAND".equals(n.asText());
        if (!capable) throw new VoiceFailure(422, "UNSUPPORTED_CAPABILITY");
        boolean member = false;
        for (var n : c.path("_members")) member |= targetCode.equals(n.asText());
        if (!member) throw VoiceFailure.conflict("CONTEXT_CHANGED");
        boolean compatible = targetCode.toUpperCase(Locale.ROOT).startsWith("UAV")
                ? commandType.startsWith("UAV_")
                : targetCode.toUpperCase(Locale.ROOT).startsWith("USV") && commandType.startsWith("USV_");
        if (!compatible) throw new VoiceFailure(422, "UNSUPPORTED_TARGETING");
        if (!Set.of("UAV_HOVER", "UAV_RESUME", "UAV_RETURN", "UAV_LAND",
                "USV_HOLD", "USV_RESUME", "USV_RETURN", "USV_STOP").contains(commandType))
            throw new VoiceFailure(422, "UNSUPPORTED_CAPABILITY");
        if (systemOverview(c)) {
            if (!freshSystemOverview(c)) throw VoiceFailure.conflict("HEARTBEAT_STALE");
            return;
        }
        var ch = channel(c.path("_id").asText());
        if (ch == null || ch.faulted || !ch.alive.getAsBoolean())
            throw VoiceFailure.conflict("RUNTIME_UNAVAILABLE");
        if (ch.heartbeatNanos == null || time.nanos() - ch.heartbeatNanos > 5_000_000_000L)
            throw VoiceFailure.conflict("HEARTBEAT_STALE");
        if (c.path("latestFrameSequence").asLong() < 1)
            throw VoiceFailure.conflict("SCENE_NOT_READY");
    }

    public void frame(String ref, String gen, JsonNode frame) {
        Channel ch = channel(ref);
        if (ch == null || !gen.equals(ch.generation)) return;
        long sequence = frame.path("sequence").asLong();
        synchronized (ch) {
            FrameSnapshot previous = ch.latestFrame;
            if (ch.frameInputClosed || sequence <= (previous == null ? 0 : previous.sequence())) return;
            var codes = new TreeSet<String>();
            var metrics = frame.path("metrics");
            var states = json.object();
            for (var agent : frame.path("agents")) {
                String code = agent.path("deviceCode").asText();
                if (code.matches("[A-Za-z0-9_.:-]{1,96}")) codes.add(code);
                var state = states.putObject(code);
                state.put("motionState", agent.path("status").asText("ACTIVE"));
                JsonNode override = metrics.path("deviceControlStates").path(code);
                if (override.isObject()) state.setAll((ObjectNode) override.deepCopy());
            }
            if (codes.size() > 200) {
                ch.faulted = true;
                return;
            }
            var fields = json.object();
            fields.put("latestFrameSequence", sequence);
            JsonNode members = json.mapper.valueToTree(codes);
            fields.set("_members", members);
            fields.set("_deviceStates", states);
            fields.put("_algorithmCommandProfile", metrics.path("algorithmCommandProfile").asText());
            fields.put("_deploymentState", metrics.path("deploymentState").asText());
            fields.set("_presetCommands", metrics.path("presetCommands").deepCopy());
            var targets = fields.putObject("_algorithmTargets");
            for (var target : frame.path("targets")) {
                if (target.path("visible").asBoolean(true))
                    targets.set(target.path("code").asText(), target.deepCopy());
            }
            long membershipVersion = previous == null ? 0 : previous.membershipVersion();
            var previousMembers = previous == null ? json.mapper.createArrayNode() : previous.fields().path("_members");
            if (!members.equals(previousMembers)) membershipVersion++;
            ch.latestFrame = new FrameSnapshot(sequence, membershipVersion, fields);
        }
    }

    ObjectNode current(String ref) {
        var context = store.get("voice_runtime_context", ref);
        mergeFrame(context, channel(ref));
        return context;
    }

    private boolean mergeFrame(ObjectNode context, Channel ch) {
        if (context == null || ch == null || !ch.generation.equals(context.path("runtimeGeneration").asText()))
            return false;
        FrameSnapshot snapshot = ch.latestFrame;
        if (snapshot == null || snapshot.sequence() <= context.path("latestFrameSequence").asLong())
            return false;
        long membershipChanges = snapshot.membershipVersion() - context.path("_frameMembershipVersion").asLong();
        context.setAll(snapshot.fields().deepCopy());
        context.put("_frameMembershipVersion", snapshot.membershipVersion());
        if (membershipChanges > 0) {
            long version = context.path("contextVersion").asLong() + membershipChanges;
            // Match the number type Jackson uses when loading the same context from storage.
            if (version <= Integer.MAX_VALUE) context.put("contextVersion", (int) version);
            else context.put("contextVersion", version);
        }
        return true;
    }

    void persistFrames() {
        for (Channel ch : channels.values()) {
            FrameSnapshot latest = ch.latestFrame;
            if (latest == null || latest.sequence() <= ch.persistedFrameSequence) continue;
            ch.persistedFrameSequence = store.locked(() -> {
                var context = store.get("voice_runtime_context", ch.ref);
                if (channel(ch.ref) != ch || context == null
                        || !ch.generation.equals(context.path("runtimeGeneration").asText()))
                    return latest.sequence();
                if (mergeFrame(context, ch)) store.save("voice_runtime_context", context);
                return context.path("latestFrameSequence").asLong();
            });
        }
    }

    private Channel closeFrameInput(String ref, String generation) {
        Channel ch = channel(ref);
        if (ch == null || !generation.equals(ch.generation)) return null;
        synchronized (ch) {
            ch.frameInputClosed = true;
        }
        return ch;
    }

    void state(ObjectNode c, String state, long version) {
        if (version < c.path("stateVersion").asLong()) return;
        if (!state.equals(c.path("state").asText()) || version != c.path("stateVersion").asLong()) {
            c.put("state", state).put("stateVersion", version);
            bump(c);
        }
    }

    static void bump(ObjectNode c) {
        c.put("contextVersion", c.path("contextVersion").asLong() + 1);
    }

    public void ended(String ref, String gen) {
        var ch = closeFrameInput(ref, gen);
        store.locked(
                () -> {
                    var c = store.get("voice_runtime_context", ref);
                    if (c == null || !gen.equals(c.path("runtimeGeneration").asText())) return null;
                    if (ch != null) {
                        ch.faulted = true;
                        ch.sceneNanos = null;
                    }
                    if (!Set.of("STOPPED", "CANCELLED", "COMPLETED", "FAILED")
                            .contains(c.path("state").asText())) c.put("state", "LOST");
                    mergeFrame(c, ch);
                    bump(c);
                    store.save("voice_runtime_context", c);
                    for (var p :
                            store.query(
                                    "SELECT data_json FROM voice_proposal WHERE runtime_ref=?",
                                    ref))
                        if ("AWAITING_CONFIRMATION".equals(p.path("status").asText())) {
                            p.put("status", "INVALIDATED");
                            store.save("voice_proposal", p);
                        }
                    for (var e :
                            store.query(
                                    "SELECT data_json FROM voice_execution WHERE runtime_ref=?",
                                    ref)) {
                        if ("QUEUED".equals(e.path("state").asText())) {
                            e.put("state", "INVALIDATED")
                                    .put("outcome", "REJECTED")
                                    .put("errorCode", "RUNTIME_UNAVAILABLE")
                                    .put("updatedAt", time.stamp());
                            store.save("voice_execution", e);
                            store.jdbc.update(
                                    "UPDATE voice_outbox SET status='CANCELLED' WHERE"
                                        + " execution_id=? AND status='READY'",
                                    e.path("_id").asText());
                        } else if (Set.of("DISPATCHED", "ACCEPTED", "EXECUTING")
                                .contains(e.path("state").asText())) {
                            e.put("state", "TIMED_OUT")
                                    .put("outcome", "UNKNOWN")
                                    .put("errorCode", "RUNTIME_UNAVAILABLE")
                                    .put("timedOutAt", time.stamp())
                                    .put("updatedAt", time.stamp());
                            store.save("voice_execution", e);
                        }
                    }
                    return null;
                });
        if (ch != null) ch.latestFrame = null;
    }
}
