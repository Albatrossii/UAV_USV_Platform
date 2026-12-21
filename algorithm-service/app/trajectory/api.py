"""Loopback inference service. Public access goes through the authenticated Spring API."""

from functools import lru_cache
import math
from pathlib import Path
from threading import Lock

from fastapi import FastAPI, HTTPException, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
import numpy as np
import pandas as pd
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat
import torch

from app.vendor.double_99 import intent_classifier
from app.vendor.double_99.stage_mapping import CLASS_IDS, get_stage_sequence
from .data import PRESETS, PUBLIC_LABELS, aligned_window, presets, settings


app = FastAPI(title="Trajectory classification")
PREFIX = "/api/trajectory"
inference_lock = Lock()


class Observation(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    frame_index: int
    timestamp: FiniteFloat
    agent_id: int | str
    pos_x: FiniteFloat
    pos_y: FiniteFloat
    ref_pos_x: FiniteFloat
    ref_pos_y: FiniteFloat
    has_ref_node: int | bool


class ClassifyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    rows: list[Observation] | None = Field(None, min_length=64, max_length=64)
    preset_id: str | None = None


class Prediction(BaseModel):
    class_id: str
    confidence: float = Field(ge=0, le=1)
    stages: tuple[str, str, str]


@app.exception_handler(RequestValidationError)
async def invalid_request(request, exc):
    return JSONResponse({"detail": "INVALID_WINDOW"}, status_code=422)


@lru_cache(maxsize=1)
def load_checkpoint(path: Path, modified: int) -> dict:
    try:
        checkpoint = torch.load(path, map_location="cpu", weights_only=True)
        cfg = intent_classifier.ModelConfig(**checkpoint["config"])
        names = checkpoint["class_names"]
        dimension = len(intent_classifier.ALL_FEATURES)
        if (cfg.window_length != 32 or len(names) != 11 or len(set(names)) != 11
                or not all(isinstance(name, str) for name in names)
                or checkpoint["state_dict"]["ball_centers"].shape[1] != dimension):
            raise ValueError()
        for key in ("means", "scales"):
            data = np.asarray(checkpoint["scaler"][key])
            if (data.shape != (dimension,) or not np.isfinite(data).all()
                    or (key == "scales" and (data <= 0).any())):
                raise ValueError()
        return checkpoint
    except OSError:
        raise HTTPException(503, "CHECKPOINT_UNAVAILABLE") from None
    except Exception:
        # PyTorch errors can contain private paths and original class names.
        raise HTTPException(503, "INVALID_CHECKPOINT") from None


@app.get(PREFIX + "/labels")
def labels(response: Response):
    config = settings()
    response.headers["X-Trajectory-Weights"] = "synthetic" if config.synthetic else "configured"
    return {key: config.labels.get(key, {}) for key in PUBLIC_LABELS}


@app.get(PREFIX + "/presets")
def list_presets():
    config = settings()
    return {
        "data_source": "synthetic" if config.synthetic else "csv",
        "presets": [{"preset_id": key, "rows": rows.to_dict(orient="records")}
                    for key, rows in presets(config).items()],
    }


@app.post(PREFIX + "/classify")
def classify(payload: ClassifyRequest) -> Prediction:
    if (payload.rows is None) == (payload.preset_id is None):
        raise HTTPException(422, "INVALID_REQUEST")
    config = settings()
    if payload.rows is not None:
        try:
            rows = aligned_window(pd.DataFrame([row.model_dump() for row in payload.rows]))
        except (TypeError, ValueError, OverflowError):
            raise HTTPException(422, "INVALID_WINDOW") from None
    else:
        if payload.preset_id not in PRESETS:
            raise HTTPException(422, "INVALID_PRESET")
        rows = presets(config)[payload.preset_id]

    try:
        modified = config.checkpoint.stat().st_mtime_ns
    except OSError:
        raise HTTPException(503, "CHECKPOINT_UNAVAILABLE") from None
    with inference_lock:
        checkpoint = load_checkpoint(config.checkpoint, modified)
        aliases = config.labels["raw_to_class_id"]
        names = checkpoint["class_names"]
        if not aliases and set(names) == set(CLASS_IDS):
            aliases = {name: name for name in names}
        if aliases and (set(aliases) != set(names) or set(aliases.values()) != set(CLASS_IDS)):
            raise HTTPException(503, "INVALID_ALIAS_MAP")
        try:
            class_id, confidence, stages = intent_classifier.predict_behavior(
                rows, checkpoint, class_alias_map=aliases)
        except (ValueError, FloatingPointError, np.linalg.LinAlgError):
            raise HTTPException(422, "INVALID_WINDOW") from None
        except (KeyError, RuntimeError, IndexError, TypeError, AttributeError):
            raise HTTPException(503, "INVALID_CHECKPOINT") from None
    if (not math.isfinite(confidence) or not 0 <= confidence <= 1
            or class_id not in CLASS_IDS or stages != get_stage_sequence(class_id)):
        raise HTTPException(503, "INVALID_PREDICTION")
    return Prediction(class_id=class_id, confidence=confidence, stages=stages)
