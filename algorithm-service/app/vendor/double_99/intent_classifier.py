"""Dual-agent 11-class trajectory behavior classifier (sanitized integration interface).

Dependencies: numpy, pandas, torch.
"""

from dataclasses import asdict, dataclass
import json
import math
from pathlib import Path
from typing import Dict, Optional, Tuple

import numpy as np
import pandas as pd
import torch
from torch import nn

from .stage_mapping import CLASS_IDS, get_stage_sequence

GROUP_FEATURES = (
    "has_ref_node", "pair_distance", "pair_distance_rate",
    "heading_alignment", "speed_uniformity", "centroid_velocity",
    "radial_velocity_mean", "radial_velocity_std", "tangential_velocity_mean",
    "heading_to_centroid_alignment", "formation_rigidity",
    "heading_alignment_rate", "formation_rigidity_rate", "centroid_acceleration",
    "radial_velocity_trend", "heading_to_ref_alignment", "mean_dist_to_ref",
    "angular_coverage_of_ref", "centroid_ref_direction_cos",
    "max_heading_to_ref_cos", "dist_to_ref_rate", "min_dist_to_ref_variation",
    "angular_sweep", "delta_x", "delta_y", "centroid_heading_sin",
    "centroid_heading_cos", "spatial_major_axis_heading_sin",
    "spatial_major_axis_heading_cos",
)

AGENT_FEATURES = tuple(
    name
    for i in range(2)
    for name in (
        f"agent_{i}_speed",
        f"agent_{i}_acceleration",
        f"agent_{i}_yaw_rate",
        f"agent_{i}_to_ref_distance",
        f"agent_{i}_to_ref_closing_speed",
        f"agent_{i}_to_ref_heading_cos",
        f"agent_{i}_to_ref_relative_heading_cos",
        f"agent_{i}_to_ref_lateral_speed",
    )
)

ALL_FEATURES = (*GROUP_FEATURES, *AGENT_FEATURES)

REF_DEPENDENT_FEATURES = (
    "heading_to_ref_alignment", "mean_dist_to_ref", "angular_coverage_of_ref",
    "centroid_ref_direction_cos", "max_heading_to_ref_cos", "dist_to_ref_rate",
    "min_dist_to_ref_variation", "angular_sweep",
    *(name for name in AGENT_FEATURES if "_to_ref_" in name),
)


@dataclass
class ModelConfig:
    seed: int = 42
    window_length: int = 32
    stride: int = 5
    d_model: int = 32
    nhead: int = 4
    layers: int = 1
    feedforward: int = 64
    dropout: float = 0.2
    hidden: int = 64
    top_k: int = 1
    min_ball_size: int = 10
    quality_threshold: float = 0.55
    batch_size: int = 64
    learning_rate: float = 0.001
    weight_decay: float = 0.0001
    max_epochs: int = 100
    patience: int = 15

    def to_dict(self):
        return asdict(self)


def _backward_diff(a: np.ndarray, t: np.ndarray) -> np.ndarray:
    output = np.zeros_like(a, dtype=np.float64)
    dt = np.diff(t)
    if (dt <= 0).any() or not np.isfinite(t).all():
        raise ValueError("Invalid timestamps")
    if a.ndim == 1:
        output[1:] = np.diff(a) / dt
    else:
        output[1:] = np.diff(a, axis=0) / dt[:, None]
    return output


def _unit_vec(a: np.ndarray) -> np.ndarray:
    n = np.linalg.norm(a, axis=-1, keepdims=True)
    return np.divide(a, n, out=np.zeros_like(a), where=n > 1e-8)


def _compute_motion(p: np.ndarray, t: np.ndarray):
    velocity = np.stack([_backward_diff(p[:, i, :], t) for i in range(p.shape[1])], axis=1)
    speed = np.linalg.norm(velocity, axis=2)
    heading = np.arctan2(velocity[:, :, 1], velocity[:, :, 0])
    for i in range(p.shape[1]):
        for j in range(len(t)):
            if speed[j, i] <= 1e-8:
                heading[j, i] = heading[j - 1, i] if j else 0.0
    yaw = np.zeros_like(heading)
    yaw[1:] = ((np.diff(heading, axis=0) + np.pi) % (2 * np.pi) - np.pi) / np.diff(t)[:, None]
    acceleration = np.stack([_backward_diff(speed[:, i], t) for i in range(p.shape[1])], axis=1)
    return velocity, speed, heading, yaw, acceleration


