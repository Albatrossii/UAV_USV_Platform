import { maxMercatorLatitude, projectMapCoordinate, type WorldPoint } from './mapProjection'
import type { MapCoordinate } from '@/types/groundStationMap'

export interface OfflineMap {
  name: string
  label: string
  attribution: string
  tileExtension: 'png' | 'jpg' | 'webp'
  minZoom: number
  maxZoom: number
  levels: number[]
  center: MapCoordinate
  // Normalized Web Mercator, west > east when coverage crosses the date line.
  bounds: { west: number; south: number; east: number; north: number }
}

const offlineLabels = {
  satellite: '离线卫星图',
  hybrid: '离线卫星路网图',
  street: '离线街道图',
} as const

const maxOfflineZoom = 23

function finiteTuple(value: unknown, size: number): value is number[] {
  return Array.isArray(value) && value.length === size
    && value.every(item => typeof item === 'number' && Number.isFinite(item))
}

export function parseOfflineMap(value: unknown): OfflineMap | null {
  if (!value || typeof value !== 'object') return null
  const manifest = value as Record<string, unknown>
  const { name, kind, attribution, tileExtension, minZoom, maxZoom } = manifest
  const { center, bounds } = manifest
  if (manifest.version !== 1
    || typeof name !== 'string' || !name.trim() || name.length > 120
    || typeof attribution !== 'string' || !attribution.trim() || attribution.length > 300
    || (kind !== 'satellite' && kind !== 'hybrid' && kind !== 'street')
    || (tileExtension !== 'jpg' && tileExtension !== 'png' && tileExtension !== 'webp')
    || typeof minZoom !== 'number' || !Number.isInteger(minZoom) || minZoom < 0
    || typeof maxZoom !== 'number' || !Number.isInteger(maxZoom) || maxZoom > maxOfflineZoom || maxZoom < minZoom
    || !finiteTuple(center, 2) || !finiteTuple(bounds, 4)) return null

  let levels = Array.from({ length: maxZoom - minZoom + 1 }, (_, index) => minZoom + index)
  if (manifest.levels !== undefined) {
    if (!Array.isArray(manifest.levels) || !manifest.levels.length || manifest.levels.length > maxOfflineZoom + 1
      || !manifest.levels.every(level => Number.isInteger(level) && level >= minZoom && level <= maxZoom)) return null
    levels = Array.from(new Set<number>(manifest.levels)).sort((left, right) => left - right)
    if (levels.length !== manifest.levels.length || levels[0] !== minZoom || levels[levels.length - 1] !== maxZoom) return null
  }

  const [west, south, east, north] = bounds as [number, number, number, number]
  const [lon, lat] = center as [number, number]
  // Allow manifests rounded to 6 decimal places at the limits of EPSG:3857.
  const mapLatitude = Math.ceil(maxMercatorLatitude * 1e6) / 1e6
  const lonInside = west < east ? lon >= west && lon <= east : lon >= west || lon <= east
  if (Math.abs(west) > 180 || Math.abs(east) > 180 || west === east || (west === 180 && east === -180)
    || Math.abs(south) > mapLatitude || Math.abs(north) > mapLatitude || north <= south
    || Math.abs(lon) > 180 || !lonInside || lat < south || lat > north) return null

  return {
    name: name.trim(),
    label: offlineLabels[kind],
    attribution: attribution.trim(),
    tileExtension,
    minZoom,
    maxZoom,
    levels,
    center: { lon, lat },
    bounds: {
      west: (west + 180) / 360,
      south: projectMapCoordinate({ lon: 0, lat: south }).y,
      east: (east + 180) / 360,
      north: projectMapCoordinate({ lon: 0, lat: north }).y,
    },
  }
}

export function nearestOfflineZoom(map: OfflineMap, zoom: number) {
  return map.levels.reduce((nearest, level) => Math.abs(level - zoom) < Math.abs(nearest - zoom) ? level : nearest, map.maxZoom)
}

export function offlineMapContainsPoint(map: OfflineMap, { x, y }: WorldPoint) {
  const { west, south, east, north } = map.bounds
  if (y < north || y > south) return false
  return west < east ? x >= west && x <= east : x >= west || x <= east
}

export function offlineMapCoversTile(map: OfflineMap, x: number, y: number, count: number) {
  const { west, south, east, north } = map.bounds
  const left = x / count
  const right = (x + 1) / count
  if (north >= (y + 1) / count || south <= y / count) return false
  return west < east ? left < east && right > west : left < east || right > west
}
