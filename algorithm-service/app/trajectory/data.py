"""Configuration, CSV import and the common 32-frame input contract."""

from dataclasses import dataclass
from functools import lru_cache
import json
import os
from pathlib import Path

import numpy as np
import pandas as pd
from fastapi import HTTPException


DEFAULT_CONFIG = Path(__file__).resolve().parents[2] / "config" / "trajectory.json"
PRESETS = tuple(f"PRESET_{i:02d}" for i in range(1, 12))
COLUMNS = ("frame_index", "timestamp", "agent_id", "pos_x", "pos_y",
           "ref_pos_x", "ref_pos_y", "has_ref_node")
SHARED = ["timestamp", "ref_pos_x", "ref_pos_y", "has_ref_node"]
PUBLIC_LABELS = ("class_display_zh", "stage_display_zh", "preset_display_zh", "ui_zh")


def read_object(path: Path, code: str) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
        if isinstance(value, dict):
            return value
    except (OSError, ValueError):
        pass
    raise HTTPException(503, code)


@dataclass(frozen=True)
class Settings:
    checkpoint: Path
    csv: Path
    labels: dict
    group_column: str
    groups: tuple[str, ...]
    encoding: str
    synthetic: bool


def settings() -> Settings:
    path = Path(os.getenv("TRAJECTORY_CONFIG", DEFAULT_CONFIG)).resolve()
    config = read_object(path, "INVALID_CONFIG")

    def resolve(key: str) -> Path:
        value = os.getenv("TRAJECTORY_" + key.upper(), config.get(key))
        if not isinstance(value, str) or not value.strip():
            raise HTTPException(503, "INVALID_CONFIG")
        return (path.parent / value).resolve()

    label_path = resolve("local_labels") if os.getenv("TRAJECTORY_LOCAL_LABELS") or config.get("local_labels") else None
    labels = read_object(label_path, "INVALID_LABELS") if label_path and label_path.exists() else {}
    labels.setdefault("raw_to_class_id", labels.get("class_alias_map", {}))
    for key in (*PUBLIC_LABELS, "csv_column_rename", "raw_to_class_id"):
        mapping = labels.get(key, {})
        if not isinstance(mapping, dict) or not all(isinstance(v, str) for v in mapping.values()):
            raise HTTPException(503, "INVALID_LABELS")
    column = config.get("preset_column", "preset_id")
    groups = config.get("preset_groups", [])
    encoding = config.get("csv_encoding", "utf-8-sig")
    if not (isinstance(column, str) and isinstance(encoding, str) and isinstance(groups, list)):
        raise HTTPException(503, "INVALID_CONFIG")
    groups = tuple(str(g) for g in groups)
    if groups and (len(groups) != 11 or len(set(groups)) != 11):
        raise HTTPException(503, "INVALID_CONFIG")
    return Settings(resolve("checkpoint"), resolve("samples_csv"), labels, column, groups,
                    encoding, config.get("synthetic") is True)


def aligned_window(rows: pd.DataFrame) -> pd.DataFrame:
    """Reject incomplete or conflicting pairs before the model reads agent A's clock."""
    if len(rows) != 64 or not set(COLUMNS).issubset(rows.columns) or rows.columns.has_duplicates:
        raise ValueError("INVALID_WINDOW")
    df = rows.loc[:, list(COLUMNS)].copy()
    ids = df["agent_id"]
    if (ids.isna().any() or ids.nunique() != 2 or
            not (ids.map(lambda x: isinstance(x, str) and bool(x.strip())).all() or
                 ids.map(lambda x: type(x) is int).all())):
        raise ValueError("INVALID_WINDOW")
    for name in COLUMNS:
        if name != "agent_id":
            df[name] = pd.to_numeric(df[name], errors="raise")
    if not np.isfinite(df.drop(columns="agent_id").to_numpy(dtype=float)).all():
        raise ValueError("INVALID_WINDOW")
    if not df["has_ref_node"].isin([0, 1]).all() or (df["frame_index"] % 1 != 0).any():
        raise ValueError("INVALID_WINDOW")
    df["has_ref_node"] = df["has_ref_node"].astype(int)
    df = df.sort_values(["frame_index", "agent_id"]).reset_index(drop=True)
    a, b = df.iloc[::2].reset_index(drop=True), df.iloc[1::2].reset_index(drop=True)
    dt = np.diff(a["timestamp"].to_numpy(dtype=float))
    if (a["frame_index"].nunique() != 32 or a["agent_id"].nunique() != 1 or
            b["agent_id"].nunique() != 1 or
            not a[["frame_index", *SHARED]].equals(b[["frame_index", *SHARED]]) or
            not np.isfinite(dt).all() or not (dt > 0).all()):
        raise ValueError("INVALID_WINDOW")
    return df


