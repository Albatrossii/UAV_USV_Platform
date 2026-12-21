"""11-class observation and non-contact formation playback on the virtual fleet clock."""
import numpy as np

from app.adapters.command_escort import CommandEscortAdapter
from app.intent.display_formations import DisplayFormation
from app.intent.trajectory_window import EXPECTED_CLASS, FORMATIONS, WINDOW, TrajectoryService, import_window, paired_rows
from app.navigation.usv_return import NativeReturnPlanner
from app.vendor.intent_20261117 import GBCSSFLA as scene


class TrajectoryScene(scene.EscortGuardSimulator):
    standalone_replay = True

    @property
    def gbsflacs_active(self):
        return False

    def _sync_gbsflacs_environment(self):
        self._sync_GBCSSFLA_environment()

    def _move_own_target(self):
        # The reference ship is the fixed scene anchor during formation startup.
        pass

    def step(self):
        if self.paused:
            return
        if self.startup_state != "active":
            super().step()
            return
        self.frame += 1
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
        self.complete = False
        self.withdrawn = False
        self.action = ""
        super().__init__(run_id, {**config, "targetCount": 2})
        self.version = "double_99"
        self.controller = DisplayFormation(self.sim)
        self.sim.advance_demo = self._advance
        self.sim.escort_only = True
        self._place_tracks()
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
            tracks = (route - origin) * self.scale + self.scene_origin[:2]
            if any(not water.route_clear(a, b) for track in tracks.transpose(1, 0, 2)
                   for a, b in zip(track, track[1:])):
                raise ValueError("INVALID_PAIR_PLACEMENT")
        for task, position in zip(sim.threats, initial):
            task.position[:2] = position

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

    def _advance(self):
        if self.status in ("WAITING", "OBSERVING"):
            self.status = "OBSERVING"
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
                return
            self.result = self.pending_result
            self.pending_result = None
            self.action = FORMATIONS[self.result["class_id"]]
            self.status = "RECOGNIZED"
            if self.mode == "automatic":
                self.stage_index = 1
        if not self.stage_index or self.complete:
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
            token = self.result["stages"][self.stage_index - 1]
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
