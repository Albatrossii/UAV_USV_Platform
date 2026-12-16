"""Real-checkpoint inference and headless replay integration contracts."""
import csv
import math
from pathlib import Path

import pytest

pytest.importorskip("torch")
pytest.importorskip("pandas")

from app.intent.enemy_pair import ASSET_ROOT, PairIntentRecognizer
from app.vendor.intent_20261117 import GBCSSFLA as supplied
from app.vendor.intent_20261117 import double_45_transformer as model_source
from runner import build_adapter, start_escort_for_run
from app.navigation.safety import SceneSafetyFilter
from app.navigation.usv_return import NativeReturnPlanner
from test_shore_departure import shore_config


@pytest.fixture(scope="module")
def recognizer():
    return PairIntentRecognizer()


def test_random_demo_cycles_through_distinct_test_sessions(recognizer):
    used = []
    for _ in model_source.ORIGINAL_SPLIT['test']:
        sid, rows = recognizer.select_session('random', excluded_sessions=used)
        assert sid not in used
        assert 'intent_label' not in rows
        used.append(sid)
    assert set(used) == set(model_source.ORIGINAL_SPLIT['test'])
    next_sid, _ = recognizer.select_session('random', excluded_sessions=used)
    assert next_sid != used[-1]
    seeded, _ = recognizer.select_session('random', 42)
    assert recognizer.select_session('random', 42, used)[0] == seeded


@pytest.mark.parametrize("scenario", model_source.DOUBLE_CLASSES)
def test_first_window_matches_supplied_classifier(recognizer, scenario):
    sid, rows = recognizer.select_session(scenario)
    assert sid in model_source.ORIGINAL_SPLIT["test"]
    assert "intent_label" not in rows
    result = recognizer.classify_window(rows)
    frames = sorted(rows.frame_index.unique())[:32]
    expected, confidence = supplied.classify(
        model_source, rows.loc[rows.frame_index.isin(frames)], ASSET_ROOT / "double_45_best_model.pt")
    assert result["intent"] == expected
    assert result["confidence"] == pytest.approx(confidence, abs=1e-6)
    assert sum(result["probabilities"].values()) == pytest.approx(1.)


def test_future_positions_and_ground_truth_do_not_enter_inference(recognizer):
    _, rows = recognizer.select_session("strike")
    before = recognizer.classify_window(rows)
    changed = rows.copy()
    changed.loc[changed.frame_index >= 32, ["pos_x", "pos_y"]] += 1000000
    changed["intent_label"] = "assembly"
    assert recognizer.classify_window(changed) == before


def test_invalid_pair_timestamps_are_rejected(recognizer):
    _, rows = recognizer.select_session()
    rows.loc[rows.usv_id == rows.usv_id.unique()[1], "timestamp"] += .01
    with pytest.raises(ValueError, match="时间戳"):
        recognizer.classify_window(rows)


@pytest.fixture
def imported_trajectory():
    sample = Path(__file__).with_name("fixtures") / "enemy-intent-track-sample.csv"
    with sample.open(encoding="utf-8", newline="") as stream:
        frames = [{key: float(value) for key, value in row.items()} for row in csv.DictReader(stream)]
    return {"fileName": sample.name, "frames": frames}


