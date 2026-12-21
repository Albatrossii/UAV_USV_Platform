"""Install only the pinned model and SAN60 runtime from the v2026.12.19 Windows release ZIP."""
import argparse
import hashlib
from pathlib import Path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1] / ".local-tools"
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("release_zip", type=Path)
    args = parser.parse_args()
    collector = ROOT / "san60-interpolation" / "cpp_collector"
    with ZipFile(args.release_zip) as archive:
        for member, expected in FILES.items():
            if archive.getinfo(member).file_size > 50_000_000:
                raise ValueError(f"Unexpected file size: {member}")
            data = archive.read(member)
            if hashlib.sha256(data).hexdigest() != expected:
                raise ValueError(f"Checksum mismatch: {member}")
            name = Path(member).name
            folder = ROOT / "green-boat" if name.endswith(".pt") else collector
            install(folder / name, data)
            if name == "ei2d_worker.exe":
                # The release searches only J: for its DLL. Use a separate relocatable copy.
                original = r"J:\SAN60电子探测仪\ei2d.dll".encode("utf-16le")
                local = r".\ei2d.dll".encode("utf-16le")
                if data.count(original) != 1:
                    raise ValueError("Unknown worker version")
                install(collector / "ei2d_local.exe", data.replace(original, local.ljust(len(original), b"\0")))
    print("Green boat model and SAN60 interpolation files are ready.")


if __name__ == "__main__":
    main()
