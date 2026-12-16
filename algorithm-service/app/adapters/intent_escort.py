"""Headless bridge for the supplied GBCSSFLA + pair-intent replay demo.

The supplied simulator and model remain unchanged. This adapter schedules
observations and prepares animation keyframes for the dataset replay.
"""
from contextlib import redirect_stdout
import math
import sys

import numpy as np

from app.adapters.command_escort import CommandEscortAdapter
from app.intent.enemy_pair import PairIntentRecognizer, RESPONSE_ACTIONS
from app.navigation.safety import SceneSafetyFilter
from app.navigation.usv_return import NativeReturnPlanner
from app.vendor.intent_20261117 import GBCSSFLA as source


class IntentSceneSimulator(source.build_simulator(source)):
    @property
    def gbsflacs_active(self):
        return self.GBCSSFLA_active

    def _sync_gbsflacs_environment(self):
        return self._sync_GBCSSFLA_environment()

    def start_gbsflacs_capture(self):
        return self.start_GBCSSFLA_capture()

    def _update_GBCSSFLA_capture_state(self, *args, **kwargs):
        if not self.scene_safety_hook():
            return False
        return super()._update_GBCSSFLA_capture_state(*args, **kwargs)

    def configure_observation(self, recognizer, rows, automatic, standalone_replay, imported=False):
        self.recognizer = recognizer
        self.input_rows = rows
        self.automatic_response = automatic
        self.imported_replay = imported
        self.observed_frames = 0
        self.observation_status = "WAITING"
        self.manual_override = False
        self.inference_result = {}
        self.inference_error = ""
        self.standalone_replay = standalone_replay
        self.strike_response_stage = ""
        self.strike_capture_error = ""
        self.load_replay(rows, "observing", 0., False)
        replay = self.replay
        length = recognizer.config.window_length
        enemy = replay["enemy"][1:]
        own = replay["own"][1:]
        times = replay["time"][1:] - replay["entry_duration"]
        if imported:
            # Start on the first imported sample, without the preset demo's entry segment.
            replay["enemy"], replay["own"], replay["time"] = enemy.copy(), own.copy(), times
        else:
            offset = replay["enemy"][0] - enemy[0]
            # Interpolate the display track in simulation time. The recognizer
            # continues to read the original samples from input_rows.
            observed = enemy[:length] + offset[None, :, :]
            bridge = max(float(np.linalg.norm(offset, axis=1).max())
                         / self.enemy_approach_speed, self.dt)
            if standalone_replay:
                # Some recordings open with long holds. Spread the existing entry
                # translation across the observation window and the remaining bridge.
                # Reserve time for the faster boat's recorded motion each interval
                # so the shared translation preserves spacing and the speed limit.
                distances = np.linalg.norm(np.diff(observed, axis=0), axis=2)
                reserved = distances.max(axis=1) / self.enemy_approach_speed
                spare = np.maximum(0., np.diff(times[:length]) - reserved)
                progress = np.cumsum(spare) / (bridge + spare.sum())
                observed[1:] -= progress[:, None, None] * offset
            replay["enemy"] = np.concatenate([observed, enemy[length - 1:]])
            replay["own"] = np.concatenate([own[:length], own[length - 1:]])
            replay["time"] = np.r_[times[:length], times[length - 1:] + bridge]
        self.observation_times = times[:length].copy()
        replay["elapsed"] = 0.
        self.phase = "待编队护航 · 双敌艇意图观测"

    def step(self):
        if (self.observation_status in {"WAITING", "OBSERVING"}
                and self.startup_state == "active" and not self.paused):
            self.escort_only = True
            self.observation_status = "OBSERVING"
            self.frame += 1
            # Imported samples advance one at a time. Presets use the continuous replay clock.
            limit = self.observed_frames if self.imported_replay else -1
            self.replay["elapsed"] = min(float(self.observation_times[limit]),
                                         self.replay["elapsed"] + self.dt)
            for task in self.threats:
                self._move_enemy(task)
            self._move_own_target()
            self.observed_frames = min(self.recognizer.config.window_length, int(
                np.searchsorted(self.observation_times, self.replay["elapsed"], side="right")))
            self.phase = f"双敌艇意图观测 {self.observed_frames}/{self.recognizer.config.window_length} 帧"
            self._sync_GBCSSFLA_environment()
            if self.replay["elapsed"] >= self.observation_times[-1]:
                try:
                    self.inference_result = self.recognizer.classify_window(self.input_rows)
                    intent = self.inference_result["intent"]
                    self.observation_status = "RECOGNIZED"
                    if not self.imported_replay:
                        self.replay["intent"] = intent
                        self.recognized_intent = intent
                    self.intent_confidence = self.inference_result["confidence"]
                    if self.automatic_response and self.standalone_replay and intent == "strike":
                        self.strike_response_stage = "WAITING_FOR_GUARD"
                        self.pending_action = "guard"
                    elif self.automatic_response:
                        self.pending_action = RESPONSE_ACTIONS[intent]
                    self.phase = f"编队意图：{self.inference_result['intentName']}"
                except (ValueError, RuntimeError) as error:
                    self.observation_status = "ERROR"
                    self.inference_error = str(error)
                    self.pending_action = None
                    self.phase = "意图识别未完成 · 保持护航"
            return
        if self.paused:
            return
        if self.strike_response_stage == "GUARDING" and not self.escort_only:
            # Check the positions after the previous step's scene safety corrections.
            self.strike_capture_error = ""
            if all(self.formation_ready(task.threat_id) for task in self.threats):
                if self.start_GBCSSFLA_capture():
                    self.strike_response_stage = "CAPTURING"
                else:
                    self.strike_capture_error = self.last_message
        super().step()
        if (self.strike_response_stage == "WAITING_FOR_GUARD"
                and self.pending_action is None and not self.escort_only):
            self.strike_response_stage = "GUARDING"


