import json

from fastapi.testclient import TestClient
import pandas as pd
import pytest

from app.trajectory.api import app, load_checkpoint
from app.trajectory.data import DEFAULT_CONFIG, PRESETS
from app.vendor.double_99.intent_classifier import predict_behavior
from app.vendor.double_99.stage_mapping import CLASS_IDS, get_stage_sequence
from tools.trajectory_demo import generate


@pytest.fixture(scope="module")
def training(tmp_path_factory):
    return generate(tmp_path_factory.mktemp("trajectories"))


@pytest.fixture()
def api(training, monkeypatch):
    monkeypatch.setenv("TRAJECTORY_CONFIG", str(training))
    for key in ("TRAJECTORY_SAMPLES_CSV", "TRAJECTORY_CHECKPOINT"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("TRAJECTORY_LOCAL_LABELS", str(DEFAULT_CONFIG.with_name("local_labels.example.json")))
    with TestClient(app, base_url="http://testserver/api/trajectory/") as client:
        yield client


def test_all_presets_and_unordered_json_use_real_classifier(api, training):
    response = api.get("presets")
    assert response.status_code == 200
    data = response.json()
    assert data["data_source"] == "synthetic"
    assert [p["preset_id"] for p in data["presets"]] == list(PRESETS)
    path = training.parent / "model.pt"
    checkpoint = load_checkpoint(path, path.stat().st_mtime_ns)
    seen = set()
    for expected, preset in zip(CLASS_IDS, data["presets"]):
        rows = preset["rows"]
        assert len(rows) == 64
        expected_id, score, stages = predict_behavior(pd.DataFrame(rows), checkpoint, {})
        assert expected_id == expected
        for payload in ({"preset_id": preset["preset_id"]}, {"rows": rows[::-1]}):
            result = api.post("classify", json=payload)
            assert result.status_code == 200
            assert result.json() == {
                "class_id": expected_id, "confidence": pytest.approx(score, abs=1e-6),
                "stages": list(stages),
            }
        seen.add(expected_id)
    assert seen == set(CLASS_IDS)


def test_renamed_csv_external_labels_and_nonidentity_aliases(api, training, tmp_path, monkeypatch):
    csv = tmp_path / "source.csv"
    df = pd.read_csv(training.parent / "samples.csv")
    names = {column: f"source_{i}" for i, column in enumerate(df.columns)}
    df.rename(columns=names).sample(frac=1, random_state=8).to_csv(csv, index=False)
    labels = tmp_path / "labels.json"
    mapping = {
        "class_display_zh": {"CLASS_04": "custom A"},
        "stage_display_zh": {},
        "csv_column_rename": {v: k for k, v in names.items()},
        "raw_to_class_id": dict(zip(CLASS_IDS, CLASS_IDS[1:] + CLASS_IDS[:1])),
    }
    labels.write_text(json.dumps(mapping), encoding="utf-8")
    monkeypatch.setenv("TRAJECTORY_SAMPLES_CSV", str(csv))
    monkeypatch.setenv("TRAJECTORY_LOCAL_LABELS", str(labels))
    public = api.get("labels").json()
    assert public["class_display_zh"]["CLASS_04"] == "custom A"
    assert not {"csv_column_rename", "raw_to_class_id", "class_alias_map"}.intersection(public)
    assert len(api.get("presets").json()["presets"]) == 11
    result = api.post("classify", json={"preset_id": "PRESET_03"}).json()
    assert result["class_id"] == "CLASS_04"
    assert result["stages"] == list(get_stage_sequence("CLASS_04"))
    mapping["class_display_zh"]["CLASS_04"] = "custom B"
    mapping["raw_to_class_id"] = {"CLASS_01": "CLASS_11"}
    labels.write_text(json.dumps(mapping), encoding="utf-8")
    assert api.get("labels").json()["class_display_zh"]["CLASS_04"] == "custom B"
    assert api.post("classify", json={"preset_id": "PRESET_03"}).json()["detail"] == "INVALID_ALIAS_MAP"


def test_configurable_group_order_and_first_window(api, training, tmp_path, monkeypatch):
    df = pd.read_csv(training.parent / "samples.csv")
    df = pd.concat([df, df[df.frame_index == 31].assign(frame_index=32, timestamp=8)])
    df["preset_id"] = "session_" + df["preset_id"]
    df.rename(columns={"preset_id": "session"}).to_csv(tmp_path / "sessions.csv", index=False)
    config = tmp_path / "config.json"
    config.write_text(json.dumps({
        "checkpoint": str(training.parent / "model.pt"),
        "local_labels": str(DEFAULT_CONFIG.with_name("local_labels.example.json")),
        "samples_csv": "sessions.csv", "preset_column": "session",
        "preset_groups": ["session_" + p for p in PRESETS[::-1]],
    }), encoding="utf-8")
    monkeypatch.setenv("TRAJECTORY_CONFIG", str(config))
    preset = api.get("presets").json()["presets"][0]
    assert preset["rows"][-1]["frame_index"] == 31
    assert api.post("classify", json={"preset_id": "PRESET_01"}).json()["class_id"] == "CLASS_11"


def test_missing_labels_shuffled_groups_and_incomplete_leading_frame(api, training, tmp_path, monkeypatch):
    original = api.get("presets").json()["presets"]
    df = pd.read_csv(training.parent / "samples.csv")
    df = pd.concat([df, df.iloc[:1].assign(frame_index=-1, timestamp=-0.25)])
    df["preset_id"] = df["preset_id"].str.replace("PRESET", "CLASS")
    csv = tmp_path / "shuffled.csv"
    df.sample(frac=1, random_state=13).to_csv(csv, index=False)
    monkeypatch.setenv("TRAJECTORY_LOCAL_LABELS", str(tmp_path / "missing.json"))
    monkeypatch.setenv("TRAJECTORY_SAMPLES_CSV", str(csv))
    assert api.get("labels").json()["class_display_zh"] == {}
    for raw, preset in zip(original, api.get("presets").json()["presets"], strict=True):
        pd.testing.assert_frame_equal(pd.DataFrame(raw["rows"]), pd.DataFrame(preset["rows"]))
    assert api.post("classify", json={"preset_id": "PRESET_01"}).json()["class_id"] == "CLASS_01"


@pytest.mark.parametrize("alter", [
    lambda r: r.pop(), lambda r: r.append(r[0]), lambda r: r[0].pop("ref_pos_x"),
    lambda r: r[0].update(agent_id="B"), lambda r: r[0].update(frame_index=-1),
    lambda r: r[1].update(timestamp=2), lambda r: [x.update(timestamp=0) for x in r[2:4]],
    lambda r: r[1].update(ref_pos_x=10), lambda r: r[1].update(has_ref_node=0),
    lambda r: r[0].update(pos_x=None), lambda r: r[0].update(has_ref_node=2),
])
def test_rejects_invalid_windows(api, alter):
    rows = api.get("presets").json()["presets"][0]["rows"]
    alter(rows)
    result = api.post("classify", json={"rows": rows})
    assert result.status_code == 422 and result.json()["detail"] == "INVALID_WINDOW"


def test_direct_rows_without_csv_and_missing_weights(api, monkeypatch, tmp_path):
    rows = api.get("presets").json()["presets"][0]["rows"]
    for i, row in enumerate(rows):
        row.update(agent_id=i % 2, has_ref_node=False)
    monkeypatch.setenv("TRAJECTORY_SAMPLES_CSV", str(tmp_path / "missing.csv"))
    assert api.get("presets").status_code == 503
    assert api.post("classify", json={"rows": rows}).status_code == 200
    for payload in ({}, {"rows": rows, "preset_id": "PRESET_01"}, {"preset_id": "../x"},
                    {"preset_id": "PRESET_01", "checkpoint": "model.pt"}):
        assert api.post("classify", json=payload).status_code == 422
    monkeypatch.setenv("TRAJECTORY_CHECKPOINT", str(tmp_path / "missing.pt"))
    result = api.post("classify", json={"rows": rows})
    assert result.status_code == 503 and result.json()["detail"] == "CHECKPOINT_UNAVAILABLE"