@pytest.mark.parametrize("mode", ["manual", "automatic"])
def test_imported_replay_waits_for_formation_and_classifies_the_moving_window(imported_trajectory, mode):
    config = shore_config(
        escortStartAtBerth=True, standaloneVirtualSimulation=True,
        algorithmCommandProfile="escort-20261027", threatCount=2, previewEnabled=True,
        enemyIntent={"enabled": True, "mode": mode, "importedTrajectory": imported_trajectory},
    )
    adapter = build_adapter("ESCORT_GUARD", 1, config)
    sim = adapter.base.sim

    def positions(frame):
        return [(target.x, target.y) for target in frame.targets if target.code.startswith("THREAT-")]

    first = adapter.step()
    initial = positions(first)
    assert len(initial) == 2
    assert first.metrics["enemyIntent"]["fileName"] == imported_trajectory["fileName"]
    assert first.metrics["enemyIntent"]["replayedFrames"] == 0
    total = len(imported_trajectory["frames"])
    assert first.metrics["enemyIntent"]["totalReplayFrames"] == total
    start_escort_for_run(adapter, "START")
    adapter.set_mission_active(True)
    observed_counts = []
    pause_checked = False
    for _ in range(2500):
        frame = adapter.step()
        info = frame.metrics["enemyIntent"]
        if info["status"] == "WAITING":
            assert positions(frame) == initial
            assert info["observedFrames"] == 0
        elif info["status"] == "OBSERVING":
            assert sim.startup_state == "active"
            assert "intent" not in info
            if not observed_counts or info["observedFrames"] != observed_counts[-1]:
                observed_counts.append(info["observedFrames"])
            if info["observedFrames"] == 2:
                assert all(current != start for current, start in zip(positions(frame), initial))
                if not pause_checked:
                    adapter.set_mission_active(False)
                    paused = adapter.step()
                    assert positions(paused) == positions(frame)
                    assert paused.metrics["enemyIntent"]["observedFrames"] == 2
                    adapter.set_mission_active(True)
                    pause_checked = True
        else:
            break
    assert observed_counts == list(range(1, 32))
    assert pause_checked
    assert info["status"] == "RECOGNIZED"
    assert info["observedFrames"] == 32
    assert info["source"] == "IMPORTED_REPLAY"
    assert info["mode"] == mode
    if mode == "manual":
        assert info["responseAction"] == "manual"
        assert not info["pendingAction"]
    else:
        assert info["responseAction"] == info["pendingAction"] != ""
    assert info["intent"] == adapter.base.recognizer.classify_window(adapter.base.input_rows)["intent"]
    assert info["replayedFrames"] == 32
    assert not info["replayEnded"]
    previous = 32
    for _ in range(2500):
        info = adapter.step().metrics["enemyIntent"]
        assert previous <= info["replayedFrames"] <= total
        previous = info["replayedFrames"]
        if info["replayEnded"]:
            break
    assert info["replayEnded"]
    assert info["replayedFrames"] == total


def test_import_rejects_missing_reference_or_an_incomplete_window(recognizer, imported_trajectory):
    frames = imported_trajectory["frames"]
    with pytest.raises(ValueError, match="32"):
        recognizer.import_frames({**imported_trajectory, "frames": frames[:31]})
    del frames[0]["reference_x"]
    with pytest.raises(ValueError, match="reference_x"):
        recognizer.import_frames(imported_trajectory)


def recorded_trajectory(scenario, recognizer):
    _, rows = recognizer.select_session(scenario)
    first, second = [boat.sort_values("frame_index").itertuples(index=False)
                     for _, boat in rows.groupby("usv_id", sort=True)]
    frames = [{
        "timestamp": a.timestamp, "boat_1_x": a.pos_x, "boat_1_y": a.pos_y,
        "boat_2_x": b.pos_x, "boat_2_y": b.pos_y,
        "reference_x": a.target_0_pos_x, "reference_y": a.target_0_pos_y,
    } for a, b in zip(first, second, strict=True)]
    return {"fileName": "original-test.csv", "frames": frames}


@pytest.mark.parametrize("scenario", ["tracking", "strike"])
def test_imported_replay_initial_hulls_clear_shore_and_preview_boats(scenario, recognizer):
    config = shore_config(
        escortStartAtBerth=True, standaloneVirtualSimulation=True,
        algorithmCommandProfile="escort-20261027", threatCount=2, previewEnabled=True,
        enemyIntent={"enabled": True, "mode": "manual",
                     "importedTrajectory": recorded_trajectory(scenario, recognizer)},
    )
    adapter = build_adapter("ESCORT_GUARD", 1, config)
    frame = adapter.step()
    water = NativeReturnPlanner(config)
    safety = SceneSafetyFilter()
    targets = [target for target in frame.targets if target.type == "THREAT_TARGET"]
    assert len(targets) == 2
    for target in targets:
        position = (target.x, target.y)
        assert water.hull_clear(position, safety.radius_for(target.type) + safety.clearance_margin)
        for agent in frame.agents:
            if agent.type == "USV":
                assert math.dist(position, (agent.x, agent.y)) >= safety.required_separation(target.type, agent.type)


