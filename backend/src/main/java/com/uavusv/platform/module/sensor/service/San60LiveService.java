package com.uavusv.platform.module.sensor.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.time.Clock;
import java.util.ArrayDeque;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

/** Real semantic-link measurements only. Never synthesizes GNSS or source estimates. */
@Service
public class San60LiveService {
    static final double LIVE_MAX_AGE_SECONDS = 3;
    private final ObjectMapper mapper = new ObjectMapper();
    private final Clock clock;
    private final String liveStream;
    private final ArrayDeque<ObjectNode> track = new ArrayDeque<>();
    private final LinkedHashMap<String, Cell> cells = new LinkedHashMap<>();
    private final ArrayDeque<SpectralSample> history = new ArrayDeque<>();
    private boolean autoPeak = false;
    private double trackingBandwidth = 4;
    private JsonNode gnss;
    private ObjectNode latest;
    private double[] origin, lastPosition;
    private double low = 2460, high = 2464, voxel = .1;
    private long frames, unpaired, invalid, jumps, lastArrival, firstArrival, previousSeq = -1;
    private String session = "", previousIdentity = "";
    private boolean accepting = true;

    @Autowired
    public San60LiveService(@Value("${app.san60.live-stream:${SAN60_LIVE_STREAM:}}") String liveStream) {
        this(Clock.systemUTC(), liveStream);
    }

    San60LiveService(Clock clock) { this(clock, ""); }

    San60LiveService(Clock clock, String liveStream) {
        this.clock = clock;
        this.liveStream = liveStream.strip();
    }

