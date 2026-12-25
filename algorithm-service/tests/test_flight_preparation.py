import math
import pytest
from app.adapters.command_escort import CommandEscortAdapter
from app.navigation.usv_return import NativeReturnPlanner
from runner import build_adapter

PROFILE = "escort-20261027"


def test_nearshore_berths_have_clear_approaches_and_outbound_tracks():
    from test_shore_departure import shore_config
    config = shore_config(algorithmCommandProfile=PROFILE, escortStartAtBerth=True,
                          threatCount=2, previewEnabled=True)
    water = NativeReturnPlanner(config)
    # Keep the older saved-scene fixture for compatibility tests.
    berths = {"USV-001": (-103, -143), "USV-002": (-99.5, -127), "USV-003": (-96, -111)}
    for slot in config["returnInfrastructure"]["slots"]:
        if slot["kind"] == "BERTH":
            east, north = berths[slot["deviceCode"]]
            slot["eastM"] = east - config["fleetOrigin"]["eastM"]
            slot["northM"] = north - config["fleetOrigin"]["northM"]
            slot["approachNorthM"] = slot["northM"] - 10
            berth = slot["eastM"], slot["northM"]
            assert water.hull_clear(berth, 6)
            assert water.route_clear((slot["approachEastM"], slot["approachNorthM"]), berth)

    adapter = build_adapter("ESCORT_GUARD", 1, config)
    adapter.set_mission_active(False)
    previous = adapter.step()
    boats = {a.code: (a.x, a.y) for a in previous.agents if a.type == "USV"}
    assert boats.keys() == berths.keys()
    for code, (x, y) in boats.items():
        assert (x + water.origin[0], y + water.origin[1]) == pytest.approx(berths[code])
    adapter.base.start_escort()
    adapter.set_mission_active(True)
    for tick in range(100):
        current = adapter.step()
        for before, after in zip(previous.agents, current.agents):
            if before.type == "USV":
                assert water.route_clear((before.x, before.y), (after.x, after.y))
                if tick == 0:
                    bearing = math.degrees(math.atan2(after.y - before.y, after.x - before.x)) % 360
                    assert before.heading == pytest.approx(bearing)
        previous = current


@pytest.mark.parametrize("seed", [1, 42, 99])
def test_native_escort_departure_and_contact_reveal(seed):
    from test_shore_departure import shore_config
    config = shore_config(algorithmCommandProfile=PROFILE, escortStartAtBerth=True,
                          threatCount=2, seed=seed, previewEnabled=True)
    a = build_adapter("ESCORT_GUARD", 1, config)
    a.set_mission_active(False)
    frame = a.step()
    slots = {s["deviceCode"]: s for s in config["returnInfrastructure"]["slots"]}
    for agent in frame.agents:
        slot = slots[agent.code]
        assert (agent.x, agent.y, agent.z) == pytest.approx(tuple(slot[k] for k in ("eastM","northM","upM")))
        assert agent.status == "PARKED"
    assert frame.metrics["visibleThreatCount"] == 0
    a.execute_preset(21, PROFILE)
    for _ in range(8):
        frame = a.step()
    assert next(p.z for p in frame.agents if p.code == "UAV-001") > slots["UAV-001"]["upM"]
    a.execute_preset(23, PROFILE)
    for _ in range(12):
        frame = a.step()
    assert all(p.status == "PARKED" for p in frame.agents)
    a.base.start_escort()
    a.set_mission_active(True)
    ticks = 0
    for _ in range(1800):
        prev, frame = frame, a.step()
        own = frame.targets[0]
        if ticks == 0:
            for parked, moving in zip(prev.agents, frame.agents):
                if parked.type == "USV":
                    dx, dy = moving.x - parked.x, moving.y - parked.y
                    assert math.hypot(dx, dy) > 0
                    assert parked.heading == pytest.approx(math.degrees(math.atan2(dy, dx)) % 360)
                    assert moving.heading == pytest.approx(parked.heading)
            assert frame.metrics["startupState"] == "forming"
            assert math.hypot(own.x-prev.targets[0].x, own.y-prev.targets[0].y) > 1e-5
        if math.hypot(own.x-prev.targets[0].x, own.y-prev.targets[0].y) > 1e-5:
            ticks += 1
        if ticks == 50:
            a.set_mission_active(False)
            for _ in range(12):
                paused = a.step()
                assert paused.metrics["visibleThreatCount"] == 0
                assert (paused.targets[0].x, paused.targets[0].y) == (own.x, own.y)
            a.set_mission_active(True)
        if ticks == 100:
            assert all(t.visible and math.hypot(t.x-own.x, t.y-own.y) > 100 for t in frame.targets[1:])
            if seed == 42:
                for _ in range(1500):
                    frame = a.step()
                    if frame.metrics["startupState"] == "active":
                        break
                assert frame.metrics["startupState"] == "active"
                start = frame.targets[0]
                for _ in range(50):
                    frame = a.step()
                end = frame.targets[0]
                assert math.hypot(end.x-start.x, end.y-start.y) > 1
            return
        assert not any(t.visible for t in frame.targets[1:])
    pytest.fail(f"Convoy failed to depart: {frame.phase}, moving ticks={ticks}")

