"""Pair UAV SAN60 sweeps with fresh RTK receiver telemetry at the ground station."""
import argparse
from collections import deque
from http.client import HTTPConnection, HTTPException
import json
import math
import os
from queue import Empty, Full, Queue
from pathlib import Path
import socket
import sys
from threading import Lock, Thread
import time
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parent / ".deps"))
from pymavlink.dialects.v20 import ardupilotmega as mav
from san60_serial_protocol import COMPONENT_ID, PAYLOAD_TYPE, SYSTEM_ID, SweepAssembler


MAX_PAIR_AGE = 1.5
FIX_STATUS = {0: "NO_GPS", 1: "NO_FIX", 2: "2D", 3: "3D", 4: "DGPS", 5: "RTK_FLOAT", 6: "RTK_FIXED"}
GPS_MESSAGES = ("GPS_RAW_INT", "GPS2_RAW")


def gnss_sample(message, received_at):
    kind = message.get_type()
    if kind not in GPS_MESSAGES or (message.get_srcSystem(), message.get_srcComponent()) != (1, 1):
        return None
    fix = message.fix_type
    latitude, longitude, altitude = message.lat / 1e7, message.lon / 1e7, message.alt / 1000
    satellites = message.satellites_visible
    source = "GPS2" if kind == "GPS2_RAW" else "GPS1"
    valid = (
        fix in (5, 6) and 4 <= satellites < 255
        and abs(latitude) <= 90 and abs(longitude) <= 180 and (latitude or longitude)
    )
    result = {
        "valid": bool(valid), "fix_type": fix, "status": FIX_STATUS.get(fix, "NO_FIX"),
        "satellites_used": satellites, "latitude": latitude, "longitude": longitude,
        "altitude_m": altitude, "source": f"无人机 RTK / {source}",
    }
    for field, name in (("h_acc", "horizontal_accuracy_m"), ("v_acc", "vertical_accuracy_m")):
        accuracy = getattr(message, field, 0)
        if 0 < accuracy < 4294967295:
            result[name] = accuracy / 1000
    return kind, received_at, result


class RtkSamples:
    def __init__(self):
        self.lock = Lock()
        self.samples = {kind: deque(maxlen=64) for kind in GPS_MESSAGES}

    def receive(self, listener, sweeps, serial_spectrum):
        parser = mav.MAVLink(None)
        parser.robust_parsing = True
        assembler = SweepAssembler()
        while True:
            payload, _ = listener.recvfrom(8192)
            received_at = time.monotonic()
            for message in parser.parse_buffer(payload) or ():
                if (serial_spectrum and message.get_type() == "TUNNEL" and (message.get_srcSystem(), message.get_srcComponent())
                        == (SYSTEM_ID, COMPONENT_ID) and message.payload_type == PAYLOAD_TYPE):
                    sweep = assembler.add(bytes(message.payload[:message.payload_length]), received_at)
                    if sweep is not None:
                        try:
                            sweeps.put_nowait(sweep)
                        except Full:
                            try:
                                sweeps.get_nowait()
                            except Empty:
                                pass
                            sweeps.put_nowait(sweep)
                    continue
                sample = gnss_sample(message, received_at)
                if sample:
                    kind, timestamp, fields = sample
                    with self.lock:
                        self.samples[kind].append((timestamp, fields))

    def pair(self, captured_at, now):
        usable, latest = [], []
        with self.lock:
            for readings in self.samples.values():
                if not readings or now - readings[-1][0] > MAX_PAIR_AGE:
                    continue
                latest.append(readings[-1])
                if not readings[-1][1]["valid"]:
                    continue
                for timestamp, fields in readings:
                    age = abs(timestamp - captured_at)
                    if fields["valid"] and age <= MAX_PAIR_AGE:
                        usable.append((fields["fix_type"], -age, timestamp, fields))
        if usable:
            _, negative_age, _, fields = max(usable, key=lambda item: item[:3])
            return {**fields, "age_s": -negative_age}
        if latest:
            timestamp, fields = max(latest, key=lambda item: (item[1]["fix_type"], item[0]))
            return {**fields, "valid": False, "age_s": abs(timestamp - captured_at)}
        return {"valid": False, "status": "NO_TELEMETRY", "source": "无人机 RTK / 飞控原始 GNSS"}


