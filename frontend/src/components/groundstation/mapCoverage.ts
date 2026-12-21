import { tileCacheKey } from '@/services/mapTileCache'

export type TileLayer = 'gaode' | 'sentinel' | 'street'
export type Viewport = { x: number; y: number; width: number; height: number; zoom: number }
type TileState = 'package' | 'browser' | 'missing'

export function mapScale(lat: number, zoom: number) {
  const metersPerPixel = 40_075_016.69 * Math.cos(lat * Math.PI / 180) / (256 * 2 ** zoom)
  const maxDistance = metersPerPixel * 100
  const magnitude = 10 ** Math.floor(Math.log10(maxDistance))
  const distance = ([5, 2, 1].find(factor => factor * magnitude <= maxDistance) ?? 1) * magnitude
  return { width: distance / metersPerPixel, label: distance >= 1000 ? `${distance / 1000} km` : `${distance} m` }
}

export function rasterUrl(layer: TileLayer, zoom: number, x: number, y: number, retry = 0) {
  if (layer === 'gaode') return `https://webst0${1 + (x + y + retry) % 4}.is.autonavi.com/appmaptile?style=6&x=${x}&y=${y}&z=${zoom}`
  if (layer === 'sentinel') return `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/${zoom}/${y}/${x}.jpg`
  return `https://tile.openstreetmap.org/${zoom}/${x}/${y}.png`
}

// Match the map renderer, including wrapped longitude and native tile limits.
// Parent images and the global overview never count as full resolution.
export function coverageAt(layer: TileLayer, view: Viewport, entries: ReadonlySet<string>,
  bundled?: ReadonlySet<string>, failed?: ReadonlySet<string>) {
  const z = Math.min(layer === 'sentinel' ? 14 : layer === 'gaode' ? 18 : 19, Math.floor(view.zoom))
  const count = 2 ** z
  const world = 256 * 2 ** view.zoom
  const left = Math.floor((view.x - view.width / (2 * world)) * count)
  const right = Math.ceil((view.x + view.width / (2 * world)) * count)
  const top = Math.max(0, Math.floor((view.y - view.height / (2 * world)) * count))
  const bottom = Math.min(count, Math.ceil((view.y + view.height / (2 * world)) * count))
  const cells: TileState[] = []
  let available = 0
  for (let y = top; y < bottom; y++) {
    for (let column = left; column < right; column++) {
      const x = ((column % count) + count) % count
      const coordinate = `${z}/${x}/${y}`
      const key = tileCacheKey(rasterUrl(layer, z, x, y))
      const state = layer === 'gaode' && bundled?.has(coordinate) && !failed?.has(coordinate) ? 'package'
        : key && entries.has(key) && !failed?.has(key) ? 'browser' : 'missing'
      cells.push(state)
      if (state !== 'missing') available++
    }
  }
  return { zoom: view.zoom, nativeZoom: z, cells, columns: right - left, available, total: cells.length }
}
