"""End-to-end virtual run using the real HTTP handlers and a synthetic checkpoint."""
from fastapi.testclient import TestClient
import numpy as np
import pytest
import math
from types import SimpleNamespace

from app.adapters.trajectory_escort import RANGE_GUARD_DISPLAY_STEPS, RANGE_LOOP_MOTION_FRACTION, TrajectoryEscortAdapter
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


def test_guard_display_has_two_independent_three_slot_arcs(requests, monkeypatch):
    adapter = build_adapter("ESCORT_GUARD", 414, config("PRESET_09")).base
    controller, sim = adapter.controller, adapter.sim
    goals = {}
    monkeypatch.setattr(sim, "_move_platform_safely",
                        lambda index, goal, **kwargs: goals.__setitem__(index, goal.copy()))
    controller.step("guard", follow_virtual_reference=True)
    for _ in range(controller._ticks):
        controller.step("guard", follow_virtual_reference=True)
    assert controller.animation_finished
    old_center = sim.own_position[:2].copy()
    old_slots = np.array([goals[index] for index in range(len(sim.platforms))]) - old_center
    axes = np.array([task.position[:2] - old_center for task in sim.threats])
    axes /= np.linalg.norm(axes, axis=1)[:, None]
    groups = np.argmax(old_slots @ axes.T, axis=1)
    for index, axis in enumerate(axes):
        slots = old_slots[groups == index]
        assert len(slots) == 3
        lateral = np.array([-axis[1], axis[0]])
        projections = np.column_stack((slots @ axis, slots @ lateral))
        projections = projections[np.argsort(projections[:, 1])]
        np.testing.assert_allclose(projections[:, 0], projections[::-1, 0], atol=1e-8)
        np.testing.assert_allclose(projections[:, 1], -projections[::-1, 1], atol=1e-8)
        assert np.all(projections[:, 0] > 0)

    # Move the two authored display markers and the reference ship together
    # into a second, rotated scene pose.
    angle = math.radians(27)
    rotation = np.array([[math.cos(angle), -math.sin(angle)],
                         [math.sin(angle), math.cos(angle)]])
    new_center = old_center + np.array([1., 2.])
    for task in sim.threats:
        task.position[:2] = new_center + rotation @ (task.position[:2] - old_center)
    sim.own_position[:2] = new_center
    controller.step("guard", follow_virtual_reference=True)
    new_slots = np.array([goals[index] for index in range(len(sim.platforms))]) - new_center
    np.testing.assert_allclose(new_slots, old_slots @ rotation.T, atol=1e-8)

    # Move just the first marker: only its three display slots rotate.
    angle = math.radians(12)
    rotation = np.array([[math.cos(angle), -math.sin(angle)],
                         [math.sin(angle), math.cos(angle)]])
    task = sim.threats[0]
    task.position[:2] = new_center + rotation @ (task.position[:2] - new_center)
    controller.step("guard", follow_virtual_reference=True)
    independently_rotated = np.array([goals[index] for index in range(len(sim.platforms))]) - new_center
    np.testing.assert_allclose(independently_rotated[groups == 0], new_slots[groups == 0] @ rotation.T, atol=1e-8)
    np.testing.assert_allclose(independently_rotated[groups == 1], new_slots[groups == 1], atol=1e-8)


def test_strike_ring_display_retains_two_independent_three_slot_groups(requests, monkeypatch):
    adapter = build_adapter("ESCORT_GUARD", 416, config("PRESET_09")).base
    controller, sim = adapter.controller, adapter.sim
    goals = {}
    monkeypatch.setattr(sim, "_move_platform_safely",
                        lambda index, goal, **kwargs: goals.__setitem__(index, goal.copy()))
    controller.step("guard", follow_virtual_reference=True)
    for _ in range(controller._ticks):
        controller.step("guard", follow_virtual_reference=True)
    groups = controller._guard_display_groups.copy()

    controller.step("converge", allow_display_transition=True, follow_virtual_reference=True)
    for _ in range(controller._ticks):
        controller.step("converge", follow_virtual_reference=True)
    assert controller.animation_finished
    np.testing.assert_array_equal(controller._guard_display_groups, groups)
    slots = np.array([goals[index] for index in range(len(sim.platforms))])
    for index, task in enumerate(sim.threats):
        ring = slots[groups == index] - task.position[:2]
        assert len(ring) == 3
        assert np.ptp(np.linalg.norm(ring, axis=1)) < 1e-8
        angles = np.sort(np.arctan2(ring[:, 1], ring[:, 0]))
        np.testing.assert_allclose(np.diff(np.r_[angles, angles[0] + math.tau]), math.tau / 3, atol=1e-8)

    shift = np.array([.2, -.1])
    sim.threats[1].position[:2] += shift
    controller.step("converge", follow_virtual_reference=True)
    new_slots = np.array([goals[index] for index in range(len(sim.platforms))])
    np.testing.assert_allclose(new_slots[groups == 0], slots[groups == 0], atol=1e-8)
    np.testing.assert_allclose(new_slots[groups == 1], slots[groups == 1] + shift, atol=1e-8)
    assert all(platform.assigned_threat_id is None for platform in sim.platforms)


