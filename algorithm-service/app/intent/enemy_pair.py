"""CPU inference using the supplied, frozen double-USV 45-feature model."""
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
DEMO_SESSION_BY_INTENT = {
    "assembly": "2335fa4a-af86-4030-911f-2643e1e2a27c",  # radial_rally/sample_03
    "evasion": "cf20de3b-2c8f-4399-b4ed-c91f533b3f9d",  # split_break/sample_01
    "strike": "88206372-14be-46ce-a199-00822e62b254",  # direct_axis/sample_03
    "surveillance": "59fc8939-08aa-4098-8626-c467d8c456db",  # tight_perimeter/sample_01
    "tracking": "4ace90d4-3dfb-4da6-b822-a4257227977b",  # quarter_follow/sample_03
}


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
        # Labels select one fixed demo fixture only. Random demos remain within
        # the original held-out test split. Labels never enter inference.
        if scenario == "random":
            candidates = list(model_source.ORIGINAL_SPLIT["test"])
        else:
            selected = DEMO_SESSION_BY_INTENT[scenario]
            selected_rows = data.loc[data["session_id"].eq(selected)]
            if (selected_rows.empty
                    or not selected_rows["intent_label"].eq(scenario).all()):
                raise ValueError(f"固定演示样本缺失或类别不匹配：{scenario}/{selected}")
            candidates = [selected]
        if not candidates:
            raise ValueError("所选类别没有可用回放轨迹")
        if seed is None:
            remaining = [sid for sid in candidates if sid not in excluded_sessions]
            if remaining:
                candidates = remaining
            elif excluded_sessions and len(candidates) > 1:
                # Begin a new cycle without immediately repeating its last sample.
                candidates = [sid for sid in candidates if sid != excluded_sessions[-1]]
        sid = str(np.random.default_rng(seed).choice(candidates))
        rows = data.loc[data.session_id == sid].drop(columns=["intent_label"]).copy()
        if scenario == "strike":
            # Match the selected intent-only script: this demo's source clock
            # is compressed by 2 before deriving motion features.
            start = rows["timestamp"].min()
            rows["timestamp"] = start + (rows["timestamp"] - start) / 2.0
        self.validate_rows(rows)
        return sid, rows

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
