"""Package authorized local raster map tiles for the ground-station web page."""

import argparse
from contextlib import closing
from dataclasses import dataclass
import json
import math
from pathlib import Path
import re
import sqlite3
import sys
import tempfile


PROJECT_ROOT = Path(__file__).resolve().parents[1]
DESTINATION = PROJECT_ROOT / "frontend/public/ground-station/offline-map"
MAX_ZOOM = 23
MAX_TILE_BYTES = 8 * 1024 * 1024
# QGC's Bing layers use the same Web Mercator tile grid.
QGC_PROVIDERS = {"Bing Hybrid": "hybrid", "Bing Road": "street", "Bing Satellite": "satellite"}
MERCATOR_CODES = {"EPSG:3857", "EPSG:900913", "3857", "900913", "WEBMERCATOR"}
TILE_EXTENSIONS = {"jpeg": "jpg", "jpg": "jpg", "png": "png", "webp": "webp"}


@dataclass
class Level:
    first_x: int
    first_y: int
    count: int = 0
    size: int = 0

    def __post_init__(self):
        self.west_x = self.east_x = self.first_x
        self.north_y = self.south_y = self.first_y

    def include(self, x, y, size):
        self.count += 1
        self.size += size
        self.west_x = min(self.west_x, x)
        self.east_x = max(self.east_x, x)
        self.north_y = min(self.north_y, y)
        self.south_y = max(self.south_y, y)

    def area(self, zoom):
        return (
            [_longitude(self.first_x + 0.5, zoom), _latitude(self.first_y + 0.5, zoom)],
            [
                _longitude(self.west_x, zoom),
                _latitude(self.south_y + 1, zoom),
                _longitude(self.east_x + 1, zoom),
                _latitude(self.north_y, zoom),
            ],
        )


def _longitude(x, zoom):
    return x / (1 << zoom) * 360 - 180


def _latitude(y, zoom):
    return math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / (1 << zoom)))))


def _readonly(source):
    path = Path(source).resolve(strict=True)
    if not path.is_file() or path.suffix.lower() not in {".mbtiles", ".qgctiledb", ".db"}:
        raise ValueError("请选择已有的 .mbtiles、.qgctiledb 或 .db 文件。")
    if path.with_name(path.name + "-wal").exists() or path.with_name(path.name + "-journal").exists():
        raise ValueError("地图数据库仍有未封存的事务。请使用软件导出的独立离线包。")

    connection = sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)
    try:
        connection.execute("PRAGMA trusted_schema=OFF")
    except sqlite3.Error:
        connection.close()
        raise
    return connection


def _identify(connection):
    columns = {column[1].lower() for column in connection.execute("PRAGMA table_info(tiles)")}
    if {"zoom_level", "tile_column", "tile_row", "tile_data"} <= columns:
        return "mbtiles"
    if {"hash", "format", "tile", "type"} <= columns:
        return "qgc"
    raise ValueError("文件不是可识别的光栅 MBTiles 或 QGC 离线地图包。")


def _mbtiles_metadata(connection):
    try:
        rows = connection.execute("SELECT name, value FROM metadata")
        metadata = {str(key).strip().lower(): str(value).strip() for key, value in rows}
    except sqlite3.Error as exc:
        raise ValueError("MBTiles 缺少标准的 metadata 表。") from exc
    if metadata.get("format", "").lower() not in TILE_EXTENSIONS:
        raise ValueError("MBTiles 必须声明 jpg、png 或 webp 光栅格式。")
    if metadata.get("scheme", "tms").lower() != "tms":
        raise ValueError("仅支持标准 MBTiles 的 TMS 行号。")
    for key in ("crs", "srs", "projection"):
        if key in metadata and metadata[key].replace(" ", "").upper() not in MERCATOR_CODES:
            raise ValueError("仅支持 Web Mercator 瓦片。")
    return metadata