@pytest.mark.parametrize("scenario", model_source.DOUBLE_CLASSES)
def test_imported_simulation_matches_preset_response_without_replacing_track(scenario, recognizer):
    config = dict(standaloneVirtualSimulation=True, algorithmCommandProfile="escort-20261027",
                  threatCount=2, previewEnabled=True)
    settings = dict(enabled=True, mode="automatic", scenario=scenario)
    preset = build_adapter("ESCORT_GUARD", 1, dict(config, enemyIntent=settings))
    # A previous preset selection must have no effect on the imported animation.
    imported = build_adapter("ESCORT_GUARD", 2, dict(config, enemyIntent=dict(
        settings, scenario="strike", importedTrajectory=recorded_trajectory(scenario, recognizer))))
    sim = imported.base.sim
    assert not imported.base._strike_preset
    original = sim.replay["enemy"].copy()

    def recognize(adapter):
        adapter.base.sim.start_escort()
        adapter.set_mission_active(True)
        for _ in range(1500):
            info = adapter.step().metrics["enemyIntent"]
            if info["status"] == "RECOGNIZED":
                return info
        pytest.fail("Replay did not reach recognition")

    expected, actual = recognize(preset), recognize(imported)
    for key in ("intent", "mode", "responseAction", "pendingAction", "responseStage"):
        assert actual.get(key) == expected.get(key)
    for _ in range(1500):
        frame = imported.step()
        if not frame.metrics["enemyIntent"]["pendingAction"]:
            break
    assert not frame.metrics["enemyIntent"]["pendingAction"]
    if actual["responseAction"] == "guard":
        assert frame.metrics["algorithmMode"] == "GUARD"
    assert (sim.replay["enemy"] == original).all()
    assert not sim.replay["evading"]


def test_import_requires_standalone_simulation(imported_trajectory):
    with pytest.raises(ValueError, match="独立虚拟仿真"):
        build_adapter("ESCORT_GUARD", 1, {
            "algorithmCommandProfile": "escort-20261027", "threatCount": 2,
            "enemyIntent": {"enabled": True, "mode": "automatic", "importedTrajectory": imported_trajectory},
        })


def make(mode="manual", scenario="strike"):
    return build_adapter("ESCORT_GUARD", 123, {
        "algorithmCommandProfile": "escort-20261027", "threatCount": 2,
        "previewEnabled": True,
        "enemyIntent": {"enabled": True, "mode": mode, "scenario": scenario},
    })


def test_start_and_resume_release_standby_escort():
    adapter = make()
    assert adapter.base.sim.startup_state == "standby"
    start_escort_for_run(adapter, "START")
    assert adapter.base.sim.startup_state == "forming"
    adapter.base.sim.startup_state = "standby"
    start_escort_for_run(adapter, "RESUME")
    assert adapter.base.sim.startup_state == "forming"


