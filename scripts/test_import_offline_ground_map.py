"""Local raster package tests. All map inputs are temporary fixtures."""

import base64
from contextlib import closing
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile
import unittest


IMPORTER = runpy.run_path(Path(__file__).with_name("import-offline-ground-map.py"))
import_map = IMPORTER["import_map"]
inspect_map = IMPORTER["inspect_map"]
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+WrF4AAAAASUVORK5CYII="
)
ATTRIBUTION = "Fixture mapping source"


def mbtiles(source, tiles, *, tile_format="png", metadata=()):
    with closing(sqlite3.connect(source)) as db, db:
        db.executescript(
            """
            CREATE TABLE metadata (name TEXT, value TEXT);
            CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);
            """
        )
        db.executemany(
            "INSERT INTO metadata VALUES (?,?)", [("name", "Raster fixture"), ("format", tile_format), *metadata]
        )
        db.executemany("INSERT INTO tiles VALUES (?,?,?,?)", tiles)


def qgc_archive(source, tiles):
    with closing(sqlite3.connect(source)) as db, db:
        db.execute("CREATE TABLE Tiles (hash TEXT UNIQUE, format TEXT, tile BLOB, type INTEGER)")
        db.executemany("INSERT INTO Tiles VALUES (?,?,?,?)", tiles)


class OfflineMapImportTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.map = self.root / "offline-map"

    def test_mbtiles_flips_tms_and_reports_real_highest_zoom_coverage(self):
        source = self.root / "local.mbtiles"
        mbtiles(source, [(3, 4, 6, PNG), (18, 219501, 155201, PNG), (18, 219502, 155201, PNG)])
        original = source.read_bytes()
        inspected = inspect_map(source)
        self.assertEqual(inspected["tilesByZoom"], {3: 1, 18: 2})
        self.assertFalse(self.map.exists())
        result = import_map(source, self.map, kind="satellite", attribution=ATTRIBUTION)
        self.assertEqual(result["tileCount"], 3)
        self.assertEqual((self.map / "tiles/3/4/1.png").read_bytes(), PNG)
        self.assertEqual((self.map / "tiles/18/219501/106942.png").read_bytes(), PNG)
        self.assertEqual(source.read_bytes(), original)
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), ["local.mbtiles", "offline-map"])

        manifest = json.loads((self.map / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(
            {k: manifest[k] for k in ("version", "name", "attribution", "kind", "tileExtension", "minZoom", "maxZoom")},
            {
                "version": 1,
                "name": "Raster fixture",
                "attribution": ATTRIBUTION,
                "kind": "satellite",
                "tileExtension": "png",
                "minZoom": 3,
                "maxZoom": 18,
            },
        )
        west, south, east, north = manifest["bounds"]
        self.assertEqual(manifest["levels"], [3, 18])
        lon, lat = manifest["center"]
        self.assertLess(west, lon)
        self.assertLess(lon, east)
        self.assertLess(south, lat)
        self.assertLess(lat, north)
        self.assertLess(east - west, 0.004)

    def test_qgc_filters_exact_provider_and_keeps_xyz_indexes(self):
        source = self.root / "local map (1).qgctiledb"
        qgc_archive(source, [
            ("04409899340000000000000001002", "png", PNG, "Bing Hybrid"),
            ("01234567890000000000000001002", "png", PNG, "Other provider"),
        ])
        catalog = inspect_map(source)
        self.assertEqual(catalog["supportedProviders"], ["Bing Hybrid", "Bing Road", "Bing Satellite"])
        self.assertEqual([item["name"] for item in catalog["providers"]], ["Bing Hybrid", "Other provider"])
        self.assertEqual(inspect_map(source, "Bing Hybrid")["tilesByZoom"], {2: 1})
        with self.assertRaisesRegex(ValueError, "不一致"):
            import_map(source, self.map, kind="satellite", attribution=ATTRIBUTION, provider="Bing Hybrid")
        result = import_map(source, self.map, kind="hybrid", attribution=ATTRIBUTION, provider="Bing Hybrid")
        self.assertEqual(result["tileCount"], 1)
        self.assertEqual((self.map / "tiles/2/0/1.png").read_bytes(), PNG)

    def test_qgc_imports_native_satellite_zoom_separately_from_hybrid(self):
        source = self.root / "satellite.qgctiledb"
        qgc_archive(source, [
            ("04409899340000000000000001002", "png", PNG, "Bing Hybrid"),
            ("01234567890021950100106942018", "png", PNG, "Bing Satellite"),
        ])
        result = import_map(source, self.map, kind="satellite", attribution=ATTRIBUTION, provider="Bing Satellite")
        self.assertEqual(result["tilesByZoom"], {18: 1})
        self.assertEqual((self.map / "tiles/18/219501/106942.png").read_bytes(), PNG)

    def test_invalid_tile_removes_staging_and_never_publishes_partial_map(self):
        source = self.root / "broken.mbtiles"
        mbtiles(source, [(1, 0, 0, PNG), (1, 1, 1, b"not a png")])
        with self.assertRaisesRegex(ValueError, "图片内容"):
            import_map(source, self.map, kind="street", attribution=ATTRIBUTION)
        self.assertEqual(list(self.root.iterdir()), [source])

    def test_rejects_nonraster_nonmercator_and_out_of_range_input(self):
        vector = self.root / "vector.mbtiles"
        mbtiles(vector, [(2, 0, 0, b"pbf")], tile_format="pbf")
        with self.assertRaisesRegex(ValueError, "光栅"):
            inspect_map(vector)
        nonmercator = self.root / "geographic.mbtiles"
        mbtiles(nonmercator, [(2, 0, 0, PNG)], metadata=[("crs", "EPSG:4326")])
        with self.assertRaisesRegex(ValueError, "Web Mercator"):
            inspect_map(nonmercator)
        bad_index = self.root / "badindex.mbtiles"
        mbtiles(bad_index, [(2, 4, 0, PNG)])
        with self.assertRaisesRegex(ValueError, "索引超出"):
            inspect_map(bad_index)

    def test_preserves_existing_map_and_refuses_wal_snapshot(self):
        source = self.root / "raster.mbtiles"
        mbtiles(source, [(1, 1, 1, PNG)])
        self.map.mkdir()
        kept = self.map / "existing.txt"
        kept.write_text("keep", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "已存在"):
            import_map(source, self.map, kind="street", attribution=ATTRIBUTION)
        self.assertEqual(kept.read_text(encoding="utf-8"), "keep")
        source.with_name(source.name + "-wal").touch()
        with self.assertRaisesRegex(ValueError, "未封存"):
            inspect_map(source)


if __name__ == "__main__":
    unittest.main()