def _tile_rows(connection, archive, provider, metadata, with_data):
    if archive == "mbtiles":
        if provider:
            raise ValueError("--provider 仅适用于 QGC 离线地图包。")
        image = f"CASE WHEN length(tile_data) <= {MAX_TILE_BYTES} THEN tile_data END" if with_data else "NULL"
        for zoom, x, tms_y, size, data in connection.execute(
            f"SELECT zoom_level,tile_column,tile_row,length(tile_data),{image} FROM tiles"
        ):
            _check_tile_position(zoom, x, tms_y)
            yield zoom, x, (1 << zoom) - 1 - tms_y, metadata["format"], size, data
        return

    if provider not in QGC_PROVIDERS:
        raise ValueError("请选择已验证使用 Web Mercator 的图源：" + "、".join(QGC_PROVIDERS) + "。")
    image = f"CASE WHEN length(tile) <= {MAX_TILE_BYTES} THEN tile END" if with_data else "NULL"
    provider_code = None
    for tile_hash, tile_format, size, data in connection.execute(
        f"SELECT hash,format,length(tile),{image} FROM tiles WHERE type = ?", (provider,)
    ):
        if not isinstance(tile_hash, str) or re.fullmatch(r"[0-9]{29}", tile_hash) is None:
            raise ValueError("QGC 地图包中的瓦片索引格式无效。")
        code, x, y, zoom = tile_hash[:10], int(tile_hash[10:18]), int(tile_hash[18:26]), int(tile_hash[26:])
        if provider_code is not None and code != provider_code:
            raise ValueError("所选图源含多个缓存标识，请分别导出图源。")
        provider_code = code
        _check_tile_position(zoom, x, y)
        yield zoom, x, y, tile_format, size, data


def _check_tile_position(zoom, x, y):
    if type(zoom) is not int or not 0 <= zoom <= MAX_ZOOM:
        raise ValueError(f"瓦片级别必须是 0 至 {MAX_ZOOM} 的整数。")
    width = 1 << zoom
    if type(x) is not int or type(y) is not int or not (0 <= x < width and 0 <= y < width):
        raise ValueError("瓦片索引超出该级别的 Web Mercator 范围。")


def _extension(value):
    if isinstance(value, str):
        result = TILE_EXTENSIONS.get(value.strip().lower())
        if result is not None:
            return result
    raise ValueError("仅能导入 JPG、PNG 或 WebP 光栅瓦片。")


def _image_matches(data, extension):
    if not isinstance(data, bytes):
        return False
    if extension == "png":
        return data.startswith(b"\x89PNG\r\n\x1a\n") and data[12:16] == b"IHDR"
    if extension == "jpg":
        return data.startswith(b"\xff\xd8\xff")
    return data.startswith(b"RIFF") and data[8:12] == b"WEBP"


def _summarize(rows, directory=None):
    levels = {}
    extension = None
    for zoom, x, y, tile_format, size, data in rows:
        current_extension = _extension(tile_format)
        if extension is not None and current_extension != extension:
            raise ValueError("地图包混合了不同的光栅格式，请导出统一格式的地图包。")
        extension = current_extension
        if type(size) is not int or not 0 < size <= MAX_TILE_BYTES:
            raise ValueError("地图包中的瓦片为空或超过单张大小上限。")
        if zoom not in levels:
            levels[zoom] = Level(x, y)
        levels[zoom].include(x, y, size)

        if directory is None:
            continue
        if not _image_matches(data, extension):
            raise ValueError(f"瓦片 {zoom}/{x}/{y} 的图片内容与地图包声明不符。")
        tile_dir = directory / "tiles" / str(zoom) / str(x)
        tile_dir.mkdir(parents=True, exist_ok=True)
        try:
            with (tile_dir / f"{y}.{extension}").open("xb") as image:
                image.write(data)
        except FileExistsError as exc:
            raise ValueError(f"地图包包含重复的瓦片 {zoom}/{x}/{y}。") from exc

    if not levels:
        raise ValueError("地图包中未找到所选图源的瓦片。")
    zoom = max(levels)
    center, bounds = levels[zoom].area(zoom)
    return {
        "minZoom": min(levels),
        "maxZoom": zoom,
        "tileExtension": extension,
        "center": center,
        "bounds": bounds,
        "tileCount": sum(level.count for level in levels.values()),
        "bytes": sum(level.size for level in levels.values()),
        "tilesByZoom": {key: levels[key].count for key in sorted(levels)},
    }


