from __future__ import annotations

import argparse
import base64
import json
import math
import queue
import re
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))

from app.adapters.command_escort import CommandEscortAdapter
from app.adapters import (
    AdaptiveCaptureAdapter,
    AdaptiveEscortAdapter,
    CaptureAdapter,
    EscortAdapter,
    SingleDeviceControlAdapter,
)


PROTOCOL_VERSION = "algorithm.command.v1"
COMMAND_CACHE_LIMIT = 10000
UUID_PATTERN = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
)
COMMAND_KEYS = {
    "protocolVersion", "runtimeRef", "runtimeGeneration", "kind", "commandId",
    "commandSequence", "expectedStateVersion", "action", "parameters",
}
STATUS_QUERY_KEYS = {
    "protocolVersion", "runtimeRef", "runtimeGeneration", "kind", "queryId", "commandId",
}


@dataclass(frozen=True)
class MalformedProtocolInput:
    detail: str


def command_reader(commands: queue.Queue, input_closed: threading.Event) -> None:
    try:
        for line in sys.stdin:
            try:
                commands.put(json.loads(line))
            except json.JSONDecodeError as error:
                commands.put(MalformedProtocolInput(f"invalid JSON at column {error.colno}"))
    finally:
        # The Java backend owns stdin.  EOF means its owning runtime no longer
        # exists, so the child must not remain as an orphaned preview process.
        input_closed.set()


def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def emit_v1(payload: dict) -> None:
    """Write one protocol event to stdout; diagnostics never share stdout."""
    emit({"protocolVersion": PROTOCOL_VERSION, **payload})


def simulation_playback_rate(config: dict) -> float:
    """Accelerate only an explicitly isolated virtual simulation's wall clock."""
    if config.get("standaloneVirtualSimulation") is not True:
        return 1.0
    rate = config.get("simulationPlaybackRate", 1)
    if isinstance(rate, bool) or not isinstance(rate, (int, float)) or rate not in (1, 2, 4, 8, 16, 32):
        raise ValueError("仿真演示速度仅支持 1、2、4、8、16、32 倍")
    return float(rate)


def simulation_frame_interval(fps: float, config: dict) -> float:
    return 1.0 / (max(1.0, fps) * simulation_playback_rate(config))


def start_escort_for_run(adapter, action: str) -> None:
    base = adapter.base
    if hasattr(base, "start_escort") and (
        action == "START" or getattr(base.sim, "startup_state", None) == "standby"
    ):
        base.start_escort()


def update_simulation_playback(config: dict, command: dict) -> None:
    if config.get("standaloneVirtualSimulation") is not True:
        raise ValueError("仅独立仿真允许调整演示速度")
    rate = simulation_playback_rate({**config, "simulationPlaybackRate": command.get("rate")})
    config["simulationPlaybackRate"] = rate


def confirm_simulation_response(adapter, config, state):
    if state == "RUNNING" and config.get("standaloneVirtualSimulation") is True:
        confirm = getattr(adapter.base, "confirm_response", None)
        if confirm is not None:
            confirm()


def next_runtime_frame(adapter, config: dict) -> dict:
    # Keep every physics/model step intact; only the delay between steps changes.
    frame = _normalize_frame_device_codes(adapter.step().to_dict())
    if config.get("standaloneVirtualSimulation") is True:
        frame.setdefault("metrics", {})["simulationPlaybackRate"] = simulation_playback_rate(config)
    return frame


def _is_uuid(value: object) -> bool:
    return isinstance(value, str) and UUID_PATTERN.fullmatch(value) is not None


def _is_contract_int(value: object, minimum: int) -> bool:
    return (
        isinstance(value, int)
        and not isinstance(value, bool)
        and minimum <= value <= 9007199254740991
    )


def _command_shape_error(command: dict) -> str | None:
    if set(command) != COMMAND_KEYS:
        return "COMMAND fields do not match the v1 schema"
    if command.get("protocolVersion") != PROTOCOL_VERSION:
        return "algorithm.command.v1 is required"
    if not _is_uuid(command.get("commandId")):
        return "commandId must be a lowercase UUID"
    if not _is_contract_int(command.get("commandSequence"), 1):
        return "commandSequence must be a positive integer"
    if not _is_contract_int(command.get("expectedStateVersion"), 0):
        return "expectedStateVersion must be a non-negative integer"
    if command.get("action") not in {"START", "PAUSE", "RESUME", "STOP", "ALGORITHM_PRESET"}:
        return "unsupported action"
    if command.get("action") == "ALGORITHM_PRESET":
        p = command.get("parameters")
        if not isinstance(p, dict) or set(p) != {"presetId", "presetVersion"} or type(p["presetId"]) is not int or not 0 <= p["presetId"] <= 30 or p["presetVersion"] not in {"escort-20261020", "escort-20261027"}:
            return "invalid algorithm preset"
        return None
    if command.get("parameters") != {}:
        return "parameters must be an empty object in P0"
    return None


