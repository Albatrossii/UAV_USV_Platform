"""Verify and deploy the bundled sensor assets, or restore them from the original release."""
import argparse
from contextlib import nullcontext
import hashlib
from pathlib import Path
import subprocess
import sys
from zipfile import ZipFile

EXTRAS = Path(__file__).resolve().parent
ROOT = EXTRAS.parent / ".local-tools"
BUNDLED = EXTRAS / "sensor-assets"
GATEWAY = EXTRAS.parent / "vehicle-gateway"
FILES = {
    "UAV_USV_Platform/extras/green-boat/catkin_ws/src/uav02_onboard_vision/models/green_boat_v3.pt": "f087d37907ba756561b02f423bd60d6178299eaf3f3737a2153cc5833bf57275",
    "SAN60电子探测仪/ei2d.dll": "ba90ba1297d00357e2994a42e89c5b1c4471420cde39556620b63904aef5762f",
    "SAN60电子探测仪/cpp_collector/ei2d_worker.exe": "9e53dddd8e612926465ed89eb98c059e850cbb6282839ce56c831fdba68ce2ec",
    "SAN60电子探测仪/cpp_collector/libiomp5md.dll": "8a90e1e81634eae33d65d34a1bc9e02a8f424df2f3ef203069c4f2e632e6fe65",
    "SAN60电子探测仪/cpp_collector/libmkl.dll": "e63825ac3f5f1c3b8582e373591157132aca4f6f922a7c4f76bfbab71e8871e2",
    "SAN60电子探测仪/cpp_collector/vcomp140.dll": "2b35b1082b95244a34efdfacf2ac6f252b7fc5189671715963fa685507e2ff2f",
    "SAN60电子探测仪/cpp_collector/vcruntime140.dll": "642ae52687a7a6bfb03d0b20dc7e07f4b11ceca634f7eb7ba184d6711ab51a51"
}


def install(target, data):
    if target.exists():
        if target.read_bytes() != data:
            raise ValueError(f"Existing file differs: {target}. Use a fresh installation directory.")
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("xb") as output:
        output.write(data)


def deploy(release_zip=None):
    collector = ROOT / "san60-interpolation" / "cpp_collector"
    with (ZipFile(release_zip) if release_zip else nullcontext()) as archive:
        for member, expected in FILES.items():
            name = Path(member).name
            source = BUNDLED / ("green-boat" if name.endswith(".pt") else "san60-win-x64") / name
            size = archive.getinfo(member).file_size if archive else source.stat().st_size
            if size > 50_000_000:
                raise ValueError(f"Unexpected file size: {member}")
            data = archive.read(member) if archive else source.read_bytes()
            if hashlib.sha256(data).hexdigest() != expected:
                raise ValueError(f"Checksum mismatch: {member}")
            folder = ROOT / "green-boat" if name.endswith(".pt") else collector
            install(folder / name, data)
            if name == "ei2d_worker.exe":
                # The release searches only J: for its DLL. Use a separate relocatable copy.
                original = r"J:\SAN60电子探测仪\ei2d.dll".encode("utf-16le")
                local = r".\ei2d.dll".encode("utf-16le")
                if data.count(original) != 1:
                    raise ValueError("Unknown worker version")
                install(collector / "ei2d_local.exe", data.replace(original, local.ljust(len(original), b"\0")))
    print("Green boat model and SAN60 interpolation files are ready.", flush=True)


def prepare_venv(folder, requirements, *options):
    python = folder / "Scripts" / "python.exe"
    first_install = not python.is_file()
    if first_install:
        subprocess.run([sys.executable, "-m", "venv", str(folder)], check=True)
    print(f"Preparing {folder.relative_to(EXTRAS.parent)} ...", flush=True)
    verbosity = ["--progress-bar", "off"] if first_install else ["--quiet"]
    pip = [str(python), "-m", "pip", "install", "--disable-pip-version-check", "--no-input", *verbosity]
    subprocess.run([*pip, "-r", str(requirements), *options], check=True)
    return pip


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("release_zip", nargs="?", type=Path, help="Optional v2026.12.19 Windows release ZIP")
    parser.add_argument("--prepare", action="store_true", help="Also prepare the two local Python environments")
    args = parser.parse_args()
    if args.prepare and (sys.platform != "win32" or sys.maxsize < 2**32 or not (3, 10) <= sys.version_info[:2] <= (3, 12)):
        parser.error("Preparing the Windows runtime requires 64-bit Python 3.10, 3.11 or 3.12.")
    deploy(args.release_zip)
    if args.prepare:
        pip = prepare_venv(ROOT / "green-boat" / "venv", EXTRAS / "green-boat" / "web_adapter" / "requirements.txt",
                           "--extra-index-url", "https://download.pytorch.org/whl/cpu")
        # The joint launcher also checks the platform's base scientific packages.
        # Resolve these against the normal Python index, after pinning NumPy.
        subprocess.run([*pip, "-r", str(EXTRAS.parent / "algorithm-service" / "requirements.txt")], check=True)
        prepare_venv(GATEWAY / ".venv", GATEWAY / "requirements.txt")
        print("Local recognition and ground station environments are ready.")


if __name__ == "__main__":
    main()
