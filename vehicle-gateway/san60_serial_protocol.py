"""Compact SAN60 sweep fragments carried in MAVLink 2 TUNNEL payloads."""

import math
import struct
import zlib

PAYLOAD_TYPE = 32768
PAYLOAD_SIZE = 128
SYSTEM_ID = 1
COMPONENT_ID = 191
MAX_BINS = 2048
MAX_CHUNKS = 40
ASSEMBLY_TIMEOUT = 3
FRAGMENT = struct.Struct("<4sIIHH")
SWEEP = struct.Struct("<dddfH")
MAGIC = b"S60A"
CHUNK_SIZE = PAYLOAD_SIZE - FRAGMENT.size


def encode_sweep(data, session, sequence):
    powers = data["powers_dbm"]
    count = len(powers)
    start, stop = float(data["start_hz"]), float(data["stop_hz"])
    rbw = float(data.get("rbw_hz") or 0)
    temperature = data.get("temperature_c")
    temperature = float(temperature) if temperature is not None else float("nan")
    if not 2 <= count <= MAX_BINS or not 0 < start < stop < 100e9 or not math.isfinite(rbw):
        raise ValueError("Invalid SAN60 sweep")
    if not all(math.isfinite(p) and abs(p) <= 500 for p in powers):
        raise ValueError("Invalid SAN60 power value")
    values = struct.pack(f"<{count}h", *(round(p * 4) for p in powers))
    wire = zlib.compress(SWEEP.pack(start, stop, rbw, temperature, count) + values, level=3)
    chunks = (len(wire) + CHUNK_SIZE - 1) // CHUNK_SIZE
    if chunks > MAX_CHUNKS:
        raise ValueError("SAN60 sweep exceeds radio frame limit")
    return [
        FRAGMENT.pack(MAGIC, session, sequence, index, chunks) + wire[index * CHUNK_SIZE:(index + 1) * CHUNK_SIZE]
        for index in range(chunks)
    ]


def decode_sweep(wire):
    decoder = zlib.decompressobj()
    body = decoder.decompress(wire, SWEEP.size + MAX_BINS * 2 + 1)
    if not decoder.eof or decoder.unused_data or len(body) < SWEEP.size:
        raise ValueError("Incomplete or oversized SAN60 sweep")
    start, stop, rbw, temperature, count = SWEEP.unpack_from(body)
    if not 2 <= count <= MAX_BINS or len(body) != SWEEP.size + 2 * count:
        raise ValueError("Invalid SAN60 sweep size")
    if not 0 < start < stop < 100e9 or not math.isfinite(rbw):
        raise ValueError("Invalid SAN60 frequency range")
    powers = [value / 4 for value in struct.unpack_from(f"<{count}h", body, SWEEP.size)]
    if any(abs(power) > 500 for power in powers):
        raise ValueError("Invalid received power")
    step = (stop - start) / (count - 1)
    peak = max(range(count), key=powers.__getitem__)
    data = {"start_hz": start, "stop_hz": stop, "bin_hz": step, "rbw_hz": rbw,
            "powers_dbm": powers, "peak_hz": start + peak * step, "peak_dbm": powers[peak]}
    if math.isfinite(temperature):
        data["temperature_c"] = temperature
    return data


class SweepAssembler:
    def __init__(self):
        self.current = None
        self.completed = None

    def add(self, payload, received_at):
        if not FRAGMENT.size < len(payload) <= PAYLOAD_SIZE:
            return None
        magic, session, seq, index, count = FRAGMENT.unpack_from(payload)
        identity = session, seq
        if magic != MAGIC or not 1 <= count <= MAX_CHUNKS or index >= count or identity == self.completed:
            return None
        if self.current is None or self.current[0] != identity or received_at - self.current[1] > ASSEMBLY_TIMEOUT:
            self.current = identity, received_at, count, {}
        _, first_received, expected, parts = self.current
        if count != expected:
            return None
        parts[index] = payload[FRAGMENT.size:]
        if len(parts) != count:
            return None
        self.current = None
        try:
            data = decode_sweep(b"".join(parts[i] for i in range(count)))
        except (ValueError, struct.error, zlib.error):
            return None
        self.completed = identity
        return f"uav-radio-{session:08x}", seq, first_received, data