@lru_cache(maxsize=2)
def _read_presets(path: Path, modified: int, encoding: str, rename: tuple, aliases: tuple,
                  column: str, groups: tuple[str, ...]) -> dict[str, pd.DataFrame]:
    # The file timestamp is part of the cache key. Never return a path supplied by HTTP.
    names = dict(rename)
    source_column = next((k for k, v in rename if v == column), column)
    try:
        table = pd.read_csv(path, encoding=encoding, dtype={source_column: str}).rename(columns=names)
    except (OSError, UnicodeError, LookupError, pd.errors.ParserError, pd.errors.EmptyDataError):
        raise HTTPException(503, "CSV_UNAVAILABLE") from None
    if (table.columns.has_duplicates or column not in table or
            not set(COLUMNS).issubset(table.columns)):
        raise HTTPException(503, "INVALID_PRESETS")
    if not groups:
        groups = tuple(table[column].dropna().unique())
        if len(groups) != 11:
            raise HTTPException(503, "INVALID_PRESETS")
    # Numbered and mapped groups have a canonical order even for shuffled CSVs.
    lookup = dict(aliases)
    for keys in (PRESETS, tuple(p.replace("PRESET", "CLASS") for p in PRESETS),
                 tuple(str(i) for i in range(1, 12)), tuple(f"{i:02d}" for i in range(1, 12))):
        if set(groups) == set(keys):
            groups = keys
            break
    else:
        if any(g in lookup for g in groups):
            by_class = {lookup.get(g): g for g in groups}
            ids = tuple(p.replace("PRESET", "CLASS") for p in PRESETS)
            if set(by_class) != set(ids):
                raise HTTPException(503, "INVALID_ALIAS_MAP")
            groups = tuple(by_class[k] for k in ids)
    windows = {}
    try:
        for preset, group in zip(PRESETS, groups):
            sample = table.loc[table[column] == group, list(COLUMNS)].copy()
            sample["frame_index"] = pd.to_numeric(sample["frame_index"])
            sample = sample.sort_values("frame_index", kind="stable")
            # Skip partial leading pairs. Never stitch across an invalid frame.
            ordered = list(sample.groupby("frame_index", sort=False).indices.values())
            for start in range(len(ordered) - 31):
                block = ordered[start:start + 32]
                if any(len(pair) != 2 for pair in block):
                    continue
                try:
                    windows[preset] = aligned_window(sample.iloc[np.concatenate(block)])
                    break
                except (TypeError, ValueError, OverflowError):
                    continue
            else:
                raise ValueError("INVALID_WINDOW")
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(503, "INVALID_PRESETS") from None
    return windows


def presets(cfg: Settings) -> dict[str, pd.DataFrame]:
    try:
        modified = cfg.csv.stat().st_mtime_ns
    except OSError:
        raise HTTPException(503, "CSV_UNAVAILABLE") from None
    rename = tuple(cfg.labels.get("csv_column_rename", {}).items())
    aliases = tuple(cfg.labels["raw_to_class_id"].items())
    return _read_presets(cfg.csv, modified, cfg.encoding, rename, aliases, cfg.group_column, cfg.groups)
