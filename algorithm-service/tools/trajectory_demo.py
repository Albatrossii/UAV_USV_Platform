"""Build isolated, reproducible smoke-test inputs. Never used as a runtime fallback."""

import argparse
import json
from pathlib import Path

import numpy as np
import pandas as pd
import torch

from app.trajectory.data import DEFAULT_CONFIG, PRESETS
from app.vendor.double_99.intent_classifier import (
    ALL_FEATURES, ModelConfig, TrajectoryClassifier, extract_pair_features,
)
from app.vendor.double_99.stage_mapping import CLASS_IDS


def sample(index: int, variant: int) -> pd.DataFrame:
    """A family of abstract two-curve drawings with no real-world class semantics."""
    u = np.linspace(0, 1, 32)
    phase = index * 0.75 + variant * 0.015
    angle = (1.2 + index * 0.32) * np.pi * u + phase
    a = 5 * np.cos(phase) + 8 * np.sin(angle)
    b = 6 * np.cos(angle + 0.4) + (index - 5) * u
    return pd.concat([
        pd.DataFrame(dict(
            preset_id=PRESETS[index], frame_index=np.arange(32), timestamp=0.25 * np.arange(32),
            agent_id=agent, pos_x=50 * u + side * a, pos_y=b + side * (7 + 2 * np.sin(angle)),
            ref_pos_x=25.0, ref_pos_y=0.0, has_ref_node=1,
        ))
        for agent, side in (("A", 1), ("B", -1))
    ], ignore_index=True)


def generate(output: Path) -> Path:
    output.mkdir(parents=True, exist_ok=True)
    config_path = output / "trajectory.json"
    if any((output / name).exists() for name in ("trajectory.json", "samples.csv", "model.pt")):
        raise FileExistsError("Choose an empty directory with --out")
    torch.manual_seed(42)
    torch.set_num_threads(2)
    # Reserve variant 0 for playback. Training sees only the neighboring curves.
    pd.concat([sample(i, 0) for i in range(11)]).to_csv(output / "samples.csv", index=False)
    raw = np.stack([extract_pair_features(sample(i, v))
                    for i in range(11) for v in (-2, -1, 1, 2)])
    means = raw.mean(axis=(0, 1))
    scales = raw.std(axis=(0, 1)).clip(min=1e-5)
    features = torch.tensor((raw - means) / scales, dtype=torch.float32)
    cfg = ModelConfig(dropout=0.0)
    targets = torch.arange(11).repeat_interleave(4)
    centers = features[::4, 15].clone()
    model = TrajectoryClassifier(cfg, len(ALL_FEATURES), 11, centers)
    optimizer = torch.optim.AdamW(model.parameters(), lr=0.005)
    for _ in range(65):
        optimizer.zero_grad()
        # The supplied inference model normally caches projections for one forward pass.
        model._cached_values = None
        loss = torch.nn.functional.cross_entropy(model(features), targets)
        loss.backward()
        optimizer.step()
    torch.save({
        "config": cfg.to_dict(),
        "scaler": {"means": means.tolist(), "scales": scales.tolist()},
        "class_names": list(CLASS_IDS),
        "state_dict": model.state_dict(),
        "synthetic": True,
    }, output / "model.pt")
    config_path.write_text(json.dumps({
        "checkpoint": "model.pt", "samples_csv": "samples.csv", "synthetic": True,
        "local_labels": str(DEFAULT_CONFIG.with_name("local_labels.json")),
    }, indent=2), encoding="utf-8")
    return config_path


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, default=Path("trajectory-local/synthetic"))
    print(generate(parser.parse_args().out).resolve())
