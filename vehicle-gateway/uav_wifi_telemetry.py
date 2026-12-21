"""Receive the authenticated aircraft stream and forward only to local consumers."""
import argparse
from http.client import HTTPConnection, HTTPException
import json
from pathlib import Path
import socket
import struct
import time

parser = argparse.ArgumentParser()
parser.add_argument("app", type=Path)
parser.add_argument("--probe", action="store_true")
args = parser.parse_args()
gateway = json.loads((args.app / "vehicle-gateway/config.local.json").read_text(encoding="utf-8-sig"))
device, = (device for device in gateway["devices"] if device["deviceCode"] == "uav-01" and device["peerHost"] == "127.0.0.1")
config = json.loads((args.app / ".local-tools/uav-san60.json").read_text(encoding="utf-8-sig"))
wifi = config["spectrumWifi"]
headers = {"Authorization": "Bearer " + wifi["token"]}


def receive():
    connection = HTTPConnection(wifi["host"], 18787, timeout=3, source_address=(wifi["source"], 0))
    try:
        connection.request("GET", "/telemetry", headers=headers)
        response = connection.getresponse()
        if response.status != 200:
            raise ConnectionError(f"HTTP {response.status}")
        while size := response.read(2):
            length, = struct.unpack("!H", size)
            if not 8 <= length <= 300:
                raise ValueError("Invalid telemetry frame length")
            frame = response.read(length)
            if len(frame) != length:
                raise ConnectionError("Telemetry frame interrupted")
            yield frame
    finally:
        connection.close()


if args.probe:
    with_frame = receive()
    try:
        frame = next(with_frame)
        print(f"Received authenticated MAVLink frame ({len(frame)} bytes)", flush=True)
    finally:
        with_frame.close()
else:
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as output:
        output.bind(("127.0.0.1", device["peerPort"]))
        while True:
            first = True
            try:
                for frame in receive():
                    output.sendto(frame, ("127.0.0.1", gateway["udpPort"]))
                    output.sendto(frame, ("127.0.0.1", config["gnssPort"]))
                    if first:
                        print("UAV MAVLink received via Wi-Fi and forwarded locally", flush=True)
                        first = False
            except (OSError, ValueError, HTTPException, struct.error) as error:
                print(f"Wi-Fi telemetry reconnecting: {error}", flush=True)
            time.sleep(1)