@pytest.mark.parametrize("mode", ["manual", "automatic"])
def test_observation_is_gated_by_start_and_has_no_early_prediction(mode):
    adapter = make(mode)
    adapter.set_mission_active(False)
    first = adapter.step()
    initial = [(t.x, t.y, t.z) for t in first.targets]
    for _ in range(8):
        frame = adapter.step()
        assert frame.metrics["enemyIntent"]["status"] == "WAITING"
        assert "intent" not in frame.metrics["enemyIntent"]
        assert [(t.x, t.y, t.z) for t in frame.targets] == initial
    adapter.base.sim.start_escort()
    adapter.set_mission_active(True)
    previous = {a.code: (a.x, a.y, a.z) for a in first.agents}
    seen_observation = False
    for _ in range(1500):
        frame = adapter.step()
        info = frame.metrics["enemyIntent"]
        for agent in frame.agents:
            assert math.dist(previous[agent.code], (agent.x, agent.y, agent.z)) <= .5 + 1e-6
        previous = {a.code: (a.x, a.y, a.z) for a in frame.agents}
        if info["status"] == "OBSERVING":
            seen_observation = True
            assert "intent" not in info
            assert 0 < info["observedFrames"] < 32
        if info["status"] == "RECOGNIZED":
            break
    assert seen_observation
    assert info["status"] == "RECOGNIZED"
    assert info["observedFrames"] == 32
    assert info["source"] == "DATASET_REPLAY"
    assert info["intent"] == "strike"
    assert info["pendingAction"] == ("capture" if mode == "automatic" else "")
    assert "撤退" not in frame.phase
    # Actual target detection, rather than a classifier label alone, gates
    # the original simulator's automatic capture transition.
    assert not adapter.base.sim.GBCSSFLA_active


def test_auto_response_waits_for_detection_and_manual_command_takes_priority():
    adapter = make("automatic")
    sim = adapter.base.sim
    sim.inference_result = adapter.base.recognizer.classify_window(adapter.base.input_rows)
    sim.observation_status = "RECOGNIZED"
    sim.pending_action = "capture"
    sim.startup_state = "active"
    sim.paused = False
    for task in sim.threats:
        task.state = "approaching"
    adapter.set_mission_active(True)
    adapter.step()
    assert sim.pending_action == "capture"
    assert not sim.GBCSSFLA_active
    # Mark both targets as sensed to exercise the supplied auto branch.
    for task in sim.threats:
        task.state = "detected"
    adapter.step()
    assert sim.GBCSSFLA_active
    assert sim.pending_action is None
    sim.pending_action = "capture"
    adapter.execute_preset(0, "escort-20261027", "manual-cancel")
    assert sim.pending_action is None
    assert not sim.GBCSSFLA_active
    assert adapter.step().metrics["enemyIntent"]["operatorOverride"] is True


def test_cancel_observation_prevents_later_auto_action():
    adapter = make("automatic")
    adapter.base.sim.observation_status = "OBSERVING"
    adapter.execute_preset(0, "escort-20261027", "cancel-observation")
    for _ in range(4):
        info = adapter.step().metrics["enemyIntent"]
        assert info["status"] == "CANCELLED"
        assert "intent" not in info
        assert not info["pendingAction"]


def test_model_mode_does_not_silently_accept_single_enemy():
    with pytest.raises(ValueError, match="两艘"):
        build_adapter("ESCORT_GUARD", 1, {
            "algorithmCommandProfile": "escort-20261027", "threatCount": 1,
            "enemyIntent": {"enabled": True},
        })


def standalone_replay_config(scenario):
    return shore_config(
        escortStartAtBerth=True, standaloneVirtualSimulation=True,
        algorithmCommandProfile="escort-20261027", threatCount=2, previewEnabled=True,
        enemyIntent={"enabled": True, "mode": "manual", "scenario": scenario},
    )


@pytest.mark.parametrize("scenario", ["random", *model_source.DOUBLE_CLASSES])
def test_standalone_replay_starts_all_targets_in_certified_water(scenario, recognizer):
    config = standalone_replay_config(scenario)
    adapter = build_adapter("ESCORT_GUARD", 1, config)
    frame = adapter.step()
    water = NativeReturnPlanner(config)
    assert len(frame.targets) == 3
    for target in frame.targets:
        point = (target.x, target.y)
        assert water.route_clear(point, point), target.code
    assert frame.metrics["enemyIntent"]["observedFrames"] == 0
    session_id, original = recognizer.select_session(scenario, config["seed"])
    assert adapter.base.session_id == session_id
    assert adapter.base.input_rows.equals(original)