def _status_query_shape_error(command: dict) -> str | None:
    if set(command) != STATUS_QUERY_KEYS:
        return "STATUS_QUERY fields do not match the v1 schema"
    if command.get("protocolVersion") != PROTOCOL_VERSION:
        return "algorithm.command.v1 is required"
    if not _is_uuid(command.get("queryId")):
        return "queryId must be a lowercase UUID"
    if not _is_uuid(command.get("commandId")):
        return "commandId must be a lowercase UUID"
    return None


def _normalize_frame_device_codes(frame: dict) -> dict:
    """Add the contract device identifier without removing the legacy code."""
    agents = frame.get("agents", [])
    if not isinstance(agents, list):
        return frame
    for agent in agents:
        if not isinstance(agent, dict):
            continue
        code = str(agent.get("code", "")).strip()
        device_code = str(agent.get("deviceCode", "")).strip()
        if code and not device_code:
            agent["deviceCode"] = code
    return frame


def _device_codes(frame: dict) -> list[str]:
    agents = frame.get("agents", [])
    if not isinstance(agents, list):
        return []
    return sorted({str(a.get("deviceCode", "")).strip() for a in agents
                   if isinstance(a, dict) and str(a.get("deviceCode", "")).strip()})


def _apply_device_command(adapter, command: dict) -> tuple[bool, str]:
    try:
        mode = adapter.control_device(
            str(command.get("deviceCode", "")),
            str(command.get("commandType", "")),
        )
        return True, mode
    except (AttributeError, TypeError, ValueError) as error:
        return False, str(error)


def _device_command_receipt(adapter, command: dict, runtime_state: str = "RUNNING") -> dict:
    if runtime_state != "RUNNING":
        return {"success": False, "detail": f"INVALID_STATE: {runtime_state}; device commands require RUNNING",
                "frame": None, "frameSequence": 0, "deviceStatus": ""}
    success, detail = _apply_device_command(adapter, command)
    frame = None
    device_status = ""
    frame_sequence = 0
    if success:
        frame = _normalize_frame_device_codes(adapter.step().to_dict())
        frame_sequence = int(frame.get("sequence", 0))
        code = str(command.get("deviceCode", "")).strip().upper().replace("_", "-")
        agent = next(
            (
                item for item in frame.get("agents", [])
                if isinstance(item, dict)
                and code == str(item.get("deviceCode", item.get("code", ""))).strip().upper().replace("_", "-")
            ),
            None,
        )
        device_status = str(agent.get("status", "")).upper() if agent else ""
        command_type = str(command.get("commandType", "")).upper()
        expected_statuses = {
            "UAV_HOVER": {"HOLDING"},
            "USV_HOLD": {"HOLDING"},
            "UAV_RETURN": {"RETURNING", "RETURNED"},
            "USV_RETURN": {"RETURNING", "RETURNED"},
            "UAV_RESUME": {"REJOINING", "ACTIVE"},
            "USV_RESUME": {"REJOINING", "ACTIVE"},
            "UAV_LAND": {"RETURNING", "RETURNED"},
            "USV_STOP": {"STOPPED"},
        }
        success = device_status in expected_statuses.get(command_type, set())
        if not success:
            detail = f"目标设备未在权威帧进入预期状态：{device_status or 'UNKNOWN'}"
    return {
        "success": success,
        "detail": detail,
        "frame": frame,
        "frameSequence": frame_sequence,
        "deviceStatus": device_status,
    }


