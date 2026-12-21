package com.uavusv.platform.module.sensor.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

@Service
public class San60InterpolationService {
    private final ObjectMapper mapper;
    private final Path worker;
    private final AtomicBoolean busy = new AtomicBoolean();

    public San60InterpolationService(ObjectMapper mapper,
            @Value("${app.san60.interpolation-worker:${SAN60_INTERPOLATION_WORKER:}}") String worker) {
        this.mapper = mapper;
        this.worker = worker.isBlank() ? null : Path.of(worker).toAbsolutePath();
    }

    public JsonNode interpolate(JsonNode input) {
        JsonNode rowsNode = input.path("rows"), colsNode = input.path("cols"), frequencyNode = input.path("frequency");
        int rows = rowsNode.asInt(), cols = colsNode.asInt();
        double frequency = frequencyNode.asDouble(Double.NaN);
        JsonNode values = input.path("values");
        if (!rowsNode.isIntegralNumber() || !colsNode.isIntegralNumber() || rows < 2 || cols < 2 || rows > 128 || cols > 128
                || !frequencyNode.isNumber() || !Double.isFinite(frequency) || frequency < 800 || frequency > 6000
                || !values.isArray() || values.size() != rows * cols) throw failure(400, "补全网格参数无效");
        StringBuilder request = new StringBuilder().append(rows).append(' ').append(cols).append(" 10 ").append(frequency).append('\n');
        int known = 0;
        for (JsonNode value : values) {
            double number = value.asDouble(Double.NaN);
            if (!value.isNumber() || !Double.isFinite(number) || number < 0 || number > 1000) throw failure(400, "补全功率参数无效");
            if (number > 0) known++;
            request.append(number).append(' ');
        }
        if (known < 3) throw failure(400, "至少需要三个有效采样网格");
        if (worker != null && !Files.isRegularFile(worker)) throw failure(503, "本机补全程序不存在");
        if (!busy.compareAndSet(false, true)) throw failure(429, "补全算法正在计算，请稍后重试");
        Process process = null;
        try {
            if (worker == null) return interpolateIdw(values, cols, known);
            process = new ProcessBuilder(worker.toString()).directory(worker.getParent().toFile())
                    .redirectError(ProcessBuilder.Redirect.DISCARD).start();
            Process running = process;
            // Drain stdout while the worker runs; a 128x128 result exceeds the pipe buffer.
            var output = CompletableFuture.supplyAsync(() -> {
                try { return running.getInputStream().readNBytes(1_000_001); }
                catch (java.io.IOException exception) { throw new java.io.UncheckedIOException(exception); }
            });
            try (var stdin = process.getOutputStream()) { stdin.write(request.append('\n').toString().getBytes(StandardCharsets.UTF_8)); }
            if (!process.waitFor(15, TimeUnit.SECONDS)) throw failure(504, "补全算法计算超时");
            byte[] bytes = output.get(2, TimeUnit.SECONDS);
            if (process.exitValue() != 0 || bytes.length > 1_000_000) throw failure(502, "补全程序运行失败");
            JsonNode result = mapper.readTree(bytes);
            if (!"ei2d.dll".equals(result.path("engine").asText()) || !result.path("values").isArray()
                    || result.path("values").size() != rows * cols) throw failure(502, "补全结果无效");
            return result;
        } catch (San60Service.San60Exception exception) { throw exception;
        } catch (InterruptedException exception) { Thread.currentThread().interrupt(); throw failure(503, "补全计算已中断");
        } catch (Exception exception) { throw failure(503, "本机补全服务暂不可用");
        } finally {
            if (process != null && process.isAlive()) process.destroyForcibly();
            busy.set(false);
        }
    }
    // Work in linear power. Zero identifies a missing cell in the collector protocol.
    private JsonNode interpolateIdw(JsonNode values, int cols, int known) {
        int[] samples = new int[known];
        double[] powers = new double[values.size()];
        for (int i = 0, n = 0; i < powers.length; i++) {
            powers[i] = values.get(i).doubleValue();
            if (powers[i] > 0) samples[n++] = i;
        }
        var result = mapper.createObjectNode().put("engine", "IDW");
        var output = result.putArray("values");
        for (int i = 0; i < powers.length; i++) {
            if (powers[i] > 0) {
                output.add(powers[i]);
                continue;
            }
            double weightedSum = 0, totalWeight = 0;
            for (int sample : samples) {
                int dx = sample % cols - i % cols, dy = sample / cols - i / cols;
                double weight = 1.0 / (dx * dx + dy * dy);
                weightedSum += powers[sample] * weight;
                totalWeight += weight;
            }
            output.add(weightedSum / totalWeight);
        }
        return result;
    }

    private static San60Service.San60Exception failure(int status, String message) { return new San60Service.San60Exception(status, message); }
}
