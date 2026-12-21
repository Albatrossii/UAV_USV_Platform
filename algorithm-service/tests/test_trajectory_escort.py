"""End-to-end virtual run using the real HTTP handlers and a synthetic checkpoint."""
from fastapi.testclient import TestClient
import pytest

from app.adapters.trajectory_escort import TrajectoryEscortAdapter
from app.intent.trajectory_window import FORMATIONS, TrajectoryService
from app.trajectory.api import app
from app.trajectory.data import DEFAULT_CONFIG
from app.vendor.double_99.stage_mapping import get_stage_sequence
from runner import build_adapter, confirm_simulation_response, start_escort_for_run
from test_shore_departure import shore_config
from tools.trajectory_demo import generate


@pytest.fixture(scope="module")
def demo(tmp_path_factory):
    return generate(tmp_path_factory.mktemp("virtual_pair"))


@pytest.fixture()
def requests(demo, monkeypatch):
    monkeypatch.setenv("TRAJECTORY_CONFIG", str(demo))
    for key in ("CHECKPOINT", "SAMPLES_CSV", "SERVICE_URL"):
        monkeypatch.delenv("TRAJECTORY_" + key, raising=False)
    monkeypatch.setenv("TRAJECTORY_LOCAL_LABELS", str(DEFAULT_CONFIG.with_name("local_labels.example.json")))
    sent = []
    # Replace only the transport so these tests do not need a running service.
    with TestClient(app, base_url="http://testserver/api/trajectory/") as client:
        def request(service, endpoint, payload=None):
            if payload is None:
                response = client.get(endpoint)
            else:
                sent.append(payload)
                response = client.post(endpoint, json=payload)
            if endpoint == "labels":
                service.synthetic = response.headers["X-Trajectory-Weights"] == "synthetic"
            response.raise_for_status()
            return response.json()

        monkeypatch.setattr(TrajectoryService, "_request", request)
        yield sent


def config(scenario, source="preset", mode="automatic"):
    return shore_config(
        escortStartAtBerth=True, standaloneVirtualSimulation=True,
        algorithmCommandProfile="escort-20261027", threatCount=2, targetCount=3, previewEnabled=True,
        enemyIntent=dict(enabled=True, model="double_99", mode=mode, scenario=scenario, trajectorySource=source),
    )


@pytest.mark.parametrize("scenario,source,mode,expected", [
    ("PRESET_01", "preset", "automatic", "guard"),
    ("PRESET_02", "preset", "automatic", "escort"),
    ("PRESET_08", "preset", "manual", "converge"),
    ("PRESET_08", "sensor", "automatic", None),
])
def test_formation_follows_the_observed_window(requests, scenario, source, mode, expected):
    cfg = config(scenario, source, mode)
    adapter = build_adapter("ESCORT_GUARD", 412, cfg)
    assert isinstance(adapter.base, TrajectoryEscortAdapter)
    preview = adapter.step()
    assert preview.metrics["enemyIntent"]["status"] == "WAITING"
    assert len(preview.targets) == 3 and all(t.visible for t in preview.targets)
    assert not requests
    with pytest.raises(ValueError, match="PRESET_REJECTED"):
        adapter.base.execute_preset(20, adapter.base.preset_profile)
    start_escort_for_run(adapter, "START")
    adapter.set_mission_active(True)
    windows, stage_ids, statuses = [], [], []
    for _ in range(4100):
        frame = adapter.step()
        info = frame.metrics["enemyIntent"]
        assert frame.metrics["hullClearanceSatisfied"]
        assert info["synthetic"] and not adapter.base.sim.capture_success
        if not statuses or statuses[-1] != info["status"]:
            statuses.append(info["status"])
        count = info["observedFrames"]
        if count < 32:
            assert not requests and "class_id" not in info
        if count > len(windows):
            assert count == len(windows) + 1
            windows.append([(t.x, t.y) for t in frame.targets[1:]])
            if count == 8:
                adapter.set_mission_active(False)
                for _ in range(5):
                    assert adapter.step().metrics["enemyIntent"]["observedFrames"] == 8
                adapter.set_mission_active(True)
        if info["status"] != "RECOGNIZED":
            assert not info["stageIndex"]
            continue
        assert len(requests) == 1 and len(windows) == 32
        assert info["responseAction"] == FORMATIONS[info["class_id"]]
        if expected:
            assert info["responseAction"] == expected
            assert info["expected_class_id"] == scenario.replace("PRESET", "CLASS")
            assert info["matchesPreset"] is True
        assert 0 <= info["confidence"] <= 1
        assert info["stages"] == list(get_stage_sequence(info["class_id"]))
        index = info["stageIndex"]
        if not index:
            assert mode == "manual" and not stage_ids
            confirm_simulation_response(adapter, cfg, "PAUSED")
            assert not adapter.step().metrics["enemyIntent"]["responseActive"]
            confirm_simulation_response(adapter, cfg, "RUNNING")
            continue
        if not stage_ids or stage_ids[-1] != index:
            stage_ids.append(index)
        assert info["stage"] == info["stages"][index - 1]
        assert info["stageName"] == adapter.base.service.labels["stage_display_zh"][info["stage"]]
        if info["responseComplete"]:
            break
    assert statuses == ["WAITING", "OBSERVING", "CLASSIFYING", "RECOGNIZED"]
    assert info["responseComplete"] and stage_ids == [1, 2, 3]
    rows = requests[0]["rows"]
    assert len(rows) == 64 and windows[0] != windows[-1]
    if source == "sensor":
        assert [(r["pos_x"], r["pos_y"]) for r in rows] == [pt for pair in windows for pt in pair]
    else:
        assert rows == adapter.base.rows