def extract_pair_features(rows: pd.DataFrame) -> np.ndarray:
    """Extract 45 synchronized dual-agent kinematic features from a trajectory window."""
    slots = sorted(rows["agent_id"].unique())
    if len(slots) != 2:
        raise ValueError("Requires two synchronized agents")
    ordered = [rows[rows["agent_id"] == slot].sort_values(["frame_index", "timestamp"]) for slot in slots]
    t = ordered[0]["timestamp"].to_numpy(dtype=np.float64)
    p = np.stack([r[["pos_x", "pos_y"]].to_numpy(dtype=np.float64) for r in ordered], axis=1)
    ref = ordered[0][["ref_pos_x", "ref_pos_y"]].to_numpy(dtype=np.float64)[:, None, :]
    flags = ordered[0]["has_ref_node"].to_numpy(dtype=np.int64)
    if not np.isfinite(p).all() or not np.isfinite(ref).all():
        raise ValueError("Pair features require finite aligned positions")

    v, speed, heading, yaw, acceleration = _compute_motion(p, t)
    rv, _, _, _, _ = _compute_motion(ref, t)
    center = p.mean(axis=1)
    delta = center - center[:1]
    cv = _backward_diff(center, t)
    cs = np.linalg.norm(cv, axis=1)
    ch = np.arctan2(cv[:, 1], cv[:, 0])
    for j in range(len(t)):
        if cs[j] <= 1e-8:
            ch[j] = ch[j - 1] if j else 0.0

    separation = np.linalg.norm(p[:, 0] - p[:, 1], axis=1)
    rate = _backward_diff(separation, t)
    local = p - center[:, None, :]
    lv = v - cv[:, None, :]
    radius = np.linalg.norm(local, axis=2)
    radial = np.sum(lv * _unit_vec(local), axis=2)
    tangential = (local[:, :, 0] * lv[:, :, 1] - local[:, :, 1] * lv[:, :, 0]) / np.maximum(radius, 1e-8)
    alignment = np.sqrt(np.cos(heading).mean(axis=1) ** 2 + np.sin(heading).mean(axis=1) ** 2)
    rigidity = 1.0 / (1.0 + np.mean(np.abs(rate[:, None]), axis=1))

    axes = []
    for point in local:
        values, vectors = np.linalg.eigh(point.T @ point / 2)
        major = vectors[:, int(np.argmax(values))]
        axes.append(np.arctan2(major[1], major[0]))
    axes = np.asarray(axes)

    member_rel = ref[:, None, :, :] - p[:, :, None, :]
    member_dist = np.linalg.norm(member_rel, axis=3)
    heading_cos = np.sum(_unit_vec(v)[:, :, None, :] * _unit_vec(member_rel), axis=3)
    center_rel = ref - center[:, None, :]
    center_dist = np.linalg.norm(center_rel, axis=2)
    center_cos = np.sum(_unit_vec(cv)[:, None, :] * _unit_vec(center_rel), axis=2)
    nearest = center_dist.argmin(axis=1)
    cd = center_dist.min(axis=1)

    bearings = np.arctan2(center[:, None, 1] - ref[:, :, 1], center[:, None, 0] - ref[:, :, 0])
    sweep = np.zeros(len(t))
    sweep[1:] = np.mean(np.abs((np.diff(bearings, axis=0) + np.pi) % (2 * np.pi) - np.pi), axis=1)

    around = p - ref[:, 0, None, :]
    angles = np.sort(np.mod(np.arctan2(around[:, :, 1], around[:, :, 0]), 2 * np.pi), axis=1)
    wrapped = np.concatenate([angles, angles[:, :1] + 2 * np.pi], axis=1)
    coverage = (2 * np.pi - np.diff(wrapped, axis=1).max(axis=1)) / (2 * np.pi) * 360.0

    fields = dict(
        has_ref_node=flags.astype(float),
        pair_distance=separation,
        pair_distance_rate=rate,
        heading_alignment=alignment,
        speed_uniformity=1.0 / (1.0 + speed.std(axis=1) / np.maximum(speed.mean(axis=1), 1e-8)),
        centroid_velocity=cs,
        radial_velocity_mean=radial.mean(axis=1),
        radial_velocity_std=radial.std(axis=1),
        tangential_velocity_mean=tangential.mean(axis=1),
        heading_to_centroid_alignment=np.sum(_unit_vec(center[:, None, :] - p) * _unit_vec(v), axis=2).mean(axis=1),
        formation_rigidity=rigidity,
        heading_alignment_rate=_backward_diff(alignment, t),
        formation_rigidity_rate=_backward_diff(rigidity, t),
        centroid_acceleration=_backward_diff(cs, t),
        radial_velocity_trend=_backward_diff(radial.mean(axis=1), t),
        heading_to_ref_alignment=heading_cos.max(axis=2).mean(axis=1),
        mean_dist_to_ref=member_dist.mean(axis=(1, 2)),
        angular_coverage_of_ref=coverage,
        centroid_ref_direction_cos=center_cos[np.arange(len(t)), nearest],
        max_heading_to_ref_cos=heading_cos.max(axis=(1, 2)),
        dist_to_ref_rate=_backward_diff(cd, t),
        min_dist_to_ref_variation=pd.Series(cd).rolling(5, min_periods=2).std(ddof=0).fillna(0).to_numpy(),
        angular_sweep=sweep,
        delta_x=delta[:, 0],
        delta_y=delta[:, 1],
        centroid_heading_sin=np.sin(ch),
        centroid_heading_cos=np.cos(ch),
        spatial_major_axis_heading_sin=np.sin(2 * axes),
        spatial_major_axis_heading_cos=np.cos(2 * axes),
    )

    for i in range(2):
        relative = ref[:, 0] - p[:, i]
        distance = np.linalg.norm(relative, axis=1)
        los = relative / np.maximum(distance, 1e-8)[:, None]
        relative_v = rv[:, 0] - v[:, i]
        prefix = f"agent_{i}"
        fields.update({
            f"{prefix}_speed": speed[:, i],
            f"{prefix}_acceleration": acceleration[:, i],
            f"{prefix}_yaw_rate": yaw[:, i],
            f"{prefix}_to_ref_distance": distance,
            f"{prefix}_to_ref_closing_speed": -np.sum(relative_v * los, axis=1),
            f"{prefix}_to_ref_heading_cos": np.sum(_unit_vec(v[:, i]) * los, axis=1),
            f"{prefix}_to_ref_relative_heading_cos": np.sum(_unit_vec(v[:, i]) * _unit_vec(rv[:, 0]), axis=1),
            f"{prefix}_to_ref_lateral_speed": los[:, 0] * relative_v[:, 1] - los[:, 1] * relative_v[:, 0],
        })

    for name in REF_DEPENDENT_FEATURES:
        fields[name] = fields[name].copy()
        fields[name][flags == 0] = np.nan

    return np.column_stack([fields[name] for name in ALL_FEATURES])