def v1_main(args: argparse.Namespace, adapter, config: dict) -> int:
    """Run the production command protocol around the existing adapter.

    The adapter remains authoritative for motion.  This layer owns only the
    process identity, command ordering, deduplication, heartbeats and results.
    """
    runtime_ref = args.runtime_ref
    generation = args.runtime_generation
    commands: queue.Queue = queue.Queue()
    input_closed = threading.Event()
    threading.Thread(target=command_reader, args=(commands, input_closed), daemon=True).start()
    state = "PREVIEW" if bool(config.get("previewEnabled", False)) else "PREPARED"
    state_version = 0
    command_sequence = 0
    heartbeat_sequence = 0
    event_sequences: dict[str, int] = {}
    result_cache: dict[str, list[dict]] = {}
    command_bodies: dict[str, str] = {}
    last_frame_sequence = 0
    frame = next_runtime_frame(adapter, config)
    last_frame_sequence = int(frame.get("sequence", 0))
    adapter.set_mission_active(False)
    capabilities = ["START", "PAUSE", "RESUME", "STOP"]
    if hasattr(adapter, "control_device"):
        capabilities.append("DEVICE_COMMAND")
    if getattr(getattr(adapter, "base", adapter), "preset_profile", None):
        capabilities.append("ALGORITHM_PRESET")
    emit_v1({"runtimeRef": runtime_ref, "runtimeGeneration": generation,
             "kind": "RUNTIME_READY", "adapterId": adapter.code,
             "capabilities": capabilities,
             "state": state, "stateVersion": state_version})
    emit({"event": "frame", "payload": frame})
    frame_interval = simulation_frame_interval(args.fps, config)
    minimum_sleep = 0.0 if simulation_playback_rate(config) > 1 else 0.01
    next_heartbeat = time.monotonic()

    def protocol_error(error_code: str, detail: str, related_command_id: str | None = None) -> None:
        emit_v1({"runtimeRef": runtime_ref, "runtimeGeneration": generation,
                 "kind": "PROTOCOL_ERROR", "relatedCommandId": related_command_id,
                 "errorCode": error_code, "detail": detail[:256]})

    def result(command: dict, status: str, error: str | None = None, preset_execution=None) -> dict:
        nonlocal state_version
        cid = str(command.get("commandId", ""))
        event_sequences[cid] = event_sequences.get(cid, 0) + 1
        if status == "SUCCEEDED":
            state_version += 1
        payload = {"protocolVersion": "algorithm.command.v1",
                   "runtimeRef": runtime_ref, "runtimeGeneration": generation,
                   "kind": "COMMAND_RESULT", "commandId": cid,
                   "eventSequence": event_sequences[cid], "status": status,
                   "runtimeState": state, "stateVersion": state_version,
                   "lastFrameSequence": last_frame_sequence,
                   "errorCode": error,
                   "affectedDeviceCodes": _device_codes(frame) if status == "SUCCEEDED" else []}
        if preset_execution is not None:
            payload['presetExecution'] = preset_execution
        result_cache.setdefault(cid, []).append(payload)
        emit_v1(payload)
        return payload

    while state not in {"STOPPED", "CANCELLED"}:
        started = time.monotonic()
        try:
            command = commands.get_nowait()
        except queue.Empty:
            command = None
        if command is not None:
            if isinstance(command, MalformedProtocolInput):
                protocol_error("MALFORMED_MESSAGE", command.detail)
            elif isinstance(command, dict) and command.get("kind") == "SIMULATION_INTENT_CONFIRM":
                confirm_simulation_response(adapter, config, state)
            elif isinstance(command, dict) and command.get("kind") == "SIMULATION_PLAYBACK_RATE":
                try:
                    update_simulation_playback(config, command)
                    frame_interval = simulation_frame_interval(args.fps, config)
                    minimum_sleep = 0.0 if simulation_playback_rate(config) > 1 else 0.01
                except ValueError as error:
                    protocol_error("INVALID_PLAYBACK_RATE", str(error))
            elif isinstance(command, dict) and command.get("kind") == "DEVICE_COMMAND":
                receipt = _device_command_receipt(adapter, command, state)
                if receipt["frame"] is not None:
                    frame = receipt["frame"]
                    last_frame_sequence = receipt["frameSequence"]
                    emit({"event": "frame", "payload": frame})
                emit({
                    "event": "deviceCommandResult",
                    "requestId": str(command.get("requestId", "")),
                    "runId": args.run_id,
                    "deviceCode": str(command.get("deviceCode", "")),
                    "commandType": str(command.get("commandType", "")),
                    "success": receipt["success"],
                    "detail": receipt["detail"],
                    "frameSequence": receipt["frameSequence"],
                    "deviceStatus": receipt["deviceStatus"],
                })
            elif isinstance(command, dict) and command.get("kind") == "STATUS_QUERY":
                cid = str(command.get("commandId", ""))
                shape_error = _status_query_shape_error(command)
                if shape_error:
                    protocol_error(
                        "MALFORMED_MESSAGE", shape_error,
                        cid if _is_uuid(command.get("commandId")) else None,
                    )
                elif command.get("runtimeRef") != runtime_ref or command.get("runtimeGeneration") != generation:
                    protocol_error("IDENTITY_MISMATCH", "runtime identity mismatch", cid)
                else:
                    cached = result_cache.get(cid)
                    emit_v1({"runtimeRef": runtime_ref, "runtimeGeneration": generation,
                             "kind": "STATUS_REPLY", "queryId": command.get("queryId"),
                             "commandId": cid, "known": bool(cached),
                             "result": cached[-1] if cached else None})
            elif not isinstance(command, dict) or command.get("kind") != "COMMAND":
                protocol_error("MALFORMED_MESSAGE", "COMMAND or STATUS_QUERY object required")
            else:
                cid = str(command.get("commandId", ""))
                if _is_uuid(command.get("commandId")) and cid in result_cache:
                    body = json.dumps(command, sort_keys=True, separators=(",", ":"))
                    if command_bodies.get(cid) != body:
                        protocol_error("COMMAND_ID_CONFLICT", "command body differs", cid)
                    else:
                        for cached in result_cache[cid]:
                            emit_v1(cached)
                elif (shape_error := _command_shape_error(command)) is not None:
                    protocol_error(
                        "MALFORMED_MESSAGE", shape_error,
                        cid if _is_uuid(command.get("commandId")) else None,
                    )
                elif command.get("runtimeRef") != runtime_ref or command.get("runtimeGeneration") != generation:
                    protocol_error("IDENTITY_MISMATCH", "runtime identity mismatch", cid)
                elif command["commandSequence"] != command_sequence + 1:
                    protocol_error("SEQUENCE_MISMATCH", "command sequence is not contiguous", cid)
                elif len(result_cache) >= COMMAND_CACHE_LIMIT:
                    # Retain every prior result (including business rejections).
                    # Overflow must not consume ordering or mutate the adapter.
                    protocol_error("CAPACITY_EXCEEDED", "command cache limit reached", cid)
                else:
                    command_bodies[cid] = json.dumps(command, sort_keys=True, separators=(",", ":"))
                    command_sequence += 1
                    action = command["action"]
                    allowed = {"START": {"PREPARED", "PREVIEW"}, "PAUSE": {"RUNNING"},
                               "RESUME": {"PAUSED"}, "STOP": {"PREPARED", "PREVIEW", "RUNNING", "PAUSED"},
                               "ALGORITHM_PRESET": {"RUNNING", "PREVIEW", "PREPARED"}}[action]
                    if state not in allowed:
                        result(command, "REJECTED", "INVALID_STATE")
                    elif command["expectedStateVersion"] != state_version:
                        result(command, "REJECTED", "STATE_VERSION_MISMATCH")
                    else:
                        result(command, "ACCEPTED")
                        preset_execution = None
                        try:
                            if action == "ALGORITHM_PRESET":
                                if state != "RUNNING" and not 21 <= command["parameters"]["presetId"] <= 30:
                                    raise ValueError("PRESET_REJECTED")
                                preset_execution = adapter.execute_preset(command["parameters"]["presetId"], command["parameters"]["presetVersion"], cid)
                                if command["parameters"]["presetId"] == 30:
                                    adapter.set_mission_active(True)
                                    state = "RUNNING"
                            elif action in {"START", "RESUME"}:
                                start_escort_for_run(adapter, action)
                                adapter.set_mission_active(True)
                                state = "RUNNING"
                            elif action == "PAUSE":
                                adapter.set_mission_active(False)
                                state = "PAUSED"
                            else:
                                adapter.cancel_pending_presets()
                                adapter.set_mission_active(False)
                                state = "STOPPED"
                        except ValueError as error:
                            # Adapter business rejection is a failed command, not
                            # process death. Do not expose exception details or
                            # invent a successful state/version transition.
                            result(command, "FAILED", str(error) if str(error) in {"PRESET_INVALID", "PRESET_REJECTED", "PRESET_CAPTURE_NOT_READY", "PRESET_DEVICE_OVERRIDE", "PRESET_DEPLOYING", "PRESET_TARGET_MISSING"} else "ADAPTER_ERROR")
                        else:
                            # A successful scheduling receipt releases the control
                            # channel. Actual tactical execution is explicit below
                            # and in subsequent authoritative frame metrics.
                            result(command, "SUCCEEDED", preset_execution=preset_execution)
        if input_closed.is_set() and commands.empty():
            return 0
        if state == "RUNNING" or (state in {"PREVIEW", "PREPARED"} and getattr(adapter.base, "flight_preparation", False)):
            frame = next_runtime_frame(adapter, config)
            last_frame_sequence = int(frame.get("sequence", last_frame_sequence))
            emit({"event": "frame", "payload": frame})
            terminal_state = frame.get("terminalStatus")
            if terminal_state in {"COMPLETED", "FAILED"}:
                # Natural completion is a runtime transition, not a new command
                # result. Keep cached command receipts immutable for replay.
                state = terminal_state
                state_version += 1
                next_heartbeat = 0.0
        now = time.monotonic()
        if now >= next_heartbeat:
            heartbeat_sequence += 1
            emit_v1({"runtimeRef": runtime_ref, "runtimeGeneration": generation,
                     "kind": "HEARTBEAT", "heartbeatSequence": heartbeat_sequence,
                     "runtimeState": state, "stateVersion": state_version,
                     "lastFrameSequence": last_frame_sequence})
            next_heartbeat = now + 1.0
        interval = frame_interval if state == "RUNNING" else 1.0 / max(1.0, args.fps)
        time.sleep(max(minimum_sleep, interval - (time.monotonic() - started)))
    return 0