@pytest.mark.parametrize("scenario", model_source.DOUBLE_CLASSES)
def test_standalone_replay_moves_both_boats_through_observation(scenario):
    config = standalone_replay_config(scenario)
    adapter = build_adapter("ESCORT_GUARD", 1, config)
    sim = adapter.base.sim
    water = NativeReturnPlanner(config)
    max_step = sim.dt * sim.enemy_approach_speed * adapter.base.scale

    def boats(frame):
        return {t.code: (t.x, t.y) for t in frame.targets if t.type == "THREAT_TARGET" and t.visible}

    initial = previous = boats(adapter.step())
    assert len(initial) == 2
    start_escort_for_run(adapter, "START")
    adapter.set_mission_active(True)
    seen = set()
    for _ in range(2500):
        frame = adapter.step()
        info = frame.metrics["enemyIntent"]
        current = boats(frame)
        if info["status"] == "WAITING":
            assert current == initial
            continue
        assert current.keys() == initial.keys()
        for code, point in current.items():
            assert 1e-6 < math.dist(previous[code], point) <= max_step + 1e-6
            assert water.route_clear(previous[code], point)
        previous = current
        if info["observedFrames"] == 16 and 16 not in seen:
            adapter.set_mission_active(False)
            assert boats(adapter.step()) == current
            adapter.set_mission_active(True)
        seen.add(info["observedFrames"])
        if info["status"] == "RECOGNIZED":
            break
    assert seen == set(range(1, 33))
    assert info["status"] == "RECOGNIZED"
    # Sub-metre drift over the entire window is invisible in the fleet overview.
    assert all(math.dist(initial[code], current[code]) > 10 for code in initial)
    after = boats(adapter.step())
    for code, point in current.items():
        assert 0 < math.dist(point, after[code]) <= max_step + 1e-6


@pytest.mark.parametrize("scenario", ["strike", "random"])
def test_strike_replay_bows_and_tracks_face_the_escort(scenario, recognizer):
    config = standalone_replay_config(scenario)
    if scenario == "random":
        # Select the same clip through rotation without naming a preset.
        config.pop("seed", None)
        sid, _ = recognizer.select_session("strike")
        config["enemyIntent"]["excludedSessionIds"] = [
            s for s in model_source.ORIGINAL_SPLIT["test"] if s != sid
        ]
    adapter = build_adapter("ESCORT_GUARD", 1, config)
    sim = adapter.base.sim
    first = adapter.step()
    start_escort_for_run(adapter, "START")
    adapter.set_mission_active(True)
    directions, first_distance, distances = {}, {}, {}
    previous = {t.code: (t.x, t.y) for t in first.targets}
    max_step = sim.dt * sim.enemy_approach_speed * adapter.base.scale
    for _ in range(3500):
        frame = adapter.step()
        info = frame.metrics["enemyIntent"]
        if info["status"] == "WAITING":
            continue
        escort = next(t for t in frame.targets if t.type == "ESCORT_TARGET")
        for boat in (t for t in frame.targets if t.type == "THREAT_TARGET"):
            assert math.dist(previous[boat.code], (boat.x, boat.y)) <= max_step + 1e-6
            previous[boat.code] = (boat.x, boat.y)
            if info["status"] == "OBSERVING" and scenario == "random":
                assert "intent" not in info
                continue
            dx, dy = escort.x - boat.x, escort.y - boat.y
            distance = math.hypot(dx, dy)
            direction = (dx / distance, dy / distance)
            bow = math.radians(boat.heading)
            assert (math.cos(bow), math.sin(bow)) == pytest.approx(direction, abs=1e-6)
            directions.setdefault(boat.code, direction)
            first_distance.setdefault(boat.code, distance)
            assert direction == pytest.approx(directions[boat.code], abs=1e-5)
            assert distance <= distances.get(boat.code, distance) + 1e-6
            distances[boat.code] = distance
        if info["replayEnded"]:
            break
    assert info["intent"] == "strike" and info["replayEnded"]
    assert len(directions) == 2
    assert all(distances[code] < first_distance[code] for code in directions)


@pytest.mark.parametrize("algorithm,profile", [("GB_SFLA_CS", "escort-20261027"),
                                               ("ESCORT_GUARD", "escort-20261020")])