def inspect_map(source, provider=None):
    """Read catalog and coverage metadata without exporting image files."""
    with closing(_readonly(source)) as connection:
        archive = _identify(connection)
        if archive == "qgc" and provider is None:
            providers = connection.execute(
                "SELECT type, COUNT(*) FROM tiles WHERE tile IS NOT NULL GROUP BY type ORDER BY type"
            )
            return {
                "archive": archive,
                "providers": [{"name": name, "tileCount": count} for name, count in providers],
                "supportedProviders": sorted(QGC_PROVIDERS),
            }
        metadata = _mbtiles_metadata(connection) if archive == "mbtiles" else {}
        return {
            "archive": archive,
            "name": metadata.get("name") or provider or Path(source).stem,
            **_summarize(_tile_rows(connection, archive, provider, metadata, with_data=False)),
        }


def _label(value, label, limit):
    normalized = value.strip() if isinstance(value, str) else ""
    if not normalized or len(normalized) > limit or any(ord(character) < 32 for character in normalized):
        raise ValueError(f"请填写有效的{label}（至多 {limit} 字）。")
    return normalized


def import_map(source, destination=DESTINATION, *, kind, attribution, name=None, provider=None):
    """Write a versioned XYZ directory and manifest after validating the complete package."""
    destination = Path(destination)
    if destination.exists() or destination.is_symlink():
        raise ValueError("离线地图目录已存在。请先将现有地图包移到备份目录。")
    if kind not in {"satellite", "hybrid", "street"}:
        raise ValueError("导入时须使用 --kind 指定地图图层类型。")
    attribution = _label(attribution, "地图来源署名", 250)

    with closing(_readonly(source)) as connection:
        archive = _identify(connection)
        metadata = _mbtiles_metadata(connection) if archive == "mbtiles" else {}
        if archive == "qgc":
            if provider not in QGC_PROVIDERS:
                raise ValueError("请先检查 QGC 可用的图源并使用 --provider 明确选择。")
            if QGC_PROVIDERS[provider] != kind:
                raise ValueError("所选 QGC 图源的类型与 --kind 不一致。")
        title = _label(name or metadata.get("name") or provider or Path(source).stem, "地图名称", 120)

        # Keep staging off the directory that Vite watches and serves. On Windows
        # a watcher can hold its handle open and prevent moving a staged pack.
        staging_parent = PROJECT_ROOT / ".local-tools" if destination == DESTINATION else destination.parent
        staging_parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".offline-map-import-", dir=staging_parent) as directory:
            prepared = Path(directory) / "map"
            prepared.mkdir()
            summary = _summarize(_tile_rows(connection, archive, provider, metadata, with_data=True), prepared)
            manifest = {"version": 1, "name": title, "kind": kind, "attribution": attribution}
            for key in ("tileExtension", "minZoom", "maxZoom", "center", "bounds"):
                manifest[key] = summary[key]
            manifest["levels"] = list(summary["tilesByZoom"])
            (prepared / "manifest.json").write_text(
                json.dumps(manifest, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8"
            )
            if destination.exists() or destination.is_symlink():
                raise ValueError("离线地图目录已存在。请先将现有地图包移到备份目录。")
            prepared.rename(destination)
    return {**summary, "archive": archive, "name": title, "destination": str(destination)}


def main():
    parser = argparse.ArgumentParser(description="检查或导入已有授权的离线光栅地图包。")
    parser.add_argument("source", help=".mbtiles、.qgctiledb 或 .db 文件路径")
    parser.add_argument("--inspect", action="store_true", help="仅检查图源、原生缩放和覆盖范围")
    parser.add_argument("--provider", help="QGC 地图包的已验证图源名，例如 Bing Hybrid")
    parser.add_argument("--name", help="网页显示名称，缺省时使用地图包名称或图源")
    parser.add_argument("--kind", choices=("satellite", "hybrid", "street"), help="图层类别")
    parser.add_argument("--attribution", help="地图来源要求的署名")
    args = parser.parse_args()
    try:
        if args.inspect:
            result = inspect_map(args.source, args.provider)
        else:
            result = import_map(
                args.source, kind=args.kind, attribution=args.attribution, name=args.name, provider=args.provider
            )
    except (ValueError, OSError, sqlite3.Error) as exc:
        print(f"离线地图处理失败：{exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