def test_only_virtual_pair_can_start():
    cfg = config("PRESET_01")
    for invalid in ({"standaloneVirtualSimulation": False}, {"threatCount": 1}):
        with pytest.raises(ValueError, match="VIRTUAL_PAIR_REQUIRED"):
            TrajectoryEscortAdapter(11, {**cfg, **invalid})


def test_imported_window_overrides_preset_and_withdrawal_stops_display(requests):
    # The dropdown still says 01. Only the uploaded coordinates can lead to 08.
    cfg = config("PRESET_01")
    _, rows = TrajectoryService().preset("PRESET_08", [], 1)
    frames = [
        dict(timestamp=a["timestamp"], boat_1_x=a["pos_x"], boat_1_y=a["pos_y"],
             boat_2_x=b["pos_x"], boat_2_y=b["pos_y"],
             reference_x=a["ref_pos_x"], reference_y=a["ref_pos_y"])
        for a, b in zip(rows[::2], rows[1::2])
    ]
    frames.append({**frames[-1], "timestamp": frames[-1]["timestamp"] + 1})
    cfg["enemyIntent"]["importedTrajectory"] = {"fileName": "pair.csv", "frames": frames}
    adapter = build_adapter("ESCORT_GUARD", 9, cfg)
    adapter.step()
    start_escort_for_run(adapter, "START")
    adapter.set_mission_active(True)
    for _ in range(2000):
        info = adapter.step().metrics["enemyIntent"]
        if info["responseActive"]:
            break
    assert info["source"] == "IMPORTED_REPLAY" and info["fileName"] == "pair.csv"
    assert info["class_id"] == "CLASS_08" and info["responseAction"] == "converge"
    assert len(requests) == 1 and len(requests[0]["rows"]) == 64
    assert requests[0]["rows"][-1]["timestamp"] == frames[31]["timestamp"]
    adapter.base.execute_preset(0, adapter.base.preset_profile)
    confirm_simulation_response(adapter, cfg, "RUNNING")
    for _ in range(60):
        info = adapter.step().metrics["enemyIntent"]
        assert info["status"] == "CANCELLED" and not info["responseActive"]


def test_bad_model_result_cannot_trigger_any_formation(requests, monkeypatch):
    cfg = config("PRESET_08")
    adapter = build_adapter("ESCORT_GUARD", 12, cfg)

    def invalid_response(*args):
        return {"class_id": "CLASS_08", "stages": [], "confidence": 0.95}

    monkeypatch.setattr(adapter.base.service, "_request", invalid_response)
    adapter.step()
    start_escort_for_run(adapter, "START")
    adapter.set_mission_active(True)
    for _ in range(2000):
        info = adapter.step().metrics["enemyIntent"]
        if info["status"] == "ERROR":
            break
    assert info["error"] == "INVALID_PREDICTION"
    assert not info["responseActive"] and not info["responseAction"]
    assert adapter.base.controller.action is None
