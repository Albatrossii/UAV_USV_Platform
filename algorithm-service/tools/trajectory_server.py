"""Start the standalone loopback API with either configured data or explicit test data."""

import argparse
import os
from pathlib import Path

import uvicorn


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8096)
    opts = parser.add_mutually_exclusive_group()
    opts.add_argument("--config", type=Path)
    opts.add_argument("--synthetic", action="store_true")
    args = parser.parse_args()
    os.environ.setdefault("OMP_NUM_THREADS", "2")

    if args.synthetic:
        from tools.trajectory_demo import generate

        folder = Path(__file__).resolve().parents[1] / "trajectory-local" / "synthetic"
        config = folder / "trajectory.json"
        if not config.is_file():
            generate(folder)
        for key in ("TRAJECTORY_CHECKPOINT", "TRAJECTORY_SAMPLES_CSV", "TRAJECTORY_LOCAL_LABELS"):
            os.environ.pop(key, None)
        os.environ["TRAJECTORY_CONFIG"] = str(config)
        print("Synthetic test data and weights only.")
    elif args.config:
        os.environ["TRAJECTORY_CONFIG"] = str(args.config.resolve())

    uvicorn.run("app.trajectory.api:app", host="127.0.0.1", port=args.port)


if __name__ == "__main__":
    main()