def build_adapter(algorithm: str, run_id: int, config: dict):
    # Parked poses belong to deployment.  The planner starts at short,
    # physically verified release points just outside the original pad/berth
    # instead of the old abstract offshore grid.  This keeps the handoff
    # continuous while avoiding a 1-3 minute pre-mission assembly transit.
    planner_config = dict(config)
    base_algorithm = algorithm.removesuffix("_SINGLE_DEVICE")
    intent_config = config.get("enemyIntent", {})
    if isinstance(intent_config, dict) and intent_config.get("enabled") is True:
        if base_algorithm != "ESCORT_GUARD" or config.get("algorithmCommandProfile") != "escort-20261027":
            raise ValueError("敌艇意图识别仅支持当前 ESCORT_GUARD 护航指令配置")
    if config.get("forwardScout") is True:
        if base_algorithm != "ESCORT_GUARD" or config.get("algorithmCommandProfile") != "escort-20261027":
            raise ValueError("单机前方探索仅支持当前 ESCORT_GUARD 护航指令配置")
        if isinstance(intent_config, dict) and intent_config.get("enabled") is True:
            raise ValueError("单机前方探索不能与双艇意图回放同时启用")
    if config.get("startFromShore") is True:
        target_poses = [
            pose for pose in config.get("initialPoses", [])
            if isinstance(pose, dict) and not str(pose.get("deviceCode", "")).upper().startswith(("UAV-", "USV-"))
        ]
        launch_poses: list[dict[str, object]] = []
        infrastructure = config.get("returnInfrastructure", {})
        slots = infrastructure.get("slots", []) if isinstance(infrastructure, dict) else []
        coordinate_frame = str(config.get("initialPosesCoordinateFrame", "GLOBAL_ENU")).upper()
        origin = config.get("fleetOrigin", {})
        origin = origin if isinstance(origin, dict) else {}

        def coordinate(value: float, axis: str) -> float:
            return value if coordinate_frame == "FLEET_LOCAL_ENU" else value + float(origin.get(axis, 0.0))

        for raw_slot in slots:
            if not isinstance(raw_slot, dict):
                continue
            code = str(raw_slot.get("deviceCode", "")).upper()
            kind = str(raw_slot.get("kind", "")).upper()
            if not code.startswith(("UAV-", "USV-")):
                continue
            east = float(raw_slot.get("eastM", 0.0))
            north = float(raw_slot.get("northM", 0.0))
            up = float(raw_slot.get("upM", 0.0))
            if kind == "HELIPAD":
                launch_east = float(raw_slot.get("approachEastM", east))
                launch_north = float(raw_slot.get("approachNorthM", north))
                launch_up = float(raw_slot.get("approachUpM", up))
                device_type = "UAV"
            else:
                approach_east = float(raw_slot.get("approachEastM", east))
                approach_north = float(raw_slot.get("approachNorthM", north))
                distance = math.hypot(approach_east - east, approach_north - north)
                # Sixteen metres clears the rendered hull and the slow docking
                # zone, while remaining far closer than the old 140-200 m
                # offshore approach anchor.
                ratio = min(1.0, 16.0 / max(distance, 1e-9))
                launch_east = east + (approach_east - east) * ratio
                launch_north = north + (approach_north - north) * ratio
                launch_up = float(raw_slot.get("approachUpM", up))
                device_type = "USV"
            launch_poses.append({
                "deviceCode": code,
                "deviceType": device_type,
                "eastM": coordinate(launch_east, "eastM"),
                "northM": coordinate(launch_north, "northM"),
                "upM": coordinate(launch_up, "upM"),
                "headingDeg": float(raw_slot.get("headingDeg", 0.0)),
                "speedMps": 0.0,
                "state": "SHORE_RELEASE",
                "valid": True,
            })
        if base_algorithm == "GB_SFLA_CS" or bool(config.get("adaptiveMultiTarget", False)):
            planner_config["initialPoses"] = [*launch_poses, *target_poses]
            planner_config["shoreDeploymentMode"] = "SAFE_RELEASE"
        else:
            # The legacy vendor controller has no executed-pose handoff. Its
            # separate compatibility path retains the original assembly gate.
            planner_config["initialPoses"] = target_poses
    if config.get("algorithmCommandProfile") in {"escort-20261020", "escort-20261027"}:
        if base_algorithm != "ESCORT_GUARD":
            raise ValueError("Command profile requires ESCORT_GUARD")
        if config.get("forwardScout") is True:
            from app.adapters.forward_scout import ForwardScoutAdapter
            adapter = ForwardScoutAdapter(run_id, planner_config)
        elif isinstance(intent_config, dict) and intent_config.get("enabled") is True and (
                intent_config.get("model") == "double_99" or "trajectorySource" in intent_config
                or str(intent_config.get("scenario", "")).startswith("PRESET_")):
            from app.adapters.trajectory_escort import TrajectoryEscortAdapter
            adapter = TrajectoryEscortAdapter(run_id, planner_config)
        elif isinstance(intent_config, dict) and intent_config.get("enabled") is True:
            try:
                from app.adapters.intent_escort import IntentEscortAdapter
            except ModuleNotFoundError as error:
                if error.name not in {"torch", "pandas"}:
                    raise
                raise ValueError("敌艇意图识别需要当前算法 Python 安装 requirements-intent.txt 中的依赖") from error
            adapter = IntentEscortAdapter(run_id, planner_config)
        else:
            adapter = CommandEscortAdapter(run_id, planner_config)
    elif base_algorithm == "GB_SFLA_CS":
        adapter = (AdaptiveCaptureAdapter(run_id, planner_config)
                   if int(config.get("targetCount", 1)) > 1 else CaptureAdapter(run_id, planner_config))
    elif bool(config.get("adaptiveMultiTarget", False)):
        adapter = AdaptiveEscortAdapter(run_id, planner_config)
    else:
        adapter = EscortAdapter(run_id, planner_config)
    return SingleDeviceControlAdapter(adapter, algorithm)


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--algorithm",
        choices=(
            "GB_SFLA_CS", "ESCORT_GUARD",
            "GB_SFLA_CS_SINGLE_DEVICE", "ESCORT_GUARD_SINGLE_DEVICE",
        ),
        required=True,
    )
    parser.add_argument("--run-id", type=int, required=True)
    parser.add_argument("--config", default="{}")
    parser.add_argument("--config-base64", default="")
    parser.add_argument("--config-file", default="")
    parser.add_argument("--fps", type=float, default=10.0)
    parser.add_argument("--autostart", action="store_true")
    parser.add_argument("--command-protocol", choices=("legacy", "v1"), default="legacy")
    parser.add_argument("--runtime-ref", default="")
    parser.add_argument("--runtime-generation", default="")
    args = parser.parse_args()
    if args.config_file:
        config_text = Path(args.config_file).read_text(encoding="utf-8")
    else:
        config_text = base64.b64decode(args.config_base64).decode("utf-8") if args.config_base64 else args.config
    config = json.loads(config_text)
    adapter = build_adapter(args.algorithm, args.run_id, config)
    if args.command_protocol == "v1":
        if not args.runtime_ref or not args.runtime_generation:
            parser.error("--runtime-ref and --runtime-generation are required with --command-protocol v1")
        return v1_main(args, adapter, config)
    commands: queue.Queue = queue.Queue()
    input_closed = threading.Event()
    threading.Thread(
        target=command_reader,
        args=(commands, input_closed),
        daemon=True,
    ).start()
    preview_enabled = bool(config.get("previewEnabled", False)) and not args.autostart
    state = "RUNNING" if args.autostart else "PREVIEW" if preview_enabled else "PREPARED"
    if args.autostart and config.get("forwardScout") is True:
        start_escort_for_run(adapter, "START")
    adapter.set_mission_active(state == "RUNNING" if config.get("startFromShore") is True else state != "PREVIEW")
    emit({"event": "runtimeReady", "runId": args.run_id, "algorithmCode": args.algorithm, "state": state})
    # Publish the authoritative initial pose while the run is still prepared.
    # The UI uses this frame to align Unity's generated scene before START;
    # advancing only after START caused the target and fleet to jump on the
    # first visible mission frame.
    initial_frame = next_runtime_frame(adapter, config)
    emit({"event": "frame", "payload": initial_frame})
    frame_interval = simulation_frame_interval(args.fps, config)
    minimum_sleep = 0.0 if simulation_playback_rate(config) > 1 else 0.01

    while state not in {"CANCELLED", "STOPPED"}:
        started = time.perf_counter()
        while True:
            try:
                command = commands.get_nowait()
            except queue.Empty:
                break
            action = str(command.get("action", "")).upper()
            if command.get("kind") == "SIMULATION_INTENT_CONFIRM":
                confirm_simulation_response(adapter, config, state)
                continue
            if command.get("kind") == "SIMULATION_PLAYBACK_RATE":
                try:
                    update_simulation_playback(config, command)
                    frame_interval = simulation_frame_interval(args.fps, config)
                    minimum_sleep = 0.0 if simulation_playback_rate(config) > 1 else 0.01
                except ValueError as error:
                    emit({"event": "playbackError", "detail": str(error)})
                continue
            if action in {"START", "RESUME"}:
                # The legacy control path must issue H as well as mark the run
                # active; otherwise the intent replay remains in standby forever.
                start_escort_for_run(adapter, action)
                adapter.set_mission_active(True)
                state = "RUNNING"
            elif action == "PAUSE":
                state = "PAUSED"
            elif action == "CANCEL":
                state = "CANCELLED"
            elif action == "STOP":
                state = "STOPPED"
            elif action == "PLACE_THREAT":
                adapter.place_threat(float(command["x"]), float(command["y"]))
            elif action == "ACTIVE_CAPTURE":
                selected = adapter.activate_capture(command.get("threatCode"))
                emit({
                    "event": "commandResult",
                    "runId": args.run_id,
                    "action": action,
                    "success": True,
                    "selectedThreatCode": selected,
                })
            elif action == "DEVICE_COMMAND":
                receipt = _device_command_receipt(adapter, command, state)
                if receipt["frame"] is not None:
                    emit({"event": "frame", "payload": receipt["frame"]})
                emit({
                    "event": "deviceCommandResult",
                    "requestId": str(command.get("requestId", "")),
                    "runId": args.run_id,
                    "deviceCode": str(command.get("deviceCode", "")),
                    "commandType": str(command.get("commandType", "")),
                    "success": receipt["success"],
                    "detail": receipt["detail"],
                    "frameSequence": receipt["frameSequence"],
                    "deviceStatus": receipt["deviceStatus"],
                })
            emit({"event": "stateChanged", "runId": args.run_id, "state": state})
        if input_closed.is_set() and commands.empty():
            # Avoid writing a final protocol event to a pipe whose reader has
            # already disappeared.  Returning also releases vendor resources.
            return 0
        if state in {"RUNNING", "PREVIEW"}:
            frame = next_runtime_frame(adapter, config)
            emit({"event": "frame", "payload": frame})
            if state == "RUNNING" and frame.get("terminalStatus"):
                state = str(frame["terminalStatus"])
                emit({"event": "stateChanged", "runId": args.run_id, "state": state})
        elapsed = time.perf_counter() - started
        interval = frame_interval if state == "RUNNING" else 1.0 / max(1.0, args.fps)
        time.sleep(max(minimum_sleep, interval - elapsed))
    emit({"event": "runtimeStopped", "runId": args.run_id, "state": state})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