@pytest.mark.parametrize("outer,inner", [(210, 90), (168, 32), (150, 40)])
def test_strike_preset_display_waits_for_both_reference_ring_entries(requests, outer, inner):
    cfg = config("PRESET_09")
    if (outer, inner) != (210, 90):
        cfg["enemyIntent"]["referenceRings"] = {"outerM": outer, "innerM": inner}
    adapter = build_adapter("ESCORT_GUARD", 413, cfg)
    preview = adapter.step()
    assert preview.metrics["enemyIntent"]["referenceRings"] == {"outerM": outer, "innerM": inner}
    # Each authored illustration starts and ends in its own visual sector,
    # with a bend on the observation and subsequent display segments.
    forward = adapter.base.sim.forward
    for pair in [adapter.base.range_entry_start, adapter.base.path[0], adapter.base.path[-1], adapter.base.range_endpoint]:
        bearings = sorted(math.degrees(math.atan2(
            forward[0] * (point[1] - adapter.base.native_origin[1])
            - forward[1] * (point[0] - adapter.base.native_origin[0]),
            forward[0] * (point[0] - adapter.base.native_origin[0])
            + forward[1] * (point[1] - adapter.base.native_origin[1]))) for point in pair)
        assert bearings == pytest.approx([-45, 45])
    axes = adapter.base.range_endpoint - adapter.base.native_origin[:2]
    axes /= np.linalg.norm(axes, axis=1)[:, None]
    lateral = np.column_stack((-axes[:, 1], axes[:, 0]))
    for path in (adapter.base.path, adapter.base.range_approach_paths):
        offsets = np.sum((path - path[0]) * lateral[None, :, :], axis=2)
        assert np.all(np.ptp(offsets, axis=0) > .1)
    assert not any(target.visible for target in preview.targets[1:])
    start_escort_for_run(adapter, "START")
    adapter.set_mission_active(True)
    stages = []
    previous = None
    paused = False
    revealed = False
    previous_visible_positions = None
    first_positions = {}
    last_positions = {}
    guard_inside_visual_ring = False
    continuous_since = None
    loop_positions = []
    loop_headings = None
    outer_entries, inner_entries = {}, {}
    for tick in range(16000):
        frame = adapter.step()
        info = frame.metrics["enemyIntent"]
        assert frame.metrics["hullClearanceSatisfied"]
        assert not adapter.base.sim.capture_success
        if not revealed and all(target.visible for target in frame.targets[1:]):
            revealed = True
            assert info["referenceMotionTicks"] == 100
            assert info["observedFrames"] == 0
            own = frame.targets[0]
            forward = adapter.base.sim.forward
            bearings = sorted(math.degrees(math.atan2(
                forward[0] * (target.y - own.y) - forward[1] * (target.x - own.x),
                forward[0] * (target.x - own.x) + forward[1] * (target.y - own.y)))
                for target in frame.targets[1:])
            assert bearings == pytest.approx([-45, 45], abs=2)
            assert math.hypot(own.x - preview.targets[0].x, own.y - preview.targets[0].y) > 1
        if revealed:
            visible_positions = [(target.x, target.y) for target in frame.targets]
            if previous_visible_positions is not None:
                # All three display models keep moving on their frame clock;
                # the opening and stage changes must not teleport a hull.
                assert all(math.dist(before, after) <= .5 + 1e-7
                           for before, after in zip(previous_visible_positions, visible_positions))
            previous_visible_positions = visible_positions
        if not info["responseActive"]:
            continue
        assert info["class_id"] == "CLASS_09"
        for target in frame.targets[1:]:
            marker_distance = math.hypot(target.x - frame.targets[0].x, target.y - frame.targets[0].y)
            if marker_distance <= outer:
                outer_entries.setdefault(target.code, tick)
            if marker_distance <= inner:
                inner_entries.setdefault(target.code, tick)
        distance = min(math.hypot(t.x - frame.targets[0].x, t.y - frame.targets[0].y)
                       for t in frame.targets[1:])
        assert info["referenceDistanceM"] == pytest.approx(distance)
        index = info["stageIndex"]
        if index == 2 and not adapter.base.range_guard_displayed:
            assert adapter.base.range_guard_display_ticks == 0
        if index == 2 and adapter.base.range_guard_displayed:
            own = frame.targets[0]
            guard_inside_visual_ring |= all(
                math.hypot(agent.x - own.x, agent.y - own.y) < inner for agent in frame.agents)
        positions = [(target.x, target.y) for target in frame.targets]
        first_positions.setdefault(index, positions)
        last_positions[index] = positions
        if not stages or stages[-1] != index:
            stages.append(index)
            if index == 1:
                assert distance > outer
            else:
                assert previous is not None
                assert previous <= (outer if index == 2 else inner)
            if index == 3:
                assert adapter.base.range_guard_display_ticks >= RANGE_GUARD_DISPLAY_STEPS
        if index == 2 and adapter.base.range_guard_displayed and not paused:
            displayed_ticks = adapter.base.range_guard_display_ticks
            adapter.set_mission_active(False)
            for _ in range(5):
                held = adapter.step()
                assert held.metrics["enemyIntent"]["stageIndex"] == 2
                assert [(t.x, t.y) for t in held.targets] == [(t.x, t.y) for t in frame.targets]
                assert adapter.base.range_guard_display_ticks == displayed_ticks
            adapter.set_mission_active(True)
            paused = True
        if index == 3:
            assert info["continuousDisplay"] is True
            assert not info["responseComplete"]
            if continuous_since is None:
                continuous_since = tick
                adapter.set_mission_active(False)
                for _ in range(5):
                    held = adapter.step()
                    assert held.metrics["enemyIntent"]["continuousDisplay"] is True
                    assert [(t.x, t.y) for t in held.targets] == positions
                adapter.set_mission_active(True)
            loop_positions.append(np.array(positions[1:]) - positions[0])
            headings = np.array([target.heading for target in frame.targets[1:]])
            if loop_headings is not None:
                turns = (headings - loop_headings + 180.) % 360. - 180.
                assert np.all(np.abs(turns) <= 4. + 1e-7)
            loop_headings = headings
            if tick - continuous_since >= 1200:
                break
        previous = distance
    assert stages == [1, 2, 3], (distance, adapter.base.controller.action,
                                adapter.base.controller.ready, adapter.base.range_guard_displayed)
    assert continuous_since is not None and not info["responseComplete"]
    assert adapter.base.controller.action == "converge"
    assert revealed
    if (outer, inner) == (210, 90):
        assert guard_inside_visual_ring
        assert len(outer_entries) == len(inner_entries) == 2
        assert len(set(outer_entries.values())) == len(set(inner_entries.values())) == 2
        # The default display keeps both models moving well past the original
        # finite animation, measured relative to the protected display model.
        actual = np.array(loop_positions[-500:])
        radii = np.linalg.norm(actual, axis=2)
        assert np.all(np.ptp(radii, axis=0) > .2)
        axes = adapter.base.path[-1] - adapter.base.range_endpoint
        axes /= np.linalg.norm(axes, axis=1)[:, None]
        lateral = np.column_stack((-axes[:, 1], axes[:, 0]))
        sideways = np.sum(actual * lateral[None, :, :], axis=2)
        assert np.all(np.ptp(sideways, axis=0) > .2)
    for index in (1, 2):
        assert all(math.dist(start, end) > 0.2
                   for start, end in zip(first_positions[index], last_positions[index]))
    assert isinstance(info["finalFormationReady"], bool)
    assert info["stages"] == ["MODE_CRUISE", "MODE_ARC_FORMATION", "MODE_COOP_CONVERGE"]
    assert len(requests) == 1