    public synchronized void observe(JsonNode envelope, JsonNode data) {
        if (!accepting) return;
        String identity = data.path("vehicle_id").asText() + "/" + data.path("stream_id").asText();
        if (!liveStream.isEmpty() && !liveStream.equals(identity)) return;
        JsonNode powers = data.path("powers_dbm");
        double start = data.path("start_hz").asDouble(Double.NaN);
        double stop = data.path("stop_hz").asDouble(Double.NaN);
        if (!powers.isArray() || powers.size() < 2 || powers.size() > 65536
                || !Double.isFinite(start) || !Double.isFinite(stop) || start >= stop) { invalid++; return; }
        for (JsonNode power : powers) {
            if (!power.isNumber() || !Double.isFinite(power.asDouble()) || Math.abs(power.asDouble()) > 500) { invalid++; return; }
        }
        String sourceSession = data.path("source_session").asText("");
        long seq = envelope.path("sequence").asLong(-1);
        if (sourceSession.equals(session) && identity.equals(previousIdentity) && seq >= 0 && seq <= previousSeq) return;
        if (!sourceSession.equals(session) || !identity.equals(previousIdentity)) {
            // A new gateway session keeps historical measurements but breaks jump continuity.
            lastPosition = null;
        }
        session = sourceSession; previousIdentity = identity; previousSeq = seq;
        long now = clock.millis();
        if (firstArrival == 0) firstArrival = now;
        lastArrival = now; frames++;
        ArrayNode frequencies = mapper.createArrayNode();
        double bandPower = 0, peak = -Double.MAX_VALUE, peakHz = start;
        int count = 0;
        for (int i = 0; i < powers.size(); i++) {
            double hz = start + (stop - start) * i / (powers.size() - 1);
            double power = powers.get(i).asDouble();
            frequencies.add(hz / 1e6);
            if (power > peak) { peak = power; peakHz = hz; }
            if (hz >= low * 1e6 && hz <= high * 1e6) { bandPower += Math.pow(10, power / 10); count++; }
        }
        if (autoPeak) {
            low = peakHz / 1e6 - trackingBandwidth / 2;
            high = peakHz / 1e6 + trackingBandwidth / 2;
            bandPower = 0; count = 0;
            for (int i = 0; i < powers.size(); i++) {
                double hz = frequencies.get(i).asDouble() * 1e6;
                if (hz >= low * 1e6 && hz <= high * 1e6) { bandPower += Math.pow(10, powers.get(i).asDouble() / 10); count++; }
            }
            rebuildSpatial();
        }
        latest = mapper.createObjectNode();
        latest.put("time", envelope.path("timestamp").asDouble(now / 1000.0)).put("sequence", seq).put("source", "local-usb-live")
                .put("vehicle_id", data.path("vehicle_id").asText()).put("stream_id", data.path("stream_id").asText())
                .put("bins", powers.size()).put("peak_dbm", peak).put("peak_mhz", peakHz / 1e6);
        latest.set("frequencies", frequencies); latest.set("powers", powers.deepCopy());
        if (count > 0) latest.put("band_dbm", 10 * Math.log10(bandPower / count));
        else latest.putNull("band_dbm");
        if (data.path("temperature_c").isNumber()) latest.set("temperature_c", data.get("temperature_c"));
        gnss = data.path("gnss").isObject() ? data.path("gnss").deepCopy() : mapper.createObjectNode().put("valid", false).put("status", "NO_TELEMETRY");
        double lat = number(gnss, "latitude"), lon = number(gnss, "longitude"), alt = number(gnss, "altitude_m");
        double age = number(gnss, "age_s");
        int fix = gnss.path("fix_type").asInt(), sats = gnss.path("satellites_used").asInt();
        boolean uavRtk = "uav-01/uav_01_san60".equals(identity);
        boolean positionValid = gnss.path("valid").asBoolean() && fix >= 3 && fix <= 8 && sats >= 4 && sats < 255
                && (!uavRtk || fix == 5 || fix == 6)
                && Double.isFinite(lat) && Math.abs(lat) <= 90 && Double.isFinite(lon) && Math.abs(lon) <= 180
                && Double.isFinite(alt) && (lat != 0 || lon != 0) && age >= 0 && age <= 1.5;
        boolean rtkFixed = fix == 6;
        boolean highPrecision = positionValid && rtkFixed;
        ((ObjectNode) gnss).put("position_valid", positionValid).put("rtk_fixed", rtkFixed)
                .put("high_precision", highPrecision).put("valid", positionValid);
        // All valid positions come from the RTK receiver; fix type indicates the current precision tier.
        if (!positionValid || count == 0) { unpaired++; return; }
        if (origin == null) origin = new double[] {lat, lon, alt};
        double[] p = enu(lat, lon, alt, origin);
        // Reject spatial discontinuities instead of drawing erroneous long connecting lines.
        if (lastPosition != null && distance(p, lastPosition) > 50) { jumps++; return; }
        lastPosition = p;
        double dbm = latest.path("band_dbm").asDouble();
        ObjectNode point = mapper.createObjectNode();
        point.set("p", mapper.valueToTree(p));
        point.put("dbm", dbm).put("time", now / 1000.0).put("latitude", lat).put("longitude", lon).put("altitude_m", alt);
        float[] spectrum = new float[powers.size()];
        for (int i = 0; i < spectrum.length; i++) spectrum[i] = (float)powers.get(i).asDouble();
        history.add(new SpectralSample(point, start, stop, spectrum));
        if (history.size() > 600) history.removeFirst();
        rebuildSpatial();
    }

    private void rebuildSpatial() {
        track.clear(); cells.clear();
        for (SpectralSample sample : history) {
            double step = (sample.stop - sample.start) / (sample.powers.length - 1);
            int first = Math.max(0, (int)Math.ceil((low * 1e6 - sample.start) / step - 1e-8));
            int last = Math.min(sample.powers.length - 1, (int)Math.floor((high * 1e6 - sample.start) / step + 1e-8));
            if (first > last) continue;
            double sum = 0;
            for (int i = first; i <= last; i++) sum += Math.pow(10, sample.powers[i] / 10.0);
            ObjectNode point = sample.point.deepCopy();
            double dbm = 10 * Math.log10(sum / (last - first + 1));
            point.put("dbm", dbm).put("frequency_mhz", (low + high) / 2);
            track.add(point);
            double[] p = {point.path("p").get(0).asDouble(), point.path("p").get(1).asDouble(), point.path("p").get(2).asDouble()};
        String key = (long) Math.floor(p[0] / voxel) + ":" + (long) Math.floor(p[1] / voxel) + ":" + (long) Math.floor(p[2] / voxel);
        Cell cell = cells.get(key);
        if (cell == null) {
            cell = new Cell(p.clone()); cells.put(key, cell);
            if (cells.size() > 1800) cells.remove(cells.keySet().iterator().next());
        }
        cell.add(dbm);
        }
    }

