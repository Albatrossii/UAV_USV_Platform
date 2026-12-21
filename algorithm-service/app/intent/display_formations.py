"""Safe visual formation changes for the virtual three-aircraft, three-boat scene."""
from dataclasses import replace
import math

import numpy as np

from app.adapters.command_escort import CommandEscortAdapter
from app.capture.canonical_ring import RingMember, build_canonical_slots
from app.navigation.safety import SceneSafetyFilter


def _angles(xy):
    return np.arctan2(xy[:, 1], xy[:, 0])


def _wrap(angle):
    return (angle + math.pi) % math.tau - math.pi


class DisplayFormation:
    """Move existing simulator platforms only. The adapter owns the replay clock
    and applies its joint hull-clearance filter after each step.
    """

    def __init__(self, sim, scale=CommandEscortAdapter.scale):
        self.sim = sim
        self.scale = scale
        self._target_gap = SceneSafetyFilter().required_separation("USV", "THREAT_TARGET") / scale + 0.2
        self.action = None
        self._next_ring = False

    @property
    def ready(self):
        # Always evaluate the executed poses, including the last safety corrections.
        return self.action is not None and not self._next_ring and all(
            math.dist(p.position, p.goal) <= 0.15 for p in self.sim.platforms
        ) and (self.action == "hold" or self._fraction >= 1.)

    def _midpoint(self):
        return (self.sim.threats[0].position[:2] + self.sim.threats[1].position[:2]) / 2

    def _center(self):
        return self._midpoint() if self.action == "converge" else self.sim.own_position[:2]

    def _targets(self, positions):
        sim = self.sim
        own = sim.own_position[:2]
        if self.action == "escort":
            # Resume at the nearest cyclic ordering instead of swapping members
            # across the centre after a rotation or a manual return from the arc.
            slots = np.array([goal[:2] for goal in sim._normal_ring_goals().values()])
            order = np.argsort(_angles(positions - own))
            choices = (np.roll(slots, k, axis=0) for k in range(len(slots)))
            goals = np.empty_like(positions)
            goals[order] = min(choices, key=lambda s: np.sum((s - positions[order]) ** 2))
            return goals

        midpoint = self._midpoint()
        dx, dy = midpoint - own
        heading = math.atan2(dy, dx)
        order = np.argsort(_wrap(_angles(positions - own) - heading))
        if self.action == "guard":
            # Reuse the native guard arc for the pair as a whole, without
            # changing either target's detection state or assigning an intercept.
            proxy = replace(sim.threats[0], position=np.r_[midpoint, 0.], guard_quota=len(positions))
            slots = np.array([point[:2] for point in sim.wing_goals(proxy)])
            # A pair aligned with the direction of travel can put the nearer
            # hull inside the nominal arc. Bring the arc in as a whole.
            nearest = min(math.dist(t.position[:2], own) for t in sim.threats)
            radius = max(sim.ring_radius, nearest - self._target_gap)
            slots = own + (slots - own) * min(1., radius / sim.guard_arc_radius)
        else:
            # Canonical ring geometry is in metres. Keep both moving models
            # inside the perimeter, with space for the full rendered hulls.
            members = [RingMember(p.identifier, p.kind, *(xy * self.scale))
                       for p, xy in zip(sim.platforms, positions)]
            half_span = math.dist(midpoint, sim.threats[0].position[:2])
            phase = heading + (-1 if members[order[0]].kind == "UAV" else 1) * math.pi / 6
            origin = np.r_[midpoint * self.scale, 0.]
            ring = build_canonical_slots(members, origin, phase=phase,
                                         minimum_spacing_m=(half_span + self._target_gap + .25) * self.scale)
            # Unfold both ends of the arc around the outside. Keeping angular
            # order avoids routing any member through the middle of the pair.
            clockwise = sorted(ring.values(), key=lambda slot: (heading - slot.angle) % math.tau)
            slots = [np.array(slot.point(origin)[:2]) / self.scale for slot in clockwise]
        goals = np.empty_like(positions)
        goals[order] = slots
        return goals

    def _plan(self, action):
        self.action = action
        sim = self.sim
        current = np.array([p.position[:2] for p in sim.platforms])
        center = self._center()
        start, end = current - center, self._targets(current) - center
        self._angles = _angles(start)
        self._delta = _wrap(_angles(end) - self._angles)
        self._r0 = np.linalg.norm(start, axis=1)
        self._r1 = np.linalg.norm(end, axis=1)
        # Share one progress value across all six slots. The slowest craft
        # determines the angular/radial translation budget for this transition.
        lengths = np.hypot(self._delta * np.maximum(self._r0, self._r1), self._r1 - self._r0)
        budgets = np.array([p.max_speed * sim.dt for p in sim.platforms])
        self._ticks = max(1, math.ceil(float(max(lengths / budgets))))
        self._fraction = 0.
        self._rotation = 0.
        self._previous = current

    def step(self, action):
        if action not in {"escort", "guard", "converge", "hold"}:
            raise ValueError("INVALID_DISPLAY_FORMATION")
        sim = self.sim
        if action == "hold":
            self.action = action
            self._next_ring = False
            for p in sim.platforms:
                p.goal = p.position.copy()
                p.role = action
                p.assigned_threat_id = None
            return

        # A direct request for the ring first brings the fleet onto the arc.
        if action == "converge" and self.action != action:
            self._next_ring = False
            if self.action != "guard" or not self.ready:
                self._next_ring = True
                action = "guard"
        else:
            self._next_ring = False
        if action != self.action:
            self._plan(action)

        self._fraction = min(1., self._fraction + 1. / self._ticks)
        if action == "escort" and self._fraction >= 1.:
            # Keep the escort visible when the reference vessel is stationary.
            self._rotation += 0.5 * min(p.max_speed for p in sim.platforms) * sim.dt / sim.ring_radius
        radii = self._r0 + self._fraction * (self._r1 - self._r0)
        angles = self._angles + self._fraction * self._delta + self._rotation
        goals = self._center() + radii[:, None] * np.column_stack((np.cos(angles), np.sin(angles)))
        for i, platform in enumerate(sim.platforms):
            platform.role = action
            platform.assigned_threat_id = None
            sim._move_platform_safely(i, goals[i], include_repulsion=True,
                                      feedforward_velocity=(goals[i] - self._previous[i]) / sim.dt)
        self._previous = goals
