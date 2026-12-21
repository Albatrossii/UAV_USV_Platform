"""Exercise the same native heading, water mask and movement budgets as the Unity scene."""
import math

import numpy as np
import pytest

from app.adapters.command_escort import CommandEscortAdapter
from app.intent.display_formations import DisplayFormation
from app.navigation.usv_return import NativeReturnPlanner
from app.vendor.intent_20261117 import GBCSSFLA as scene
from test_shore_departure import shore_config


class _DisplayScene(CommandEscortAdapter):
    def create_simulator(self, count):
        return scene.EscortGuardSimulator(seed=42, target_count=count)


@pytest.fixture
def fleet():
    config = shore_config(escortStartAtBerth=True, standaloneVirtualSimulation=True,
                          algorithmCommandProfile="escort-20261027", threatCount=2,
                          shoreDeploymentMode="SAFE_RELEASE")
    adapter = _DisplayScene(1, config)
    sim = adapter.sim
    sim.start_escort()
    # Begin at the handoff after all six platforms have completed startup.
    for i, slot in sim._startup_formation_goals().items():
        p = sim.platforms[i]
        p.position, p.altitude = slot.copy(), float(slot[2])
    sim.startup_state = "active"
    side = np.array([-sim.forward[1], sim.forward[0]])
    for task, sign in zip(sim.threats, (-1, 1)):
        task.state = "approaching"
        task.position[:2] = sim.own_position[:2] + 8.5 * sim.forward + sign * 1.25 * side
    return adapter, DisplayFormation(sim), NativeReturnPlanner(config)


def _play(fleet, action, min_ticks=1):
    adapter, controller, water = fleet
    sim = adapter.sim
    targets = [t.position.copy() for t in sim.threats]
    before = adapter._scene_bodies()
    for tick in range(1600):
        controller.step(action)
        after = adapter._scene_bodies()
        assert adapter._has_clearance(after)
        for p in sim.platforms:
            code = adapter.code_for(p.identifier)
            start, end = before[code][1], after[code][1]
            assert math.dist(start, end) <= adapter.max_steps[code] + 1e-7
            assert end[2] == start[2]
            if p.kind == "USV":
                assert end[2] == 0. and water.route_clear(start, end)
            else:
                assert end[2] > 0.
        before = after
        if tick + 1 >= min_ticks and controller.ready:
            break
    assert controller.ready and controller.action == action
    assert all(p.role == action and p.assigned_threat_id is None for p in sim.platforms)
    assert not sim.GBCSSFLA_active and not sim.capture_success
    assert all(t.state == "approaching" and np.array_equal(t.position, target)
               for t, target in zip(sim.threats, targets))
    return np.array([p.position[:2] for p in sim.platforms])


def test_escort_guard_and_return(fleet):
    sim = fleet[0].sim
    start = np.array([p.position[:2] for p in sim.platforms])
    escort = _play(fleet, "escort", min_ticks=48)
    assert np.all(np.linalg.norm(escort - start, axis=1) > .3)
    guard = _play(fleet, "guard")
    relative = guard - sim.own_position[:2]
    assert np.linalg.norm(relative, axis=1) == pytest.approx(np.full(6, sim.guard_arc_radius), abs=.02)
    assert np.all(relative @ sim.forward > 0)
    assert np.array_equal(_play(fleet, "hold", min_ticks=10), guard)
    resumed = _play(fleet, "escort")
    assert np.linalg.norm(resumed - sim.own_position[:2], axis=1) == pytest.approx(
        np.full(6, sim.ring_radius), abs=.02)


@pytest.mark.parametrize("in_line", [True, False])
def test_display_ring_stays_outside_both_hulls(fleet, in_line):
    sim = fleet[0].sim
    if in_line:
        for task, distance in zip(sim.threats, (5.5, 8.5)):
            task.position[:2] = sim.own_position[:2] + distance * sim.forward
    formation = _play(fleet, "converge")
    center = np.mean([t.position[:2] for t in sim.threats], axis=0)
    radii = np.linalg.norm(formation - center, axis=1)
    assert np.ptp(radii) < .02
    assert min(radii) > max(math.dist(center, t.position[:2]) for t in sim.threats)
    angles = np.sort(np.arctan2(*(formation - center).T[::-1]))
    assert np.diff(np.r_[angles, angles[0] + math.tau]) == pytest.approx(np.full(6, math.pi/3), abs=.02)
    assert np.array_equal(_play(fleet, "hold", min_ticks=10), formation)


def test_unknown_action_is_rejected_without_movement(fleet):
    adapter, controller, _ = fleet
    previous = adapter._scene_bodies()
    with pytest.raises(ValueError, match="INVALID_DISPLAY_FORMATION"):
        controller.step("unknown")
    assert previous == adapter._scene_bodies()