def test_strike_display_curves_are_closed_and_do_not_reverse(requests):
    adapter = build_adapter("ESCORT_GUARD", 417, config("PRESET_09")).base
    step = adapter._range_animation_step() * RANGE_LOOP_MOTION_FRACTION
    periods = adapter._range_loop_periods(step)
    samples = []
    for tick in range(max(periods) + 1):
        adapter.stage_ticks = tick
        samples.append(adapter._range_loop_goal(step))
    samples = np.array(samples)
    for index, ticks in enumerate(periods):
        points = samples[:ticks + 1, index]
        np.testing.assert_allclose(points[0], points[-1], atol=1e-8)
        displacements = np.diff(points, axis=0)
        speeds = np.linalg.norm(displacements, axis=1)
        assert np.all(speeds > 0.) and np.max(speeds) <= step + 1e-8
        widths = np.linalg.svd(points - points.mean(axis=0), compute_uv=False)
        assert widths[1] > .2 * widths[0]
        directions = displacements / speeds[:, None]
        next_directions = np.roll(directions, -1, axis=0)
        assert np.all(np.sum(directions * next_directions, axis=1) > .98)
        # Unlike an ellipse, the illustrated path includes turns of both signs.
        turns = directions[:, 0] * next_directions[:, 1] - directions[:, 1] * next_directions[:, 0]
        assert np.count_nonzero(turns > 1e-5) > ticks * .05
        assert np.count_nonzero(turns < -1e-5) > ticks * .05


def test_strike_continuous_display_does_not_complete_at_a_ready_pose(requests):
    adapter = build_adapter("ESCORT_GUARD", 415, config("PRESET_09")).base
    adapter.stage_index = 3
    adapter.stage_ticks = 48
    adapter.mission_active = True
    adapter.controller = SimpleNamespace(action="converge", animation_finished=True, ready=False)
    frame = SimpleNamespace(metrics={"enemyIntent": {"referenceDistanceM": 50.}})

    adapter._advance_range_stage(frame)
    assert adapter.range_final_formation_ready is False
    assert not adapter.complete

    adapter.controller.ready = True
    adapter._advance_range_stage(frame)
    assert adapter.range_final_formation_ready is True
    assert not adapter.complete
    assert adapter.stage_index == 3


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
