import type { MapCoordinate } from '@/types/groundStationMap'

export interface WorldPoint {
  x: number
  y: number
}

export const maxMercatorLatitude = 85.0511287798066

export function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

export function wrapWorldX(x: number) {
  return x - Math.floor(x)
}

export function nearestWorldX(x: number, reference: number) {
  return x + Math.round(reference - x)
}

export function isMapCoordinate(value: MapCoordinate | null | undefined): value is MapCoordinate {
  return value != null
    && Number.isFinite(value.lat) && Math.abs(value.lat) <= 90
    && Number.isFinite(value.lon) && Math.abs(value.lon) <= 180
}

// EPSG:3857 normalized to a 1 × 1 square, with the northwest at (0, 0).
export function projectMapCoordinate({ lat, lon }: MapCoordinate): WorldPoint {
  const sin = Math.sin(clamp(lat, -maxMercatorLatitude, maxMercatorLatitude) * Math.PI / 180)
  return {
    x: (lon + 180) / 360,
    y: clamp(0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI), 0, 1),
  }
}

export function unprojectMapCoordinate({ x, y }: WorldPoint): MapCoordinate {
  return {
    lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * clamp(y, 0, 1)))) * 180 / Math.PI,
    lon: wrapWorldX(x) * 360 - 180,
  }
}

// Cut the longitude circle at its largest gap, so fitting samples either side
// of the date line shows a local route instead of almost the whole world.
export function fitMapBounds(points: WorldPoint[]) {
  const longitudes = points.map(point => wrapWorldX(point.x)).sort((a, b) => a - b)
  let cut = 0
  let largestGap = -1
  for (let i = 0; i < longitudes.length; i += 1) {
    const current = longitudes[i]!
    const next = longitudes[i + 1] ?? longitudes[0]! + 1
    if (next - current > largestGap) {
      cut = i
      largestGap = next - current
    }
  }

  const west = longitudes[(cut + 1) % longitudes.length]!
  const width = Math.max(0, 1 - largestGap)
  let north = 1
  let south = 0
  for (const point of points) {
    north = Math.min(north, point.y)
    south = Math.max(south, point.y)
  }
  return { x: wrapWorldX(west + width / 2), y: (north + south) / 2, width, height: south - north }
}
