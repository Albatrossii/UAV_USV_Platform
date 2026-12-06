"""Headless bridge for the 2026-12-01 single-UAV forward scout scenario."""

import re
import sys
from pathlib import Path
from types import ModuleType

from app.adapters.command_escort import CommandEscortAdapter


def _load_controller():
    """Load the delivered controller without its optional desktop intent UI."""
    path = Path(__file__).resolve().parents[1] / "vendor" / "forward_scout_20261201" / "GBCSSFLA.py"
    text = path.read_text(encoding="utf-8")
    marker = "\nimport argparse\nimport importlib.util\nimport sys\n"
    if text.count(marker) != 1:
        raise RuntimeError("Forward-scout source layout changed; review the vendor adapter")
    name = "app.vendor.forward_scout_20261201.controller"
    module = ModuleType(name)
    module.__file__ = str(path)
    module.__package__ = "app.vendor.forward_scout_20261201"
    sys.modules[name] = module
    exec(compile(text.split(marker, 1)[0], str(path), "exec"), module.__dict__)
    return module


source = _load_controller()


def _expand_native_codes(message: str) -> str:
    """Use the runtime's public IDs in vendor status text without editing it."""
    prefixes = {"U": "UAV", "S": "USV", "T": "THREAT"}
    return re.sub(
        r"\b([UST])(\d+)\b",
        lambda match: f"{prefixes[match.group(1)]}-{int(match.group(2)):03d}",
        message,
    )


class ForwardScoutSimulator(source.EscortGuardSimulator):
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


class ForwardScoutAdapter(CommandEscortAdapter):
    # Eight metres per native unit clears the formation hull spacing while
    # keeping the scripted 22-unit forward target inside the Unity water.
    scale = 8.0

    def __init__(self, run_id, config=None):
        if (config or {}).get("threatCount") != 1:
            raise ValueError("单机前方探索仅支持一艘目标船")
        super().__init__(run_id, config)
        self.version = "forward-scout-20261201"

    def create_simulator(self, count):
        return ForwardScoutSimulator(seed=int(self.config.get("seed", 42)), target_count=count)

    def configure_simulator(self):
        # The vendor's preset 39 refuses an already spawned target. The target
        # is created only after the escort formation and three-second delay.
        self.sim.threats = []
        self.sim._sync_GBCSSFLA_environment()

    def start_escort(self):
        self.sim.execute_command("forwardscout")

    def step(self):
        frame = super().step()
        task = self.sim.forward_scout_task
        frame.phase = _expand_native_codes(frame.phase)
        frame.metrics["algorithmMessage"] = _expand_native_codes(
            str(frame.metrics.get("algorithmMessage", ""))
        )
        frame.metrics["forwardScout"] = {
            "enabled": True,
            "state": task.state.upper() if task else "READY",
            "uavCode": self.code_for(self.sim.platforms[task.uav_index].identifier)
                if task and task.uav_index is not None else "",
            "usvCode": self.code_for(self.sim.platforms[task.usv_index].identifier)
                if task and task.usv_index is not None else "",
            "targetCode": f"THREAT-{task.target_id:03d}" if task and task.target_id else "",
            "message": _expand_native_codes(
                self.sim.forward_scout_summary() if task else self.sim.last_message
            ),
        }
        return frame