class PairScaler:
    def __init__(self, means=None, scales=None, counts=None):
        self.means = [] if means is None else means
        self.scales = [] if scales is None else scales
        self.counts = [] if counts is None else counts

    def transform(self, x: np.ndarray) -> np.ndarray:
        result = (x - np.asarray(self.means)) / np.asarray(self.scales)
        result = np.where(np.isfinite(x), result, 0).astype(np.float32)
        if not np.isfinite(result).all():
            raise ValueError("Nonfinite pair inputs")
        return result


class PositionEncoding(nn.Module):
    def __init__(self, d_model: int, max_length: int = 512):
        super().__init__()
        pe = torch.zeros(max_length, d_model)
        positions = torch.arange(max_length, dtype=torch.float32).unsqueeze(1)
        rates = torch.exp(torch.arange(0, d_model, 2).float() * (-math.log(10000.0) / d_model))
        pe[:, 0::2] = torch.sin(positions * rates)
        pe[:, 1::2] = torch.cos(positions * rates)
        self.register_buffer("pe", pe.unsqueeze(0), persistent=False)

    def forward(self, x):
        return x + self.pe[:, : x.size(1)]


class TrajectoryClassifier(nn.Module):
    def __init__(self, config: ModelConfig, input_dim: int, num_classes: int, centers):
        super().__init__()
        self.input_projection = nn.Linear(input_dim, config.d_model)
        self.position = PositionEncoding(config.d_model, max(512, config.window_length))
        layer = nn.TransformerEncoderLayer(
            d_model=config.d_model,
            nhead=config.nhead,
            dim_feedforward=config.feedforward,
            dropout=config.dropout,
            batch_first=True,
            activation="relu",
            norm_first=False,
        )
        self.temporal_encoder = nn.TransformerEncoder(layer, num_layers=config.layers)
        self.ball_value_projection = nn.Linear(input_dim, config.d_model)
        self.temporal_norm = nn.LayerNorm(config.d_model)
        self.ball_feature_norm = nn.LayerNorm(config.d_model)
        self.ball_residual_projection = nn.Linear(config.d_model, config.d_model)
        self.residual_dropout = nn.Dropout(config.dropout)
        self.residual_norm = nn.LayerNorm(config.d_model)
        self.classifier = nn.Sequential(
            nn.Linear(config.d_model, config.hidden),
            nn.ReLU(),
            nn.Dropout(config.dropout),
            nn.Linear(config.hidden, num_classes),
        )
        centers_t = torch.as_tensor(centers, dtype=torch.float32)
        self.register_buffer("ball_centers", centers_t)
        self.register_buffer("_center_norms", centers_t.square().sum(-1), persistent=False)
        self.register_buffer("_center_transpose", centers_t.T.contiguous(), persistent=False)
        self.top_k = config.top_k
        self._cached_values = None

    @staticmethod
    def pool(x, mask):
        if mask is None:
            return x.mean(dim=1)
        weights = mask.unsqueeze(-1).to(x.dtype)
        return (x * weights).sum(dim=1) / weights.sum(dim=1).clamp_min(1.0)

    def forward(self, x, mask=None):
        if mask is not None and bool(mask.all()):
            mask = None
        encoded = self.temporal_encoder(
            self.position(self.input_projection(x)),
            src_key_padding_mask=None if mask is None else ~mask,
        )
        d = (x.square().sum(-1, keepdim=True) + self._center_norms - 2 * (x @ self._center_transpose)).clamp_min_(0.0)
        selected_distances, indices = torch.topk(d, k=self.top_k, dim=-1, largest=False)
        weights = torch.softmax(-selected_distances.sqrt_(), dim=-1)
        if self._cached_values is None:
            self._cached_values = self.ball_value_projection(self.ball_centers)
        matched = (weights.unsqueeze(-1) * self._cached_values[indices]).sum(dim=-2)
        temporal = self.temporal_norm(self.pool(encoded, mask))
        granular = self.ball_feature_norm(self.pool(matched, mask))
        combined = self.residual_norm(temporal + self.residual_dropout(self.ball_residual_projection(granular)))
        return self.classifier(combined)


