"""11-class observation and non-contact formation playback on the virtual fleet clock."""
import math

import numpy as np

from app.adapters.command_escort import CommandEscortAdapter
from app.intent.display_formations import DisplayFormation
from app.intent.trajectory_window import EXPECTED_CLASS, FORMATIONS, WINDOW, TrajectoryService, import_window, paired_rows
from app.navigation.usv_return import NativeReturnPlanner
from app.vendor.intent_20261117 import GBCSSFLA as scene


RANGE_REPLAY_STAGES = ("MODE_CRUISE", "MODE_ARC_FORMATION", "MODE_COOP_CONVERGE")
RANGE_REVEAL_STEPS = 100
RANGE_ESCORT_DISPLAY_STEPS = 96
RANGE_GUARD_DISPLAY_STEPS = 120
# The strike storyboard uses larger decorative rings and a gentler animation pace.
RANGE_REPLAY_RINGS = {"outerM": 210, "innerM": 90}
RANGE_REPLAY_MOTION_FRACTION = .55
RANGE_APPROACH_STAGGER_M = 20.
RANGE_APPROACH_BEND_M = np.array([-18., 24.])
RANGE_LOOP_MOTION_FRACTION = .5
RANGE_LOOP_SPAN_M = 24.


class TrajectoryScene(scene.EscortGuardSimulator):
    standalone_replay = True

    @property
    def gbsflacs_active(self):
        return False

    def _sync_gbsflacs_environment(self):
        self._sync_GBCSSFLA_environment()

    def _move_own_target(self):
        advance = getattr(self, "advance_reference_display", None)
        if advance is not None:
            advance()

    def step(self):
        if self.paused:
            return
        if self.startup_state != "active":
            super().step()
            return
        self.frame += 1
        self._move_own_target()
        self.advance_demo()
        self._sync_GBCSSFLA_environment()


