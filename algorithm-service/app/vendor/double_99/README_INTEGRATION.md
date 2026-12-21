# Dual-Agent Trajectory Classifier Integration Spec

## Overview
This package provides a clean, decoupled inference & 3-stage state-machine interface for an 11-class dual-agent trajectory behavior classifier (`PyTorch` Transformer + Granular-Ball residual encoder).

## Files
- `intent_classifier.py`: Feature extraction (`45` kinematic features over a `32`-frame window), scaler, `TrajectoryClassifier`, and `predict_behavior(rows, checkpoint, class_alias_map)`.
- `stage_mapping.py`: Maps `CLASS_01`..`CLASS_11` to a 3-stage visualization sequence `(stage1, stage2, stage3)`.

## Integration Contract
1. **Input DataFrame (`rows`)**:
   Required columns: `frame_index`, `timestamp`, `agent_id` (2 synchronized agents), `pos_x`, `pos_y`, `ref_pos_x`, `ref_pos_y`, `has_ref_node`.
2. **Output**:
   `(class_id, confidence, (stage1, stage2, stage3))`
   - `class_id`: `"CLASS_01"` .. `"CLASS_11"`
   - `stages`: 3-tuple of abstract state tokens (e.g., `("MODE_CRUISE", "MODE_ARC_FORMATION", "MODE_HOLD_FORMATION")`)
3. **Display Localization**:
   Load your own `local_labels.json` on the host side to map `CLASS_01`..`CLASS_11` and `MODE_*` tokens to UI display strings.
