"""Headless bridge for the supplied GBCSSFLA + pair-intent replay demo.

The supplied simulator/model remain unchanged. Only observation scheduling,
protocol compatibility and frame metadata live here. This is a dataset replay,
not a live-sensor classifier or the voice-intent service.
"""
from contextlib import redirect_stdout
import sys

import numpy as np

from app.adapters.command_escort import CommandEscortAdapter
from app.intent.enemy_pair import PairIntentRecognizer, RESPONSE_ACTIONS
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

    def configure_observation(self, recognizer, rows, automatic, standalone_replay):
        self.recognizer = recognizer
        self.input_rows = rows
        self.automatic_response = automatic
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
        offset = replay["enemy"][0] - replay["enemy"][1]
        enemy = replay["enemy"][1:].copy()
        own = replay["own"][1:].copy()
        times = replay["time"][1:] - replay["entry_duration"]
        # Same fixed transform and peripheral observation window as the
        # supplied visualizer. Interpolate by simulation time rather than
        # teleporting between CSV samples on a GUI timer.
        observed = enemy[:length] + offset[None, :, :]
        bridge = max(float(np.linalg.norm(offset, axis=1).max())
                     / self.enemy_approach_speed, self.dt)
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
            self.replay["elapsed"] = min(float(self.observation_times[-1]),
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
        self.intent_settings = settings
        self.recognizer = PairIntentRecognizer()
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
        self.sim.configure_observation(self.recognizer, self.input_rows,
                                       self.intent_settings.get("mode", "manual") == "automatic",
                                       self.config.get("standaloneVirtualSimulation") is True)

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
        angles = [0, *(sign * angle for angle in range(5, 180, 5) for sign in (1, -1)), 180]
        for angle in angles:
            theta = np.deg2rad(angle)
            c, s = np.cos(theta), np.sin(theta)
            rotation = np.array([[c, -s], [s, c]])
            enemy = (replay["enemy"] - center) @ rotation.T
            own = (replay["own"] - center) @ rotation.T
            tracks = [*enemy.transpose(1, 0, 2), own]
            scene_tracks = [(track * self.scale + self.scene_origin[:2]).tolist() for track in tracks]
            if not all(water.route_clear(start, end) for track in scene_tracks
                       for start, end in zip(track, track[1:])):
                continue
            replay["enemy"] = enemy + center
            replay["own"] = own + center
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

    def step(self):
        # The supplied desktop simulator prints capture diagnostics. stdout
        # belongs exclusively to the runner's JSON protocol.
        with redirect_stdout(sys.stderr):
            frame = super().step()
        sim = self.sim
        length = self.recognizer.config.window_length
        result = sim.inference_result
        strike_stage = sim.strike_response_stage
        if strike_stage == "CAPTURING" and sim.capture_success:
            strike_stage = "CAPTURE_COMPLETE"
        # The desktop replay internally uses escort_only to suppress tactical
        # action while awaiting recognition/operator input. Its generic
        # "manual withdrawal" phase would misdescribe this waiting state.
        if sim.observation_status == "RECOGNIZED" and sim.escort_only and not sim.manual_override:
            if sim.pending_action:
                frame.phase = f"编队意图：{result['intentName']} · 等待目标进入感知范围"
            elif sim.automatic_response:
                frame.phase = f"编队意图：{result['intentName']} · 护航监视"
            else:
                frame.phase = f"编队意图：{result['intentName']} · 等待手动处置"
        frame.metrics["enemyIntent"] = {
            "enabled": True, "source": "DATASET_REPLAY",
            "modelVersion": "double-usv-45d-transformer-20261117",
            "algorithmVersion": self.version, "sessionId": self.session_id,
            "mode": self.intent_settings.get("mode", "manual"),
            "scenario": self.intent_settings.get("scenario", "random"),
            "status": sim.observation_status, "observedFrames": sim.observed_frames,
            "windowLength": length, "progress": round(sim.observed_frames / length * 100),
            "targetCodes": ["THREAT-001", "THREAT-002"],
            "responseAction": (
                "guard" if strike_stage in {"WAITING_FOR_GUARD", "GUARDING"}
                else RESPONSE_ACTIONS.get(result.get("intent"), "")
            ) if sim.automatic_response and not sim.manual_override else "manual",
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
        return frame