class TrajectoryEscortAdapter(CommandEscortAdapter):
    """Only emits virtual poses. The source samples stay in their original coordinate system."""

    def __init__(self, run_id, config):
        opts = config["enemyIntent"]
        if (config.get("standaloneVirtualSimulation") is not True
                or config.get("algorithmCommandProfile") != "escort-20261027"
                or config.get("threatCount", 2) != 2):
            raise ValueError("VIRTUAL_PAIR_REQUIRED")
        self.mode = opts.get("mode", "manual")
        self.source = opts.get("trajectorySource", "preset")
        self.scenario = opts.get("scenario", "random")
        if self.mode not in ("manual", "automatic") or self.source not in ("preset", "sensor"):
            raise ValueError("INVALID_INTENT_CONFIG")
        self.service = TrajectoryService()
        self.file_name = None
        self.rows = []
        if self.source == "sensor":
            self.session_id = "sensor"
        elif "importedTrajectory" in opts:
            self.file_name, self.rows = import_window(opts["importedTrajectory"])
            self.session_id = "imported"
        else:
            self.session_id, self.rows = self.service.preset(
                self.scenario, opts.get("excludedSessionIds", []), config.get("seed"))
        # Only the dedicated preset's virtual display track has the range-circle
        # storyboard. Imported and simulated sensor windows retain their own playback.
        self.range_replay = (self.source == "preset" and self.scenario == "PRESET_09"
                             and self.session_id == "PRESET_09")
        reference = opts.get("referenceRings", RANGE_REPLAY_RINGS if self.range_replay
                             else {"outerM": 168, "innerM": 32})
        if not isinstance(reference, dict):
            raise ValueError("INVALID_REFERENCE_RINGS")
        outer, inner = reference.get("outerM"), reference.get("innerM")
        if (type(outer) not in (int, float) or type(inner) not in (int, float)
                or not math.isfinite(outer) or not math.isfinite(inner)
                or not 1 <= inner < outer <= 1000):
            raise ValueError("INVALID_REFERENCE_RINGS")
        self.reference_rings = {"outerM": outer, "innerM": inner}
        # Preserve source samples independently of scene alignment and playback.
        self.source_window = tuple(row.copy() for row in self.rows[:2 * WINDOW])
        self.status = "WAITING"
        self.error = ""
        self.observations = []
        self.result = {}
        self.pending_result = None
        self.classification_ticks = 0
        self.sample_due = False
        self.tick = 0
        self.stage_index = 0
        self.stage_ticks = 0
        self.range_guard_displayed = False
        self.range_guard_display_ticks = 0
        self.range_final_formation_ready = None
        self.range_approach_distance = 0.
        self.reference_motion_ticks = 0
        self.range_targets_revealed = False
        self.range_intro_complete = False
        self.complete = False
        self.withdrawn = False
        self.action = ""
        super().__init__(run_id, {**config, "targetCount": 2})
        self.version = "double_99"
        display_radius = None
        if self.range_replay:
            display_radius = self.sim.guard_arc_radius
            clearance = self.safety.required_separation("USV", "THREAT_TARGET") + 2.
            if self.reference_rings["innerM"] <= display_radius * self.scale + clearance:
                # In a narrower decorative scene, keep the paired display arcs
                # beyond the marker animation's guard-stage interval. Otherwise
                # a model on the axis can hold the marker at a safety boundary.
                display_radius = (self.reference_rings["outerM"] + clearance) / self.scale
        self.controller = DisplayFormation(self.sim, paired_display_radius=display_radius)
        self.sim.advance_demo = self._advance
        self.sim.escort_only = True
        self._place_tracks()
        if self.range_replay:
            self.range_water = NativeReturnPlanner(self.config) if self.berth_layout else None
            self.sim.advance_reference_display = self._advance_reference_display
        self._clearance_satisfied = self._has_clearance(self._scene_bodies())
        if not self._clearance_satisfied:
            raise ValueError("INVALID_PAIR_PLACEMENT")

    def create_simulator(self, count):
        return TrajectoryScene(seed=int(self.config.get("seed", 42)), target_count=count)

    def _place_tracks(self):
        sim = self.sim
        origin, forward = self.native_origin[:2], sim.forward
        side = np.array([-forward[1], forward[0]])
        if self.source == "sensor":
            # Live synthetic sensors follow the simulator's own two moving targets.
            initial = np.array([origin + 11.5 * forward + sign * 1.6 * side for sign in (-1, 1)])
            route = np.array([initial, origin + (initial - origin) * .65])
            self.sample_ticks = np.arange(WINDOW) * 4
        elif self.range_replay:
            route = self._range_storyboard(origin, forward, side)
            initial = self.range_entry_start
        else:
            # A common rotation, scale and translation keeps the recorded shape and
            # the end of the window in open water ahead of the protected ship.
            raw = np.array([[r["pos_x"], r["pos_y"]] for r in self.rows[:2 * WINDOW]], float)
            raw = raw.reshape(WINDOW, 2, 2)
            times = np.array([r["timestamp"] for r in self.rows[:2 * WINDOW:2]], float)
            relative = raw - raw[-1].mean(axis=0)
            axis = relative[0].mean(axis=0)
            length = np.linalg.norm(axis)
            axis = axis / length if length > 1e-8 else np.array([1., 0.])
            rotation = np.stack((axis, [-axis[1], axis[0]])).T @ np.stack((forward, side))
            gap = np.linalg.norm(raw[-1, 0] - raw[-1, 1])
            factor = min(2.5 / max(gap, 1e-6), 7. / max(np.linalg.norm(relative, axis=2).max(), 1e-6))
            path = relative @ rotation * factor
            # Reserve rendered hull space even when two recorded points coincide.
            separation = self.safety.required_separation("THREAT_TARGET", "THREAT_TARGET") / self.scale + .08
            normal = side
            for pair in path:
                delta = pair[1] - pair[0]
                distance = np.linalg.norm(delta)
                if distance > 1e-8:
                    normal = delta / distance
                if distance < separation:
                    pair[:] = pair.mean(axis=0) + np.array([-normal, normal]) * separation / 2
            ahead = max(8.5, 6.3 - float((path @ forward).min()))
            route = origin + ahead * forward + path
            initial = route[0]
            self.path = route
            # At most one source timestamp per observation, with bounded motion
            # between samples. Only playback time is stretched, never model time.
            travel = np.linalg.norm(np.diff(route, axis=0), axis=2).max(axis=1)
            steps = np.ceil(np.maximum(travel / (sim.enemy_approach_speed * sim.dt), np.diff(times) * 10))
            if not np.isfinite(steps).all() or (steps > 1e7).any():
                raise ValueError("INVALID_WINDOW")
            self.sample_ticks = np.r_[0, np.cumsum(np.maximum(steps, 1).astype(int))]
        if self.berth_layout:
            water = NativeReturnPlanner(self.config)
            display_route = (np.concatenate((self.range_entry_start[None], route, self.range_approach_paths[1:]))
                             if self.range_replay else route)
            tracks = (display_route - origin) * self.scale + self.scene_origin[:2]
            if any(not water.route_clear(a, b) for track in tracks.transpose(1, 0, 2)
                   for a, b in zip(track, track[1:])):
                raise ValueError("INVALID_PAIR_PLACEMENT")
        for task, position in zip(sim.threats, initial):
            task.position[:2] = position

    def _range_storyboard(self, origin, forward, side):
        # Fixed display curves with different starting distances and bends.
        # The underlying observation samples remain unchanged.
        directions = np.array([forward - side, forward + side]) / math.sqrt(2.)
        lateral_axes = np.column_stack((-directions[:, 1], directions[:, 0]))
        display_step = self._range_animation_step()
        end_radius = self.reference_rings["outerM"] / self.scale + display_step * RANGE_ESCORT_DISPLAY_STEPS + .5
        end_radii = end_radius + np.array([0., RANGE_APPROACH_STAGGER_M / self.scale])
        start_radii = end_radii + 1.5
        self.range_entry_start = origin + (start_radii + 1.5)[:, None] * directions
        radii = np.linspace(start_radii, end_radii, WINDOW)
        progress = np.linspace(0., 1., WINDOW)[:, None]
        bends = .25 * RANGE_APPROACH_BEND_M / self.scale * np.sin(math.pi * progress) ** 2
        route = origin + radii[:, :, None] * directions + bends[:, :, None] * lateral_axes
        route[[0, -1]] = origin + radii[[0, -1], :, None] * directions
        self.path = route
        times = np.array([row["timestamp"] for row in self.source_window[::2]], float)
        travel = np.linalg.norm(np.diff(route, axis=0), axis=2).max(axis=1)
        steps = np.ceil(np.maximum(travel / display_step, np.diff(times) * 10))
        if not np.isfinite(steps).all() or (steps > 1e7).any():
            raise ValueError("INVALID_WINDOW")
        self.sample_ticks = np.r_[0, np.cumsum(np.maximum(steps, 1).astype(int))]
        clearance = self.safety.required_separation("ESCORT_TARGET", "THREAT_TARGET") + 1.
        inner = self.reference_rings["innerM"]
        if inner <= clearance:
            raise ValueError("REFERENCE_RING_TOO_SMALL_FOR_DISPLAY")
        radius = (inner + clearance) / 2
        self.range_endpoint = origin + radius / self.scale * directions
        progress = np.linspace(0., 1., 129)[:, None]
        bends = RANGE_APPROACH_BEND_M / self.scale * np.sin(math.pi * progress) ** 2
        approach = route[-1][None] + progress[:, :, None] * (self.range_endpoint - route[-1])[None]
        self.range_approach_paths = approach + bends[:, :, None] * lateral_axes
        self.range_approach_paths[[0, -1]] = np.array([route[-1], self.range_endpoint])
        self.range_approach_distances = np.vstack((np.zeros(2), np.cumsum(
            np.linalg.norm(np.diff(self.range_approach_paths, axis=0), axis=2), axis=0)))
        self.range_loop_paths, self.range_loop_distances = self._range_loop_curves()
        return route

    def _range_animation_step(self):
        return self.sim.enemy_approach_speed * self.sim.dt * RANGE_REPLAY_MOTION_FRACTION

    def _advance_reference_display(self):
        # A slow translation of the finite virtual storyboard, along its initial
        # scene axis. Every displayed track uses the same moving reference offset.
        if self.complete or self.status in {"CANCELLED", "ERROR"}:
            return
        self.reference_motion_ticks += 1
        sim = self.sim
        distance = float(np.linalg.norm(sim.own_position[:2] - self.native_origin[:2]))
        remaining = max(0., 120. / self.scale - distance)
        shift = sim.forward * min(remaining, sim.cruise_speed * sim.dt * .25)
        if self.range_water:
            for position in (sim.own_position, *(task.position for task in sim.threats)):
                start = self.to_scene(position)[:2]
                end = start + shift * self.scale
                if not self.range_water.route_clear(start, end):
                    return
        sim.own_position[:2] += shift
        for task in sim.threats:
            task.position[:2] += shift
        if not self.range_targets_revealed:
            self.range_targets_revealed = self.reference_motion_ticks >= RANGE_REVEAL_STEPS
            return
        if not self.range_intro_complete:
            current = np.array([task.position[:2] for task in sim.threats])
            delta = self.path[0] + self._reference_offset() - current
            distance = float(np.linalg.norm(delta, axis=1).max())
            step = self._range_animation_step() * .22
            fraction = min(1., step / distance) if distance > 1e-8 else 1.
            for task, point in zip(sim.threats, current + fraction * delta):
                task.position[:2] = point
            self.range_intro_complete = fraction >= 1.

    def _reference_offset(self):
        return self.sim.own_position[:2] - self.native_origin[:2]

    def _observe_motion(self):
        index = len(self.observations) // 2
        if self.source == "sensor":
            for task in self.sim.threats:
                self.sim._move_enemy(task)
        else:
            begin = max(0, index - 1)
            duration = max(1, self.sample_ticks[index] - self.sample_ticks[begin])
            ratio = (self.tick - self.sample_ticks[begin]) / duration
            points = self.path[begin] + ratio * (self.path[index] - self.path[begin])
            if self.range_replay:
                points += self._reference_offset()
            for task, point in zip(self.sim.threats, points):
                task.position[:2] = point
        self.sample_due = self.tick >= self.sample_ticks[index]
        self.tick += 1

    def _record(self, frame):
        # Sample after the common collision/velocity correction. Sensor mode reads
        # exactly the virtual target positions published for this simulation tick.
        self.sample_due = False
        index = len(self.observations) // 2
        if self.source == "sensor":
            own, a, b = frame.targets
            pair = paired_rows(index, (self.tick - 1) / 10, [(a.x, a.y), (b.x, b.y)], (own.x, own.y))
        else:
            pair = self.source_window[2 * index:2 * index + 2]
        self.observations.extend(pair)
        if index + 1 == WINDOW:
            self.status = "CLASSIFYING"

    def _range_display_active(self):
        return self.range_replay and self.result.get("class_id") == "CLASS_09"

    def _range_loop_curves(self):
        # Fixed asymmetric display curves with a concave bend in each loop.
        # Pre-sample them so playback can advance by arc length rather than
        # moving faster where the curve parameter stretches.
        track = self.path[-1] - self.range_endpoint
        lengths = np.linalg.norm(track, axis=1)
        spans = np.minimum(lengths, RANGE_LOOP_SPAN_M / self.scale)
        axes = track / lengths[:, None]
        lateral_axes = np.column_stack((-axes[:, 1], axes[:, 0]))
        phase = np.linspace(0., math.tau, 513)[:, None]
        sine, cosine = np.sin(phase), np.cos(phase)
        second_harmonic = np.sin(2. * phase)
        lengthwise = spans * .5 * (1. - cosine) * (
            1. + np.array([.48, -.38]) * sine + np.array([.38, -.34]) * second_harmonic)
        sideways = spans * np.array([.50, .45]) * sine * (
            1. + .30 * cosine + np.array([.26, -.24]) * second_harmonic)
        paths = (self.range_endpoint[None] + lengthwise[:, :, None] * axes[None]
                 + sideways[:, :, None] * lateral_axes[None])
        paths[-1] = paths[0]
        distances = np.vstack((np.zeros(2), np.cumsum(np.linalg.norm(np.diff(paths, axis=0), axis=2), axis=0)))
        return paths, distances

    def _range_loop_periods(self, step):
        lengths = self.range_loop_distances[-1]
        return np.maximum(2, np.ceil(lengths * np.array([1.10, 1.25]) / step).astype(int))

    def _range_loop_goal(self, step):
        periods = self._range_loop_periods(step)
        progress = (self.stage_ticks % periods) / periods
        # A small periodic speed variation, within the display motion budget.
        distances = self.range_loop_distances[-1] * (progress + .08 * np.sin(math.tau * progress) / math.tau)
        return np.array([
            [np.interp(distance, self.range_loop_distances[:, index], self.range_loop_paths[:, index, axis])
             for axis in range(2)]
            for index, distance in enumerate(distances)
        ])

    def _advance_range_display(self):
        # This is a fixed animation clip for virtual models, not a navigation command.
        if (self.stage_index == 2 and self.controller.action == "guard"
                and self.controller.animation_finished and self._clearance_satisfied):
            self.range_guard_displayed = True
            self.range_guard_display_ticks += 1
        step = self._range_animation_step()
        if self.stage_index == 3:
            step *= RANGE_LOOP_MOTION_FRACTION
            target = self._range_loop_goal(step)
        else:
            self.range_approach_distance += step
            target = np.array([
                [np.interp(self.range_approach_distance, self.range_approach_distances[:, index],
                           self.range_approach_paths[:, index, axis]) for axis in range(2)]
                for index in range(2)
            ])
        current = np.array([task.position[:2] for task in self.sim.threats])
        delta = target + self._reference_offset() - current
        distance = float(np.linalg.norm(delta, axis=1).max())
        if distance > 1e-8:
            fraction = min(1., step / distance)
            for task, point in zip(self.sim.threats, current + fraction * delta):
                task.position[:2] = point
        self.controller.step(("escort", "guard", "converge")[self.stage_index - 1],
                             allow_display_transition=self.range_guard_displayed,
                             follow_virtual_reference=self.stage_index in (2, 3))
        self.stage_ticks += 1

    def _display_stages(self):
        return list(RANGE_REPLAY_STAGES) if self._range_display_active() else self.result.get("stages", [])

    def _advance(self):
        if self.status in ("WAITING", "OBSERVING"):
            if self.range_replay and not self.range_intro_complete:
                self.controller.step("escort")
                return
            self.status = "OBSERVING"
            if self.range_replay:
                self.controller.step("escort")
            self._observe_motion()
            return
        if self.status == "CLASSIFYING":
            if self.pending_result is None:
                try:
                    self.pending_result = self.service.classify(self.observations)
                except (ValueError, RuntimeError) as error:
                    self.status, self.error = "ERROR", str(error)
                    return
            # Keep step 3 visible across batched WebGL updates, even at 8x.
            # Only the simulation clock advances this transition.
            self.classification_ticks += 1
            if self.classification_ticks < 32:
                if self.range_replay:
                    self.controller.step("escort")
                return
            self.result = self.pending_result
            self.pending_result = None
            self.action = FORMATIONS[self.result["class_id"]]
            self.status = "RECOGNIZED"
            if self.mode == "automatic":
                self.stage_index = 1
        if not self.stage_index:
            if self.range_replay and self.status == "RECOGNIZED":
                self.controller.step("escort")
            return
        if self.complete:
            if self._range_display_active() and self.controller.action != "hold":
                self.controller.step("hold")
            return
        if self._range_display_active():
            self._advance_range_display()
            return
        token = self.result["stages"][self.stage_index - 1]
        # Stage 2 uses the class-specific formation even for observation/avoidance
        # tokens. The final token determines whether to hold or resume escort.
        if self.stage_index == 2:
            motion = self.action
        elif token == "MODE_ARC_FORMATION":
            motion = "guard"
        elif token in ("MODE_HOLD_FORMATION", "MODE_SHOW_RESULT"):
            motion = "hold"
        else:
            motion = "escort"
        self.controller.step(motion)
        self.stage_ticks += 1

    def confirm_response(self):
        if self.mode == "manual" and self.status == "RECOGNIZED" and not self.withdrawn and not self.stage_index:
            self.stage_index = 1

    def preset_definition(self, preset_id, profile):
        if preset_id != 0 and not (type(preset_id) is int and 21 <= preset_id <= 30):
            raise ValueError("PRESET_REJECTED")
        return super().preset_definition(preset_id, profile)

    def execute_preset(self, preset_id, profile):
        if preset_id != 0:
            return super().execute_preset(preset_id, profile)
        self.preset_definition(preset_id, profile)
        self.withdrawn = True
        self.stage_index = 0
        self.complete = False
        self.status = "CANCELLED"
        self.last_command = 0

    def _publish(self, frame):
        label = self.service.label
        status_key = {"WAITING": "forming", "OBSERVING": "observing", "CLASSIFYING": "classifying",
                      "ERROR": "model_error", "CANCELLED": "response_cancelled"}.get(self.status)
        if self.status == "RECOGNIZED":
            status_key = "response_done" if self.complete else (
                "response_running" if self.stage_index else "waiting_response")
        status_name = label(status_key)
        count = len(self.observations) // 2
        info = {
            "enabled": True, "model": self.version, "modelVersion": self.version,
            "source": "SIMULATED_SENSOR" if self.source == "sensor" else (
                "IMPORTED_REPLAY" if self.file_name else "DATASET_REPLAY"),
            "sessionId": self.session_id, "scenario": self.scenario, "mode": self.mode,
            "trajectorySource": self.source, "synthetic": self.service.synthetic,
            "status": self.status, "statusName": status_name,
            "observedFrames": count, "windowLength": WINDOW, "progress": round(count * 100 / WINDOW),
            "targetCodes": ["THREAT-001", "THREAT-002"], "error": self.error,
            "operatorOverride": self.withdrawn, "stageIndex": self.stage_index,
            "responseAction": self.action, "responseActive": bool(self.stage_index),
            "responseComplete": self.complete, "replayEnded": count == WINDOW,
            **self.result,
        }
        if self.range_replay:
            if not self.range_targets_revealed:
                for target in frame.targets[1:]:
                    target.visible = False
                frame.metrics["visibleThreatCount"] = 0
            own = frame.targets[0]
            distance = min(math.hypot(target.x - own.x, target.y - own.y)
                           for target in frame.targets[1:])
            info.update(referenceRings=self.reference_rings, rangeReplay=True,
                        referenceDistanceM=distance, referenceMotionTicks=self.reference_motion_ticks,
                        replayTargetsVisible=self.range_targets_revealed)
        if self._range_display_active():
            info.update(stages=self._display_stages(), classifiedStages=self.result["stages"])
            if self.stage_index == 2:
                info["guardFormationReady"] = self.controller.ready
            if self.stage_index == 3:
                info["continuousDisplay"] = True
            if self.range_final_formation_ready is not None:
                info["finalFormationReady"] = self.range_final_formation_ready
        if self.session_id in EXPECTED_CLASS:
            info["expected_class_id"] = EXPECTED_CLASS[self.session_id]
            if self.result:
                info["matchesPreset"] = self.result["class_id"] == info["expected_class_id"]
        if self.file_name:
            info.update(fileName=self.file_name, replayedFrames=count, totalReplayFrames=WINDOW)
        if self.result:
            key = self.result["class_id"]
            info.update(intent=key, intentName=label(key, "class_display_zh"),
                        responseName=label("formation_" + self.action))
        if self.stage_index:
            token = self._display_stages()[self.stage_index - 1]
            info.update(stage=token, stageName=label(token, "stage_display_zh"))
        frame.phase = status_name
        if self.status == "OBSERVING":
            frame.phase += f" {count}/{WINDOW}"
        elif self.stage_index:
            frame.phase += f" · {info['responseName']} · {self.stage_index}/3 {info['stageName']}"
        frame.metrics.update(enemyIntent=info, algorithmMessage=frame.phase,
                             algorithmMode=(self.controller.action or "escort").upper())

    def step(self):
        frame = super().step()
        if self.sample_due:
            self._record(frame)
        self._publish(frame)
        if self._range_display_active():
            self._advance_range_stage(frame)
            return frame
        # Advance only after publishing a final, physically settled frame for
        # this stage. A paused run cannot use wall time to skip a formation.
        if (self.stage_index and not self.complete and self.mission_active and not self.unavailable
                and self.stage_ticks >= 48 and self.controller.ready and self._clearance_satisfied):
            if self.stage_index == 3:
                self.complete = True
            else:
                self.stage_index += 1
                self.stage_ticks = 0
        return frame

    def _advance_range_stage(self, frame):
        if not self.stage_index or self.complete or not self.mission_active or self.unavailable:
            return
        if not self._clearance_satisfied:
            return
        # Read only the published positions of the preset's virtual scene.
        distance = frame.metrics["enemyIntent"]["referenceDistanceM"]
        if self.stage_index == 1 and distance <= self.reference_rings["outerM"]:
            self.stage_index = 2
            self.stage_ticks = 0
        elif (self.stage_index == 2 and distance <= self.reference_rings["innerM"]
              and self.range_guard_display_ticks >= RANGE_GUARD_DISPLAY_STEPS):
            self.stage_index = 3
            self.stage_ticks = 0
        elif (self.stage_index == 3 and self.stage_ticks >= 48
              and self.controller.action == "converge" and self.controller.animation_finished):
            # Readiness describes the rendered pose; the repeating display
            # stays active until the operator stops or withdraws it.
            self.range_final_formation_ready = self.controller.ready