    private record SpectralSample(ObjectNode point, double start, double stop, float[] powers) {}

    private static double number(JsonNode node, String key) { return node.path(key).asDouble(Double.NaN); }
    private static double distance(double[] a, double[] b) {
        return Math.sqrt(Math.pow(a[0]-b[0],2)+Math.pow(a[1]-b[1],2)+Math.pow(a[2]-b[2],2));
    }
    static double[] enu(double lat, double lon, double alt, double[] origin) {
        double[] xyz = ecef(lat, lon, alt), ref = ecef(origin[0], origin[1], origin[2]);
        double dx=xyz[0]-ref[0], dy=xyz[1]-ref[1], dz=xyz[2]-ref[2];
        double phi=Math.toRadians(origin[0]), lambda=Math.toRadians(origin[1]);
        return new double[] {-Math.sin(lambda)*dx+Math.cos(lambda)*dy,
                -Math.sin(phi)*Math.cos(lambda)*dx-Math.sin(phi)*Math.sin(lambda)*dy+Math.cos(phi)*dz,
                Math.cos(phi)*Math.cos(lambda)*dx+Math.cos(phi)*Math.sin(lambda)*dy+Math.sin(phi)*dz};
    }
    private static double[] ecef(double lat, double lon, double alt) {
        double phi=Math.toRadians(lat), lambda=Math.toRadians(lon), sin=Math.sin(phi);
        double n=6378137.0/Math.sqrt(1-0.00669437999014*sin*sin);
        return new double[] {(n+alt)*Math.cos(phi)*Math.cos(lambda), (n+alt)*Math.cos(phi)*Math.sin(lambda),
                (n*(1-0.00669437999014)+alt)*sin};
    }

    public synchronized ObjectNode state() {
        double age = lastArrival == 0 ? Double.POSITIVE_INFINITY : Math.max(0, (clock.millis()-lastArrival)/1000.0);
        ObjectNode result = mapper.createObjectNode();
        boolean streaming = accepting && latest != null && age <= LIVE_MAX_AGE_SECONDS;
        boolean valid = streaming && gnss != null && gnss.path("valid").asBoolean();
        boolean uav = "uav-01/uav_01_san60".equals(liveStream);
        String frequencySource = uav ? "无人机 SAN60" : "本机 SAN60 USB";
        String message = !accepting ? "接收已暂停，历史测量保留"
                : !streaming ? "等待" + frequencySource + "实时频谱，历史测量保留"
                : !valid ? frequencySource + "频谱在线，等待有效 RTK 定位"
                : frequencySource + "频谱与 RTK 定位已配对";
        result.put("mode", accepting ? "live" : "idle").put("message", message).put("streaming", streaming).put("frames", frames)
                .put("rate_hz", frames > 1 ? (frames-1)*1000.0/Math.max(1,clock.millis()-firstArrival) : 0)
                .put("unpaired",unpaired).put("invalid_frames",invalid).put("rejected_jumps",jumps)
                .put("coordinate_unit","m").put("display_unit","cm");
        if (Double.isFinite(age)) result.put("arrival_age_s",age); else result.putNull("arrival_age_s");
        result.set("band", mapper.valueToTree(new double[]{low,high}));
        result.put("frequency_mode", autoPeak ? "auto_peak" : "manual");
        result.put("tracking_bandwidth_mhz", trackingBandwidth);
        result.set("origin", mapper.valueToTree(origin)); result.set("latest", latest == null ? mapper.nullNode() : latest.deepCopy());
        if (gnss != null) {
            ObjectNode current=gnss.deepCopy(); current.put("valid", valid);
            if (!streaming) current.put("status", "STALE");
            result.set("gnss",current);
        } else result.putNull("gnss");
        ObjectNode spatial=mapper.createObjectNode();
        spatial.set("track",mapper.valueToTree(track));
        ArrayNode measured=spatial.putArray("cells");
        double[] min={Double.POSITIVE_INFINITY,Double.POSITIVE_INFINITY,Double.POSITIVE_INFINITY};
        double[] max={-Double.MAX_VALUE,-Double.MAX_VALUE,-Double.MAX_VALUE};
        Cell hottest=null;
        for (Cell cell: cells.values()) {
            measured.addArray().add(cell.p[0]).add(cell.p[1]).add(cell.p[2]).add(cell.dbm());
            if (hottest==null || cell.dbm()>hottest.dbm()) hottest=cell;
            for(int i=0;i<3;i++){min[i]=Math.min(min[i],cell.p[i]);max[i]=Math.max(max[i],cell.p[i]);}
        }
        spatial.putArray("field"); spatial.put("voxel_size",voxel);
        spatial.set("span",mapper.valueToTree(cells.isEmpty()?new double[]{0,0,0}:new double[]{max[0]-min[0],max[1]-min[1],max[2]-min[2]}));
        if(hottest!=null){ObjectNode hot=spatial.putObject("hotspot");hot.set("p",mapper.valueToTree(hottest.p));hot.put("dbm",hottest.dbm());}
        spatial.putNull("source"); spatial.put("reason","仅绘制实测位置与功率，未运行辐射源反演");
        result.set("spatial",spatial);result.putArray("logs");
        result.putObject("capabilities").put("live",true).put("usb",true).put("usb_reason", uav ? "无人机 USB SAN60 频谱与飞控 RTK 遥测" : "本机 C++ 采集桥直接读取 SAN60 USB 与 RTK COM5").put("default_bag","");
        return result;
    }