def receive_wifi(config, sweeps):
    previous = None
    failure = None
    headers = {"Authorization": "Bearer " + config["token"]}
    while True:
        connection = HTTPConnection(
            config["host"], config["port"], timeout=2, source_address=(config["source"], 0),
        )
        try:
            started = time.monotonic()
            connection.request("GET", "/spectrum", headers=headers)
            response = connection.getresponse()
            if response.status == 200:
                payload = json.loads(response.read(1024 * 1024 + 1))
                finished = time.monotonic()
                if finished - started <= 1 and 0 <= payload["age_s"] <= 2:
                    key = payload["session"], payload["sequence"]
                    if key != previous:
                        try:
                            sweeps.put_nowait((*key, (started + finished) / 2 - payload["age_s"], payload["spectrum"]))
                            previous = key
                        except Full:
                            pass
            elif response.status != 204:
                raise ValueError(f"HTTP {response.status}")
            failure = None
        except (OSError, HTTPException, ValueError, KeyError, TypeError) as error:
            detail = str(error)
            if failure != detail:
                print(f"UAV SAN60 Wi-Fi waiting: {detail}", flush=True)
            failure = detail
        finally:
            connection.close()
        time.sleep(0.35)


def relay(args, samples, sweeps, source):
    token = os.environ["PLATFORM_INTEGRATION_TOKEN"]
    failure = None
    last_session = None
    print(f"Waiting for UAV SAN60 over {source}; RTK stays on the radio serial port", flush=True)
    while True:
        session, seq, captured_at, sweep = sweeps.get()
        now = time.monotonic()
        if now - captured_at > 3:
            continue
        gnss = samples.pair(captured_at, now)
        captured_wall = time.time() - (now - captured_at)
        data = {**sweep, "vehicle_id": "uav-01", "sensor_id": "SAN60",
                "stream_id": "uav_01_san60", "sequence": seq, "source_session": session,
                "captured_at": captured_wall, "gnss": gnss}
        body = {"message_type": "spectrum_frame", "sequence": seq,
                "timestamp": captured_wall, "data": data}
        req = Request(args.backend, data=json.dumps(body, allow_nan=False).encode(),
                      headers={"Content-Type": "application/json", "X-Platform-Token": token})
        try:
            with urlopen(req, timeout=2.5) as response:
                result = json.load(response)
                if not (result.get("data") or {}).get("accepted"):
                    raise ValueError("Backend did not accept the sweep")
            if last_session != session or seq % 20 == 0 or failure:
                print(f"UAV SAN60 {source} accepted sequence={seq} bins={len(data['powers_dbm'])} "
                      f"RTK={gnss['status']} paired={gnss['valid']}", flush=True)
            last_session = session
            failure = None
        except (OSError, ValueError, TypeError, KeyError) as error:
            message = str(error)
            if failure != message:
                print(f"UAV SAN60 backend unavailable: {message}", flush=True)
            failure = message


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--backend", default="http://127.0.0.1:8083/api/integration/san60/spectrum")
    args = parser.parse_args()
    config = json.loads(args.config.read_text())
    samples = RtkSamples()
    sweeps = Queue(maxsize=1)
    wifi = config.get("spectrumWifi")
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as listener:
        listener.bind(("127.0.0.1", config["gnssPort"]))
        Thread(target=samples.receive, args=(listener, sweeps, not wifi), daemon=True).start()
        if wifi:
            Thread(target=receive_wifi, args=(wifi, sweeps), daemon=True).start()
        relay(args, samples, sweeps, "Wi-Fi" if wifi else "radio serial")


if __name__ == "__main__":
    main()
