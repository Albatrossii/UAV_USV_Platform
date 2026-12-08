"""End-to-end checks for the delivered single-UAV forward scout controller."""

import json
import math
import os
import subprocess
import sys
import unittest
from pathlib import Path

from app.adapters.forward_scout import ForwardScoutAdapter
from app.navigation.usv_return import NativeReturnPlanner
from runner import build_adapter
from test_shore_departure import shore_config


CONFIG = {
    "algorithmCommandProfile": "escort-20261027",
    "forwardScout": True,
    "threatCount": 1,
    "uavCount": 3,
    "usvCount": 3,
}


class ForwardScoutTests(unittest.TestCase):
    def test_shore_preview_stages_protected_vessel_clear_of_island(self):
        config = shore_config(**{**CONFIG, "escortStartAtBerth": True,
                                 "shoreDeploymentMode": "SAFE_RELEASE"})
        adapter = ForwardScoutAdapter(10, config)
        protected = next(target for target in adapter.step().targets
                         if target.code == "PROTECTED-001")
        layout = adapter.berth_layout
        self.assertIsNotNone(layout)
        displacement = (protected.x - layout.east,
                        protected.y - layout.north)
        seaward_distance = sum(a * b for a, b in zip(displacement, layout.direction))
        self.assertAlmostEqual(seaward_distance, 140, delta=1)

    def test_runner_selects_isolated_scout_adapter(self):
        adapter = build_adapter("ESCORT_GUARD", 11, CONFIG)
        self.assertIsInstance(adapter.base, ForwardScoutAdapter)
        self.assertEqual(adapter.base.step().metrics["forwardScout"]["state"], "READY")
        self.assertFalse(adapter.base.step().metrics["captureComplete"])
        adapter.base.sim._forward_scout_clock = lambda: 0.0
        adapter.base.start_escort()
        adapter.set_mission_active(True)
        for _ in range(1500):
            frame = adapter.step()
            if adapter.base.sim.startup_state == "active":
                break
        self.assertEqual(adapter.base.sim.startup_state, "active")
        self.assertEqual(frame.metrics["forwardScout"]["state"], "WAITING")

    def test_target_appears_after_formation_and_one_usv_pursues_after_detection(self):
        adapter = ForwardScoutAdapter(12, CONFIG)
        clock = [0.0]
        adapter.sim._forward_scout_clock = lambda: clock[0]
        adapter.start_escort()
        adapter.mission_active = True
        for _ in range(1000):
            frame = adapter.step()
            info = frame.metrics["forwardScout"]
            self.assertEqual(sum(a.assignedTargetCode != "" for a in frame.agents if a.type == "USV"), 0)
            self.assertEqual(frame.metrics["visibleThreatCount"], 0)
            if adapter.sim.startup_state == "active":
                break
        else:
            self.fail("escort formation did not finish")
        clock[0] = 4.0
        for _ in range(5):
            frame = adapter.step()
            if frame.metrics["forwardScout"]["state"] == "SEARCHING":
                break
        self.assertEqual(frame.metrics["forwardScout"]["state"], "SEARCHING")
        self.assertEqual(frame.metrics["visibleThreatCount"], 1)
        for _ in range(1500):
            frame = adapter.step()
            if frame.metrics["forwardScout"]["state"] in {"TRACKING", "ARRIVED"}:
                break
            self.assertEqual(sum(a.assignedTargetCode != "" for a in frame.agents if a.type == "USV"), 0)
        else:
            self.fail("UAV did not discover the target")
        info = frame.metrics["forwardScout"]
        self.assertTrue(info["uavCode"].startswith("UAV-"))
        self.assertTrue(info["usvCode"].startswith("USV-"))
        self.assertEqual(info["targetCode"], "THREAT-001")
        self.assertIn(info["uavCode"], info["message"])
        self.assertIn(info["targetCode"], info["message"])
        self.assertIn(info["usvCode"], info["message"])
        self.assertIn(info["uavCode"], frame.phase)
        self.assertIn(info["targetCode"], frame.phase)
        self.assertIn(info["usvCode"], frame.phase)
        self.assertNotRegex(info["message"], r"\b[UST]\d+\b")
        self.assertEqual(sum(a.assignedTargetCode == "THREAT-001" for a in frame.agents if a.type == "USV"), 1)
        target = next(target for target in frame.targets if target.code == info["targetCode"])
        usv = next(agent for agent in frame.agents if agent.code == info["usvCode"])
        initial_distance = math.hypot(target.x - usv.x, target.y - usv.y)
        for _ in range(500):
            frame = adapter.step()
        target = next(target for target in frame.targets if target.code == info["targetCode"])
        usv = next(agent for agent in frame.agents if agent.code == info["usvCode"])
        self.assertLess(math.hypot(target.x - usv.x, target.y - usv.y), initial_distance - 10)

    def test_shore_scenario_places_spawned_target_in_water(self):
        config = shore_config(**CONFIG)
        adapter = ForwardScoutAdapter(13, config)
        clock = [0.0]
        adapter.sim._forward_scout_clock = lambda: clock[0]
        adapter.start_escort()
        adapter.mission_active = True
        for _ in range(1500):
            adapter.step()
            if adapter.sim.startup_state == "active":
                break
        self.assertEqual(adapter.sim.startup_state, "active")
        clock[0] = 4.0
        for _ in range(5):
            frame = adapter.step()
            if frame.metrics["visibleThreatCount"]:
                break
        self.assertEqual(frame.metrics["visibleThreatCount"], 1)
        target = next(target for target in frame.targets if target.code == "THREAT-001")
        own = next(target for target in frame.targets if target.code == "PROTECTED-001")
        scout_goal = adapter.to_scene(adapter.sim.forward_scout_task.search_goal)
        water = NativeReturnPlanner(config)
        self.assertTrue(water.route_clear((own.x, own.y), (target.x, target.y)))
        self.assertTrue(water.route_clear((own.x, own.y), (scout_goal[0], scout_goal[1])))

    def test_legacy_runner_start_enters_forward_scout(self):
        root = Path(__file__).resolve().parents[1]
        process = subprocess.Popen(
            [sys.executable, str(root / "runner.py"), "--algorithm", "ESCORT_GUARD",
             "--run-id", "14", "--config", json.dumps({**CONFIG, "previewEnabled": True}),
             "--fps", "20"],
            cwd=root, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", env={**os.environ, "PYTHONUTF8": "1"},
        )
        try:
            self.assertEqual(json.loads(process.stdout.readline())["event"], "runtimeReady")
            initial = json.loads(process.stdout.readline())
            self.assertEqual(initial["payload"]["metrics"]["forwardScout"]["state"], "READY")
            process.stdin.write('{"action":"START"}\n')
            process.stdin.flush()
            for _ in range(10):
                event = json.loads(process.stdout.readline())
                if event["event"] == "frame" and event["payload"]["metrics"]["startupState"] != "standby":
                    break
            else:
                self.fail("legacy START did not activate the delivered forward scout controller")
            self.assertNotEqual(event["payload"]["metrics"]["forwardScout"]["state"], "READY")
        finally:
            process.terminate()
            process.wait(timeout=5)
            process.stdin.close()
            process.stdout.close()
            process.stderr.close()


if __name__ == "__main__":
    unittest.main()
