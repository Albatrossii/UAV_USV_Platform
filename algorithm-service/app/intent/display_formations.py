"""Safe visual formation changes for the virtual three-aircraft, three-boat scene."""
from dataclasses import replace
import math

import numpy as np

from app.adapters.command_escort import CommandEscortAdapter
from app.capture.canonical_ring import RingMember, build_canonical_slots, ring_radius
from app.navigation.safety import SceneSafetyFilter


def _angles(xy):
    return np.arctan2(xy[:, 1], xy[:, 0])


def _wrap(angle):
    return (angle + math.pi) % math.tau - math.pi


class DisplayFormation:
    """Move existing simulator platforms only. The adapter owns the replay clock
    and applies its joint hull-clearance filter after each step.
    """

    def __init__(self, sim, scale=CommandEscortAdapter.scale, paired_display_radius=None):
        self.sim = sim
        self.scale = scale
        self._target_gap = SceneSafetyFilter().required_separation("USV", "THREAT_TARGET") / scale + 0.2
        self._paired_display_radius = (sim.guard_arc_radius if paired_display_radius is None
                                       else paired_display_radius)
        self.action = None
        self._next_ring = False
        self._paired_ring_display = False

    @property
    def animation_finished(self):
        return (self.action is not None and not self._next_ring
                and (self.action == "hold" or self._fraction >= 1.))

    @property
    def ready(self):
        # Always evaluate the executed poses, including the last safety corrections.
        return self.animation_finished and all(
            math.dist(p.position, p.goal) <= 0.15 for p in self.sim.platforms
        )

    def _midpoint(self):
        return (self.sim.threats[0].position[:2] + self.sim.threats[1].position[:2]) / 2

    def _center(self):
        if self._paired_ring_display and self.action == "converge":
            markers = np.array([task.position[:2] for task in self.sim.threats])
            return markers[self._guard_display_groups]
        return self._midpoint() if self.action == "converge" else self.sim.own_position[:2]

    def _targets(self, positions, follow_virtual_reference=False):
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

        if self.action == "guard" and follow_virtual_reference:
            # Two three-slot visual arcs for the authored two-track replay.
            # The slots follow the display markers independently, while the
            # existing angular order keeps the fleet's animation continuous.
            self._guard_display_axes = _angles(np.array([
                task.position[:2] - own for task in sim.threats]))
            half_angle = min(sim.guard_arc_half_angle, math.radians(24))
            angles = self._guard_display_axes[:, None] + np.array([-half_angle, 0., half_angle])
            angles = angles.ravel()
            slots = own + self._paired_display_radius * np.column_stack((np.cos(angles), np.sin(angles)))
            heading = math.atan2(sim.forward[1], sim.forward[0])
            order = np.argsort(_wrap(_angles(positions - own) - heading))
            slot_order = np.argsort(_wrap(angles - heading))
            self._guard_display_groups = np.empty(len(positions), dtype=int)
            self._guard_display_groups[order] = slot_order // 3
            goals = np.empty_like(positions)
            goals[order] = slots[slot_order]
            return goals

        if self.action == "converge" and self._paired_ring_display:
            # Finish the authored two-track illustration with two separate
            # three-slot visual rings, retaining the previous display groups.
            goals = np.empty_like(positions)
            radius = ring_radius(3) / self.scale
            offsets = np.array([-math.tau / 3, 0., math.tau / 3])
            for index, task in enumerate(sim.threats):
                center = task.position[:2]
                members = np.flatnonzero(self._guard_display_groups == index)
                heading = self._guard_display_axes[index]
                order = members[np.argsort(_wrap(_angles(positions[members] - center) - heading))]
                angles = heading + offsets
                goals[order] = center + radius * np.column_stack((np.cos(angles), np.sin(angles)))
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

    def _plan(self, action, follow_virtual_reference=False):
        self.action = action
        self._paired_ring_display = action == "converge" and follow_virtual_reference
        sim = self.sim
        current = np.array([p.position[:2] for p in sim.platforms])
        center = self._center()
        start, end = current - center, self._targets(current, follow_virtual_reference) - center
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

    def step(self, action, *, allow_display_transition=False, follow_virtual_reference=False):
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
            if self.action != "guard" or (not self.ready and not allow_display_transition):
                self._next_ring = True
                action = "guard"
        else:
            self._next_ring = False
        if action != self.action:
            self._plan(action, follow_virtual_reference)

        self._fraction = min(1., self._fraction + 1. / self._ticks)
        if action == "escort" and self._fraction >= 1.:
            # Keep the escort visible when the reference vessel is stationary.
            self._rotation += 0.5 * min(p.max_speed for p in sim.platforms) * sim.dt / sim.ring_radius
        elif action == "guard" and follow_virtual_reference:
            # Retain each three-slot illustration and rotate it with its own
            # display marker. Keep its last angle if the marker coincides
            # with the reference ship.
            references = np.array([task.position[:2] - self._center() for task in sim.threats])
            valid = np.linalg.norm(references, axis=1) > 1e-8
            rotation = _wrap(_angles(references) - self._guard_display_axes)
            groups = self._guard_display_groups
            self._rotation = np.where(valid[groups], rotation[groups], self._rotation)
        radii = self._r0 + self._fraction * (self._r1 - self._r0)
        angles = self._angles + self._fraction * self._delta + self._rotation
        goals = self._center() + radii[:, None] * np.column_stack((np.cos(angles), np.sin(angles)))
        for i, platform in enumerate(sim.platforms):
            platform.role = action
            platform.assigned_threat_id = None
            sim._move_platform_safely(i, goals[i], include_repulsion=True,
                                      feedforward_velocity=(goals[i] - self._previous[i]) / sim.dt)
        self._previous = goals