def make(seed=42):
    return build_adapter("ESCORT_GUARD", 1, {"algorithmCommandProfile": PROFILE, "threatCount": 2, "seed": seed, "previewEnabled": True})

@pytest.mark.parametrize("unit", [1, 2, 3])
def test_vertical_takeoff_hover_land_before_escort(unit):
    a = make()
    a.set_mission_active(False)
    first = a.step()
    assert first.metrics["startupState"] == "standby"
    assert all(p.z == 0 for p in first.agents)
    initial = {p.code: (p.x, p.y, p.z) for p in first.agents}
    a.execute_preset(21 + (unit - 1)*3, PROFILE, "takeoff")
    frames = [a.step() for _ in range(8)]
    code = f"UAV-{unit:03d}"
    pos = next(p for p in frames[-1].agents if p.code == code)
    assert pos.z > 0
    assert (pos.x, pos.y) == initial[code][:2]
    assert all((p.x,p.y,p.z) == initial[p.code] for p in frames[-1].agents if p.code != code)
    a.execute_preset(22 + (unit - 1)*3, PROFILE, "hover")
    for _ in range(8):
        p = next(p for p in a.step().agents if p.code == code)
        assert (p.x,p.y,p.z) == pytest.approx((pos.x,pos.y,pos.z))
    a.execute_preset(23 + (unit - 1)*3, PROFILE, "land")
    for _ in range(12): frame = a.step()
    p = next(p for p in frame.agents if p.code == code)
    assert (p.x,p.y,p.z) == pytest.approx(initial[code])
    assert all((t.x,t.y,t.z) == (first.targets[i].x,first.targets[i].y,first.targets[i].z) for i,t in enumerate(frame.targets))

def test_staging_line_random_heights_and_h_continuous_assembly():
    a = make()
    b = make(7)
    first = a.step()
    assert len({round(p.x,6) for p in first.agents}) == 1
    assert len({round(p.y,6) for p in first.agents}) == 6
    assert a.base.sim._escort_cruise_altitudes != b.base.sim._escort_cruise_altitudes
    with pytest.raises(ValueError): a.execute_preset(22, PROFILE)
    a.base.start_escort()
    a.set_mission_active(True)
    previous = {p.code:(p.x,p.y,p.z) for p in first.agents}
    for _ in range(2500):
        frame = a.step()
        for p in frame.agents:
            assert math.dist(previous[p.code],(p.x,p.y,p.z)) <= .5 + 1e-7
        previous = {p.code:(p.x,p.y,p.z) for p in frame.agents}
        if frame.metrics["startupState"] == "active": break
    assert frame.metrics["startupState"] == "active"
    with pytest.raises(ValueError): a.execute_preset(21, PROFILE)
    a.execute_preset(1, PROFILE)
    assert a.base.sim.pursuit_assignments
    a.execute_preset(0, PROFILE)
    assert not a.base.sim.pursuit_assignments