@torch.inference_mode()
def predict_behavior(
    rows: pd.DataFrame,
    checkpoint: dict,
    class_alias_map: Optional[Dict[str, str]] = None,
) -> Tuple[str, float, Tuple[str, str, str]]:
    """Run inference on the first complete 32-frame window and return (class_id, confidence, stages)."""
    config = ModelConfig(**checkpoint["config"])
    frames = sorted(rows["frame_index"].unique())[: config.window_length]
    if len(frames) < config.window_length:
        raise ValueError(f"Window requires {config.window_length} frames")

    observations = rows[rows["frame_index"].isin(frames)]
    raw_features = extract_pair_features(observations)
    features = PairScaler(**checkpoint["scaler"]).transform(raw_features)
    state = checkpoint["state_dict"]
    raw_classes = checkpoint["class_names"]

    model = TrajectoryClassifier(config, len(ALL_FEATURES), len(raw_classes), state["ball_centers"])
    model.load_state_dict(state)
    model.eval()

    probs = model(torch.from_numpy(features[None, ...]), None).softmax(dim=-1)[0]
    idx = int(probs.argmax())
    raw_name = raw_classes[idx]
    class_id = class_alias_map.get(raw_name, CLASS_IDS[idx]) if class_alias_map else CLASS_IDS[idx]
    return class_id, float(probs[idx]), get_stage_sequence(class_id)