def test_model_mode_rejects_incompatible_algorithm_configuration(algorithm, profile):
    with pytest.raises(ValueError, match="仅支持"):
        build_adapter(algorithm, 1, {"algorithmCommandProfile": profile,
                                     "enemyIntent": {"enabled": True}})


def test_auto_strike_completes_both_targets_without_polluting_runner_stdout(capsys):
    adapter = make("automatic")
    adapter.base.start_escort()
    adapter.set_mission_active(True)
    for _ in range(2200):
        frame = adapter.step()
        if frame.metrics["captureComplete"]:
            break
    assert frame.metrics["captureComplete"]
    assert all(t.state == "captured" for t in adapter.base.sim.threats)
    assert frame.metrics["hullClearanceSatisfied"]
    assert capsys.readouterr().out == ""


def test_standalone_strike_guards_before_capturing_both_targets(capsys, monkeypatch):
    config = shore_config(
        escortStartAtBerth=True, standaloneVirtualSimulation=True,
        algorithmCommandProfile="escort-20261027", threatCount=2, previewEnabled=True,
        enemyIntent={"enabled": True, "mode": "automatic", "scenario": "strike"},
    )
    adapter = build_adapter("ESCORT_GUARD", 1, config)
    sim = adapter.base.sim
    start_capture = sim.start_GBCSSFLA_capture
    capture_attempts = []

    def check_guard_before_capture():
        assert sim.strike_response_stage == "GUARDING"
        assert all(sim.formation_ready(task.threat_id) for task in sim.threats)
        capture_attempts.append(True)
        return start_capture()

    monkeypatch.setattr(sim, "start_GBCSSFLA_capture", check_guard_before_capture)
    adapter.step()
    start_escort_for_run(adapter, "START")
    adapter.set_mission_active(True)
    stages = []
    saw_two_detected_before_ready = False
    for _ in range(2500):
        frame = adapter.step()
        info = frame.metrics["enemyIntent"]
        stage = info.get("responseStage")
        if stage and (not stages or stages[-1] != stage):
            stages.append(stage)
            if stage == "GUARDING":
                assert len(sim.detected_threats) == 1
                assert frame.metrics["algorithmMode"] == "GUARD"
                elapsed = sim.replay["elapsed"]
                adapter.set_mission_active(False)
                paused = adapter.step().metrics["enemyIntent"]
                assert paused["responseStage"] == "GUARDING"
                assert sim.replay["elapsed"] == elapsed
                adapter.set_mission_active(True)
            elif stage == "CAPTURING":
                assert frame.metrics["algorithmMode"] == "CAPTURE"
        if stage == "GUARDING":
            assert not sim.GBCSSFLA_active
            if len(sim.detected_threats) == 2 and info["readyGuardCount"] < 2:
                saw_two_detected_before_ready = True
        if frame.metrics["captureComplete"]:
            break

    assert saw_two_detected_before_ready
    assert stages == ["WAITING_FOR_GUARD", "GUARDING", "CAPTURING", "CAPTURE_COMPLETE"]
    assert len(capture_attempts) == 1
    assert frame.metrics["captureComplete"]
    assert capsys.readouterr().out == ""


def test_manual_withdrawal_cancels_staged_capture():
    adapter = make("automatic")
    sim = adapter.base.sim
    sim.inference_result = adapter.base.recognizer.classify_window(adapter.base.input_rows)
    sim.observation_status = "RECOGNIZED"
    sim.strike_response_stage = "GUARDING"
    sim.startup_state = "active"
    sim.escort_only = False
    for task in sim.threats:
        task.state = "detected"
    adapter.set_mission_active(True)

    adapter.execute_preset(0, "escort-20261027", "manual-withdrawal")
    frame = adapter.step()
    info = frame.metrics["enemyIntent"]
    assert info["operatorOverride"]
    assert "responseStage" not in info
    assert info["responseAction"] == "manual"
    assert not sim.GBCSSFLA_active
