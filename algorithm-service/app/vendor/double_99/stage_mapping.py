"""11-class trajectory behavior classification -> 3-stage visualization state machine."""

# Abstract class IDs (mapped to display labels via external local_labels.json at runtime)
CLASS_IDS = (
    "CLASS_01", "CLASS_02", "CLASS_03", "CLASS_04",
    "CLASS_05", "CLASS_06", "CLASS_07", "CLASS_08",
    "CLASS_09", "CLASS_10", "CLASS_11",
)

# 3-stage state machine transitions per class (Stage 1 -> Stage 2 -> Stage 3)
STAGE_TRANSITIONS = {
    "CLASS_01": ("MODE_CRUISE", "MODE_ARC_FORMATION", "MODE_HOLD_FORMATION"),
    "CLASS_02": ("MODE_CRUISE", "MODE_CONTINUOUS_OBS", "MODE_KEEP_CRUISE"),
    "CLASS_03": ("MODE_ARC_FORMATION", "MODE_SHOW_AVOIDANCE", "MODE_RESUME_CRUISE"),
    "CLASS_04": ("MODE_CRUISE", "MODE_PERIMETER_OBS", "MODE_KEEP_CRUISE"),
    "CLASS_05": ("MODE_CRUISE", "MODE_ARC_FORMATION", "MODE_RESUME_CRUISE"),
    "CLASS_06": ("MODE_CRUISE", "MODE_CONTINUOUS_OBS", "MODE_KEEP_CRUISE"),
    "CLASS_07": ("MODE_CRUISE", "MODE_ARC_FORMATION", "MODE_HOLD_FORMATION"),
    "CLASS_08": ("MODE_ARC_FORMATION", "MODE_COOP_CONVERGE", "MODE_SHOW_RESULT"),
    "CLASS_09": ("MODE_ARC_FORMATION", "MODE_COOP_CONVERGE", "MODE_SHOW_RESULT"),
    "CLASS_10": ("MODE_CRUISE", "MODE_CONTINUOUS_OBS", "MODE_KEEP_CRUISE"),
    "CLASS_11": ("MODE_CRUISE", "MODE_ARC_FORMATION", "MODE_HOLD_FORMATION"),
}


def get_stage_sequence(class_id: str) -> tuple[str, str, str]:
    """Return the 3-stage state sequence for a predicted class ID."""
    if class_id not in STAGE_TRANSITIONS:
        raise KeyError(f"Unknown class_id: {class_id}")
    return STAGE_TRANSITIONS[class_id]