class IntentEscortAdapter(CommandEscortAdapter):
    def __init__(self, run_id, config=None):
        settings = (config or {}).get("enemyIntent", {})
        if settings.get("mode", "manual") not in {"manual", "automatic"}:
            raise ValueError("意图识别处置模式必须是 manual 或 automatic")
        if (config or {}).get("threatCount", 2) != 2:
            raise ValueError("当前意图模型仅支持两艘敌艇")
        if (config or {}).get("algorithmCommandProfile") != "escort-20261027":
            raise ValueError("意图识别需要当前护航飞行准备指令配置")
        if "importedTrajectory" in settings and (config or {}).get("standaloneVirtualSimulation") is not True:
            raise ValueError("外部轨迹仅用于独立虚拟仿真")
        self.intent_settings = settings
        self.recognizer = PairIntentRecognizer()
        self.imported_file_name = None
        if "importedTrajectory" in settings:
            self.imported_file_name, self.input_rows = self.recognizer.import_frames(settings["importedTrajectory"])
            self.session_id = "imported"
        else:
            self.session_id, self.input_rows = self.recognizer.select_session(
                settings.get("scenario", "random"),
                int(config["seed"]) if (config or {}).get("seed") is not None else None,
                settings.get("excludedSessionIds", []))
        super().__init__(run_id, config)
        self.version = "gbcssfla-intent-20261117"
        # Parent scaling preserves physical ship speeds at the Unity boundary.
        # Apply the identical clock stretch to both observation and replay.
        self.sim.replay["time"] *= self.scale / 4.
        self.sim.observation_times *= self.scale / 4.

    def create_simulator(self, count):
        return IntentSceneSimulator(seed=int(self.config.get("seed", 42)), target_count=count)

    def configure_simulator(self):
        imported = self.imported_file_name is not None
        automatic = not imported and self.intent_settings.get("mode", "manual") == "automatic"
        self.sim.configure_observation(self.recognizer, self.input_rows, automatic,
                                       not imported and self.config.get("standaloneVirtualSimulation") is True,
                                       imported=imported)
        self._strike_preset = self.sim.standalone_replay and self.intent_settings.get("scenario") == "strike"
        if self._strike_preset:
            self.sim.replay["enemy"] = self._strike_keyframes(0)

    def _strike_keyframes(self, start):
        """Stage the two models in the recorded escort's local animation space."""
        replay = self.sim.replay
        window = self.recognizer.config.window_length
        times, own = replay["time"], replay["own"]
        boats = replay["enemy"].copy()
        # Keep the clip's distances at the observation, transition and end
        # keys. Each boat has its own axis instead of a shared sideways slide.
        keys = sorted({start, window - 1, window, len(times) - 1})
        offsets = boats[keys] - own[keys, None, :]
        radii = np.linalg.norm(offsets, axis=2)
        for i, radius in enumerate(radii[0]):
            if radius < 1e-8:
                continue
            scale = np.interp(times[start + 1:], times[keys], radii[:, i] / radius)
            boats[start + 1:, i] = own[start + 1:] + scale[:, None] * offsets[0, i]
        return boats

    def _tracks_in_water(self, water, tracks):
        for track in tracks:
            points = ((track - self.native_origin[:2]) * self.scale + self.scene_origin[:2]).tolist()
            if not all(water.route_clear(a, b) for a, b in zip(points, points[1:])):
                return False
        return True

    def _place_shore_encounter(self):
        # Keep the convoy origin and place the selected replay in scene water.
        super()._place_shore_encounter()
        if self.config.get("standaloneVirtualSimulation") is True:
            self._orient_replay_for_scene()
        for index, threat in enumerate(self.sim.threats):
            threat.position[:2] = self.sim.replay["enemy"][0, index]

    def _orient_replay_for_scene(self):
        # Rotate display coordinates together about the convoy start. This
        # preserves relative distances, speeds, timestamps and raw model input.
        replay = self.sim.replay
        water = NativeReturnPlanner(self.config)
        center = self.native_origin[:2]
        imported = self.imported_file_name is not None
        if imported:
            # The water grid's standard USV clearance alone does not cover
            # Unity's larger target models or the surface craft in its preview.
            safety = SceneSafetyFilter()
            kinds = ("THREAT_TARGET", "THREAT_TARGET", "ESCORT_TARGET")
            occupied_surface = [*self.berth_layout.berth_positions,
                                *(self.to_scene(platform.position)[:2]
                                  for platform in self.sim.platforms if platform.kind == "USV")]
        angles = [0, *(sign * angle for angle in range(5, 180, 5) for sign in (1, -1)), 180]
        for angle in angles:
            theta = np.deg2rad(angle)
            c, s = np.cos(theta), np.sin(theta)
            rotation = np.array([[c, -s], [s, c]])
            enemy = (replay["enemy"] - center) @ rotation.T + center
            own = (replay["own"] - center) @ rotation.T + center
            tracks = [*enemy.transpose(1, 0, 2), own]
            if imported:
                starts = [((track[0] - center) * self.scale + self.scene_origin[:2]).tolist() for track in tracks]
                if not all(water.hull_clear(start, safety.radius_for(kind) + safety.clearance_margin)
                           and all(math.dist(start, position) >= safety.required_separation(kind, "USV")
                                   for position in occupied_surface)
                           for kind, start in zip(kinds, starts)):
                    continue
            if not self._tracks_in_water(water, tracks):
                continue
            replay["enemy"] = enemy
            replay["own"] = own
            return
        raise ValueError("所选意图回放轨迹无法放入已验证水域，请选择其他演示轨迹")

    def preset_definition(self, preset_id, profile):
        if self.sim.observation_status == "OBSERVING" and preset_id not in {0, 30}:
            raise ValueError("PRESET_OBSERVATION_BUSY")
        return super().preset_definition(preset_id, profile)

    def execute_preset(self, preset_id, profile):
        with redirect_stdout(sys.stderr):
            super().execute_preset(preset_id, profile)
        if preset_id != 30:
            self.sim.pending_action = None
            self.sim.strike_response_stage = ""
            self.sim.strike_capture_error = ""
            if preset_id == 0 or self.sim.observation_status == "RECOGNIZED":
                self.sim.manual_override = True
        if preset_id == 0 and self.sim.observation_status in {"WAITING", "OBSERVING"}:
            self.sim.observation_status = "CANCELLED"
            self.sim.pending_action = None

    def _present_strike_replay(self, frame, was_observing):
        sim = self.sim
        if not sim.standalone_replay:
            return
        recognized = sim.observation_status == "RECOGNIZED" and sim.inference_result.get("intent") == "strike"
        if not recognized and not (self._strike_preset and sim.observation_status in {"WAITING", "OBSERVING"}):
            return
        if recognized and was_observing and not self._strike_preset:
            # Random clips keep their original first window. Only animate the
            # remaining keys once a result is available, without moving the join.
            join = self.recognizer.config.window_length - 1
            boats = self._strike_keyframes(join)
            if not self.berth_layout or self._tracks_in_water(
                    NativeReturnPlanner(self.config), boats[join:].transpose(1, 0, 2)):
                sim.replay["enemy"] = boats
        # Unity and the inset map share these display headings. Use the
        # final frame positions so the bow stays aligned even when held.
        escort = next(t for t in frame.targets if t.type == "ESCORT_TARGET")
        for boat in frame.targets:
            if boat.type != "THREAT_TARGET":
                continue
            dx, dy = escort.x - boat.x, escort.y - boat.y
            if math.hypot(dx, dy) > 1e-8:
                boat.heading = math.degrees(math.atan2(dy, dx)) % 360

    def step(self):
        was_observing = self.sim.observation_status == "OBSERVING"
        # The supplied desktop simulator prints capture diagnostics. stdout
        # belongs exclusively to the runner's JSON protocol.
        with redirect_stdout(sys.stderr):
            frame = super().step()
        self._present_strike_replay(frame, was_observing)
        sim = self.sim
        length = self.recognizer.config.window_length
        result = sim.inference_result
        imported = self.imported_file_name is not None
        strike_stage = sim.strike_response_stage
        if strike_stage == "CAPTURING" and sim.capture_success:
            strike_stage = "CAPTURE_COMPLETE"
        # The desktop replay internally uses escort_only to suppress tactical
        # action while awaiting recognition/operator input. Its generic
        # "manual withdrawal" phase would misdescribe this waiting state.
        if sim.observation_status == "RECOGNIZED" and sim.escort_only and not sim.manual_override:
            if imported:
                frame.phase = f"编队意图：{result['intentName']} · 外部轨迹回放"
            elif sim.pending_action:
                frame.phase = f"编队意图：{result['intentName']} · 等待目标进入感知范围"
            elif sim.automatic_response:
                frame.phase = f"编队意图：{result['intentName']} · 护航监视"
            else:
                frame.phase = f"编队意图：{result['intentName']} · 等待手动处置"
        frame.metrics["enemyIntent"] = {
            "enabled": True, "source": "IMPORTED_REPLAY" if imported else "DATASET_REPLAY",
            **({"fileName": self.imported_file_name} if imported else {}),
            "modelVersion": "double-usv-45d-transformer-20261117",
            "algorithmVersion": self.version, "sessionId": self.session_id,
            "mode": "manual" if imported else self.intent_settings.get("mode", "manual"),
            "scenario": self.intent_settings.get("scenario", "random"),
            "status": sim.observation_status, "observedFrames": sim.observed_frames,
            "windowLength": length, "progress": round(sim.observed_frames / length * 100),
            "targetCodes": ["THREAT-001", "THREAT-002"],
            "responseAction": (
                "guard" if strike_stage in {"WAITING_FOR_GUARD", "GUARDING"}
                else RESPONSE_ACTIONS.get(result.get("intent"), "")
            ) if sim.automatic_response and not sim.manual_override else "" if imported else "manual",
            "operatorOverride": sim.manual_override,
            "pendingAction": sim.pending_action or "",
            "replayEnded": bool(sim.replay["ended"]),
            "error": sim.inference_error, **result,
        }
        if strike_stage:
            frame.metrics["enemyIntent"].update({
                "responseStage": strike_stage,
                "readyGuardCount": sum(sim.formation_ready(task.threat_id) for task in sim.threats)
                    if strike_stage == "GUARDING" else 0,
                "captureStartError": sim.strike_capture_error,
            })
        if imported:
            replay_time = sim.replay["time"]
            frame.metrics["enemyIntent"].update(
                replayedFrames=0 if sim.observation_status == "WAITING" else int(
                    np.searchsorted(replay_time, sim.replay["elapsed"], side="right")),
                totalReplayFrames=len(replay_time),
            )
        return frame
