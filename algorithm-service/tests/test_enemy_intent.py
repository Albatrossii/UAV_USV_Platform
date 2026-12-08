"""Real-checkpoint inference and headless replay integration contracts."""
import math

import pytest

pytest.importorskip("torch")
pd = pytest.importorskip("pandas")

from app.intent.enemy_pair import ASSET_ROOT, DEMO_SESSION_BY_INTENT, PairIntentRecognizer
from app.vendor.intent_20261117 import GBCSSFLA as supplied
from app.vendor.intent_20261117 import double_45_transformer as model_source
from runner import build_adapter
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
    expected_session = DEMO_SESSION_BY_INTENT[scenario]
    sid, rows = recognizer.select_session(
        scenario, excluded_sessions=[expected_session, "previously-shown-session"])
    assert sid == expected_session
    assert "intent_label" not in rows
    if scenario == "strike":
        source = pd.read_csv(ASSET_ROOT / "double_45_146frames.csv",
                             dtype={"session_id": str, "usv_id": str})
        original = source.loc[source.session_id.eq(expected_session), "timestamp"]
        assert rows.timestamp.max() == pytest.approx(
            original.min() + (original.max() - original.min()) / 2)
    result = recognizer.classify_window(rows)
    assert result["intent"] == scenario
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


def make(mode="manual", scenario="strike"):
    return build_adapter("ESCORT_GUARD", 123, {
        "algorithmCommandProfile": "escort-20261027", "threatCount": 2, "seed": 1,
        "previewEnabled": True,
        "enemyIntent": {"enabled": True, "mode": mode, "scenario": scenario},
    })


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
    for _ in range(3000):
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


@pytest.mark.parametrize("scenario", ["random", *model_source.DOUBLE_CLASSES])
def test_standalone_replay_starts_all_targets_in_certified_water(scenario, recognizer):
    config = shore_config(
        escortStartAtBerth=True, standaloneVirtualSimulation=True,
        algorithmCommandProfile="escort-20261027", threatCount=2, previewEnabled=True,
        enemyIntent={"enabled": True, "mode": "manual", "scenario": scenario},
    )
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
    assert frame.metrics["enemyIntent"]["sessionId"] == session_id
    assert adapter.base.input_rows.equals(original)
    threat_positions = {target.code: (target.x, target.y) for target in frame.targets
                        if target.code in {"THREAT-001", "THREAT-002"}}
    assert set(threat_positions) == {"THREAT-001", "THREAT-002"}
    assert threat_positions["THREAT-001"] == pytest.approx(
        adapter.base.to_scene((*adapter.base.sim.replay["enemy"][0, 0], 0.))[:2])
    assert threat_positions["THREAT-002"] == pytest.approx(
        adapter.base.to_scene((*adapter.base.sim.replay["enemy"][0, 1], 0.))[:2])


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
    for _ in range(5000):
        frame = adapter.step()
        if frame.metrics["captureComplete"]:
            break
    assert frame.metrics["captureComplete"]
    assert all(t.state == "captured" for t in adapter.base.sim.threats)
    assert frame.metrics["hullClearanceSatisfied"]
    assert capsys.readouterr().out == ""
