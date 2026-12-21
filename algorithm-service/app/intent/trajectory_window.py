"""32 paired samples for the virtual scene. Only the inference process loads weights."""
from http.client import HTTPConnection, HTTPSConnection, HTTPException
import json
import math
import os
import random
from urllib.parse import urlsplit

from app.vendor.double_99.stage_mapping import CLASS_IDS, get_stage_sequence


WINDOW = 32
PRESET_IDS = tuple(f"PRESET_{n:02d}" for n in range(1, 12))
EXPECTED_CLASS = dict(zip(PRESET_IDS, CLASS_IDS, strict=True))
FORMATIONS = {
    "CLASS_01": "guard", "CLASS_02": "escort", "CLASS_03": "guard",
    "CLASS_04": "guard", "CLASS_05": "guard", "CLASS_06": "escort",
    "CLASS_07": "guard", "CLASS_08": "converge", "CLASS_09": "converge",
    "CLASS_10": "escort", "CLASS_11": "guard",
}


class TrajectoryService:
    """Fixed server-side origin. A simulation config cannot select another server or model."""

    def __init__(self):
        self.url = urlsplit(os.getenv("TRAJECTORY_SERVICE_URL", "http://127.0.0.1:8096"))
        if self.url.scheme not in ("http", "https") or not self.url.hostname or self.url.path not in ("", "/"):
            raise ValueError("INVALID_TRAJECTORY_SERVICE")
        self.synthetic = False
        self.labels = self._request("labels")

    def _request(self, endpoint, payload=None):
        client = HTTPSConnection if self.url.scheme == "https" else HTTPConnection
        conn = client(self.url.hostname, self.url.port, timeout=5)
        try:
            body = None if payload is None else json.dumps(payload, allow_nan=False).encode()
            conn.request("GET" if body is None else "POST", "/api/trajectory/" + endpoint,
                         body, {"Content-Type": "application/json"})
            response = conn.getresponse()
            if endpoint == "labels":
                self.synthetic = response.getheader("X-Trajectory-Weights") == "synthetic"
            data = json.loads(response.read(2_000_000))
            if not isinstance(data, dict):
                raise ValueError("TRAJECTORY_BAD_RESPONSE")
            if response.status != 200:
                code = data.get("detail")
                raise ValueError(code if isinstance(code, str) and code.isupper() and len(code) < 64
                                 else "TRAJECTORY_BAD_RESPONSE")
            return data
        except (OSError, HTTPException, json.JSONDecodeError) as exc:
            raise ValueError("TRAJECTORY_UNAVAILABLE") from exc
        finally:
            conn.close()

    def preset(self, scenario, excluded, seed):
        if scenario == "random":
            if not isinstance(excluded, list) or not all(isinstance(x, str) for x in excluded):
                raise ValueError("INVALID_PRESET_HISTORY")
            choices = [key for key in PRESET_IDS if key not in excluded]
            scenario = random.Random(seed).choice(choices or [key for key in PRESET_IDS if key != excluded[-1]])
        if scenario not in PRESET_IDS:
            raise ValueError("INVALID_PRESET")
        data = self._request("presets")
        self.synthetic = data.get("data_source") == "synthetic"
        for item in data.get("presets", []):
            if item["preset_id"] == scenario and len(item["rows"]) == 2 * WINDOW:
                return scenario, item["rows"]
        raise ValueError("INVALID_PRESETS")

    def classify(self, observations):
        if len(observations) != 2 * WINDOW:
            raise ValueError("INVALID_WINDOW")
        result = self._request("classify", {"rows": observations})
        key, stages, score = result.get("class_id"), result.get("stages"), result.get("confidence")
        if (key not in FORMATIONS or stages != list(get_stage_sequence(key))
                or type(score) not in (int, float) or not 0 <= score <= 1):
            raise ValueError("INVALID_PREDICTION")
        return {"class_id": key, "confidence": score, "stages": stages}

    def label(self, key, section="ui_zh"):
        return self.labels.get(section, {}).get(key, "").strip() or key


def paired_rows(index, timestamp, positions, reference):
    return [
        dict(frame_index=index, timestamp=timestamp, agent_id=slot, pos_x=float(position[0]),
             pos_y=float(position[1]), ref_pos_x=float(reference[0]), ref_pos_y=float(reference[1]),
             has_ref_node=1)
        for slot, position in enumerate(positions)
    ]


def import_window(trajectory):
    if not isinstance(trajectory, dict):
        raise ValueError("INVALID_WINDOW")
    name, frames = trajectory.get("fileName"), trajectory.get("frames")
    if not isinstance(name, str) or not 0 < len(name.strip()) <= 255:
        raise ValueError("INVALID_FILE_NAME")
    if not isinstance(frames, list) or not WINDOW <= len(frames) <= 4096:
        raise ValueError("INVALID_WINDOW")
    rows = []
    previous = -math.inf
    for index, frame in enumerate(frames):
        if not isinstance(frame, dict):
            raise ValueError("INVALID_WINDOW")
        values = [frame.get(key) for key in ("timestamp", "boat_1_x", "boat_1_y",
                                              "boat_2_x", "boat_2_y", "reference_x", "reference_y")]
        if any(type(v) not in (int, float) or not math.isfinite(v) for v in values) or values[0] <= previous:
            raise ValueError("INVALID_WINDOW")
        previous = values[0]
        rows.extend(paired_rows(index, previous, [values[1:3], values[3:5]], values[5:7]))
    return name, rows