    public synchronized ObjectNode control(JsonNode command) {
        String action=command.path("action").asText();
        switch(action){
            case "live" -> resume();
            case "stop" -> accepting=false;
            case "clear" -> clear();
            case "auto_peak" -> {
                double bandwidth = command.path("bandwidth_mhz").asDouble(4);
                if (!Double.isFinite(bandwidth) || bandwidth < 2 || bandwidth > 100)
                    throw new San60Service.San60Exception(400,"自动跟随带宽须为 2–100 MHz");
                trackingBandwidth = bandwidth; autoPeak = true; resume();
                if (latest != null) {
                    low = latest.path("peak_mhz").asDouble() - bandwidth / 2;
                    high = low + bandwidth; rebuildSpatial();
                }
            }
            case "settings" -> {
                JsonNode band=command.path("band"); double l=band.path(0).asDouble(Double.NaN),h=band.path(1).asDouble(Double.NaN);
                double v=command.path("voxel").asDouble(Double.NaN);
                if(!band.isArray()||band.size()!=2||!Double.isFinite(l)||!Double.isFinite(h)||l<=0||l>=h||!Double.isFinite(v)||v<.01||v>20)
                    throw new San60Service.San60Exception(400,"频段或体素边长无效");
                if(l!=low||h!=high||v!=voxel) clear();
                low=l;high=h;voxel=v;autoPeak=false;
            }
            default -> throw new San60Service.San60Exception(400,"当前为真实语义链路模式，仅支持接收、暂停、清空和设置");
        }
        return mapper.createObjectNode().put("ok",true);
    }
    private void resume() {
        if (!accepting) lastArrival = 0;
        accepting = true;
    }

    private void clear(){track.clear();cells.clear();history.clear();origin=null;lastPosition=null;latest=null;gnss=null;frames=unpaired=invalid=jumps=lastArrival=firstArrival=0;previousSeq=-1;}
    private static class Cell {
        final double[] p; double sum; long count;
        Cell(double[] p){this.p=p;}
        void add(double dbm){sum+=Math.pow(10,dbm/10);count++;}
        double dbm(){return 10*Math.log10(sum/count);}
    }
}
