"""CPU inference using the supplied, frozen double-USV 45-feature model."""
import math
from pathlib import Path

import numpy as np
import pandas as pd
import torch

from app.vendor.intent_20261117 import double_45_transformer as model_source

ASSET_ROOT = Path(model_source.__file__).parent
INTENT_NAMES = {
    "assembly": "集结", "evasion": "规避", "strike": "打击",
    "surveillance": "监视", "tracking": "跟踪",
}
RESPONSE_ACTIONS = {
    "assembly": "escort", "evasion": "guard", "strike": "capture",
    "surveillance": "escort", "tracking": "guard",
}
IMPORTED_FRAME_FIELDS = (
    "timestamp", "boat_1_x", "boat_1_y", "boat_2_x", "boat_2_y", "reference_x", "reference_y",
)


class PairIntentRecognizer:
    def __init__(self):
        torch.set_num_threads(1)
        checkpoint = torch.load(ASSET_ROOT / "double_45_best_model.pt",
                                map_location="cpu", weights_only=True)
        if (checkpoint["mode"] != 2
                or checkpoint["feature_names"] != list(model_source.DOUBLE_FEATURES)
                or checkpoint["class_names"] != list(model_source.DOUBLE_CLASSES)):
            raise ValueError("双敌艇意图模型的类别或特征顺序不兼容")
        self.config = model_source.Config(**checkpoint["config"])
        self.classes = checkpoint["class_names"]
        self.reference_states = checkpoint["reference_states"]
        self.scaler = model_source.PairScaler(**checkpoint["scaler"])
        self.model = model_source.IndependentModel(
            self.config, 45, len(self.classes), checkpoint["state_dict"]["ball_centers"])
        self.model.load_state_dict(checkpoint["state_dict"], strict=True)
        self.model.eval()

    def select_session(self, scenario="random", seed=None, excluded_sessions=()):
        if scenario not in {"random", *INTENT_NAMES}:
            raise ValueError("不支持的意图演示轨迹")
        if not isinstance(excluded_sessions, (list, tuple)) or any(not isinstance(sid, str) for sid in excluded_sessions):
            raise ValueError("演示轨迹历史必须是会话编号列表")
        data = pd.read_csv(ASSET_ROOT / "double_45_146frames.csv",
                           dtype={"session_id": str, "usv_id": str})
        # Ground-truth labels select a demo fixture only. They never enter the
        # inference input or determine its output. Training/validation data are
        # deliberately unavailable to the demo selector.
        candidates = [sid for sid in model_source.ORIGINAL_SPLIT["test"]
                      if scenario == "random" or data.loc[
                          data.session_id == sid, "intent_label"].eq(scenario).all()]
        if not candidates:
            raise ValueError("所选类别没有原始测试轨迹")
        if scenario == "random" and seed is None:
            remaining = [sid for sid in candidates if sid not in excluded_sessions]
            if remaining:
                candidates = remaining
            elif excluded_sessions and len(candidates) > 1:
                # Begin a new cycle without immediately repeating its last sample.
                candidates = [sid for sid in candidates if sid != excluded_sessions[-1]]
        sid = str(np.random.default_rng(seed).choice(candidates))
        rows = data.loc[data.session_id == sid].drop(columns=["intent_label"]).copy()
        self.validate_rows(rows)
        return sid, rows

    def import_frames(self, trajectory):
        if not isinstance(trajectory, dict):
            raise ValueError("外部轨迹必须包含文件名和同步帧")
        file_name = trajectory.get("fileName")
        if not isinstance(file_name, str) or not file_name.strip() or len(file_name) > 255:
            raise ValueError("外部轨迹文件名无效")
        frames = trajectory.get("frames")
        if not isinstance(frames, list) or not self.config.window_length <= len(frames) <= 4096:
            raise ValueError(f"外部轨迹需要 {self.config.window_length} 至 4096 个同步帧")

        records = []
        previous_time = None
        for index, frame in enumerate(frames):
            if not isinstance(frame, dict):
                raise ValueError(f"第 {index + 1} 帧必须包含时间和位置字段")
            values = []
            for field in IMPORTED_FRAME_FIELDS:
                value = frame.get(field)
                try:
                    valid = type(value) in (int, float) and math.isfinite(value)
                except OverflowError:
                    valid = False
                if not valid:
                    raise ValueError(f"第 {index + 1} 帧的 {field} 必须是有限数值")
                values.append(float(value))
            timestamp, x1, y1, x2, y2, reference_x, reference_y = values
            if previous_time is not None and not 0. < timestamp - previous_time < math.inf:
                raise ValueError(f"第 {index + 1} 帧的 timestamp 必须严格递增，且时间间隔有限")
            previous_time = timestamp
            for slot, x, y in (("1", x1, y1), ("2", x2, y2)):
                records.append({
                    "session_id": "imported", "usv_id": slot, "frame_index": index,
                    "timestamp": timestamp, "pos_x": x, "pos_y": y,
                    "target_0_pos_x": reference_x, "target_0_pos_y": reference_y,
                    "has_reference_target": 1,
                })
        rows = pd.DataFrame.from_records(records)
        self.validate_rows(rows)
        return file_name, rows

    def validate_rows(self, rows):
        boats = [r.sort_values(["frame_index", "timestamp"])
                 for _, r in rows.groupby("usv_id", sort=True)]
        if len(boats) != 2 or len(boats[0]) < self.config.window_length:
            raise ValueError("识别需要两艘敌艇至少 32 帧同步轨迹")
        for boat in boats:
            if (boat.frame_index.duplicated().any()
                    or np.any(np.diff(boat.timestamp.to_numpy(float)) <= 0)):
                raise ValueError("轨迹时间必须严格递增且帧编号不得重复")
        if (not np.array_equal(boats[0].timestamp, boats[1].timestamp)
                or not np.array_equal(boats[0].frame_index, boats[1].frame_index)):
            raise ValueError("两艘敌艇的时间戳与帧编号必须同步")
        reference = ["target_0_pos_x", "target_0_pos_y", "has_reference_target"]
        if not np.array_equal(boats[0][reference].to_numpy(), boats[1][reference].to_numpy()):
            raise ValueError("两艘敌艇必须使用相同参考目标")

    @torch.inference_mode()
    def classify_window(self, rows):
        self.validate_rows(rows)
        # Exactly the observed prefix, never whole-session probability
        # averaging: the original evaluation CLI has a different purpose.
        frames = sorted(rows.frame_index.unique())[:self.config.window_length]
        prefix = rows.loc[rows.frame_index.isin(frames)].drop(
            columns=["intent_label"], errors="ignore")
        raw = model_source.extract_pair(prefix)
        if not set(raw[:, 0].astype(int)).issubset(self.reference_states):
            raise ValueError("模型未训练当前参考目标状态")
        features = self.scaler.transform(raw)
        probabilities = self.model(torch.from_numpy(features[None]), None).softmax(-1)[0].numpy()
        index = int(probabilities.argmax())
        return {
            "intent": self.classes[index], "intentName": INTENT_NAMES[self.classes[index]],
            "confidence": float(probabilities[index]),
            "probabilities": dict(zip(self.classes, map(float, probabilities))),
        }
