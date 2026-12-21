<script setup lang="ts">
import ContextHelp from '@/components/common/ContextHelp.vue'
import { computed, nextTick, onActivated, onDeactivated, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import { Download, LocateFixed, Map as MapIcon, Maximize2, Minimize2, Minus, Plus, Upload } from '@lucide/vue'
import { fetchLiveSan60State as fetchSan60State, controlLiveSan60 as controlSan60, interpolateSan60 } from '@/api/san60'
import { localEdition } from '@/portable/edition'
import { useSan60Status } from '@/utils/san60Status'
import { worldToLocation } from '@/utils/mapProjection'
import { gcj02ToWgs84, wgs84ToGcj02 } from '@/utils/mapCoordinates'

const props = defineProps<{ embedded?: boolean }>()
const { snapshot, serviceAvailable, live, stale, kind, label, update } = useSan60Status()
let inactive = false
type Sample = { latitude: number; longitude: number; dbm: number; time: number }
type CaptureRecord = { demo?: boolean; format: string; session_id: string; bands: { center_mhz: number; bandwidth_mhz: number; points: Sample[] }[] }
const recorded = ref<CaptureRecord | null>(null), importFeedback = ref('')
async function importCapture(event: Event) {
  const input = event.target as HTMLInputElement, file = input.files?.[0]; if (!file) return
  try {
    if (file.size > 20 * 1024 * 1024) throw new Error('文件超过 20 MB')
    const data = JSON.parse(await file.text()) as CaptureRecord
    if (data.format !== 'san60-rtk-heatmap-v1' || typeof data.session_id !== 'string' || !Array.isArray(data.bands) || !data.bands.length || data.bands.length > 16 || data.bands.some(b => !Number.isFinite(b.center_mhz) || b.center_mhz < 800 || b.center_mhz > 6000 || !Number.isFinite(b.bandwidth_mhz) || b.bandwidth_mhz <= 0 || b.bandwidth_mhz > 5200 || !Array.isArray(b.points) || b.points.length > 10000 || b.points.some(p => !Number.isFinite(p.latitude) || Math.abs(p.latitude) > 90 || !Number.isFinite(p.longitude) || Math.abs(p.longitude) > 180 || !Number.isFinite(p.dbm) || !Number.isFinite(p.time)))) throw new Error('采集文件格式无效')
    ++samplingGeneration; ++interpolationGeneration; clearTimeout(timer)
    update(null)
    recorded.value = data; demo.value = false; restartFeedback.value = ''
    if (!data.bands.some(b => Math.abs(b.center_mhz - targetCenterMhz.value) < 1e-6)) targetCenterMhz.value = data.bands[0]!.center_mhz
    showRecordedBand(); importFeedback.value = `已导入 ${data.session_id}`
  } catch (error) { importFeedback.value = `导入失败：${error instanceof Error ? error.message : '文件无效'}` }
  finally { input.value = '' }
}
function showRecordedBand() {
  const b = recorded.value?.bands.find(b => Math.abs(b.center_mhz - targetCenterMhz.value) < 1e-6)
  ++interpolationGeneration; grid = null; lastGridKey = ''; renderedBandKey = ''; hadPosition = false
  samples.value = b?.points || []; band.value = b ? `${b.center_mhz - b.bandwidth_mhz / 2}–${b.center_mhz + b.bandwidth_mhz / 2} MHz` : '等待频段'
  locate(); draw(); void completeGrid()
}
function selectDataSource(event: Event) {
  const value = (event.target as HTMLSelectElement).value
  if (value === 'recorded') return
  recorded.value = null; demo.value = value === 'demo'; changeMode()
}
const targetCenterMhz = ref(2462), targetBandwidthMhz = 4
const frequencyOptions = [
  { value: 2462, label: '2.462 GHz（2462 MHz）' },
  { value: 2400, label: '2.4 GHz（2400 MHz）' },
  { value: 3000, label: '3 GHz（3000 MHz）' },
  { value: 5000, label: '5 GHz（5000 MHz）' },
  { value: 3494.950011844, label: '3.495 GHz（之前最强峰值）' },
]
const demo = ref(!props.embedded && new URLSearchParams(window.location.search).get('source') === 'demo'), heat = ref(true), track = ref(true), bounds = ref(true)
// 南京市栖霞区区情概览 https://www.njqxq.gov.cn/ssqx/qxgk/
const qixia = { minLat: 32.047222, maxLat: 32.244722, minLon: 118.761667, maxLon: 119.247222 }
const opacity = ref(68), zoom = ref(11)
const latitude = ref((qixia.minLat + qixia.maxLat) / 2), longitude = ref((qixia.minLon + qixia.maxLon) / 2)
const samples = ref<Sample[]>([])
const band = ref('—'), canvas = ref<HTMLCanvasElement>(), stage = ref<HTMLElement>()
const canCollect = computed(() => !localEdition && !demo.value && !recorded.value
  && serviceAvailable.value && snapshot.value?.capabilities?.live === true)
const online = computed(() => live.value && snapshot.value?.gnss?.valid === true
  && snapshot.value.gnss.position_valid !== false && snapshot.value.gnss.status !== 'STALE' && samples.value.length > 0)
const sourceLabel = computed(() => {
  if (recorded.value) return recorded.value.demo ? '导入示例 · 非实测' : '导入记录'
  if (demo.value) return '示例数据 · 非实测'
  if (localEdition) return '离线底图'
  if (!serviceAvailable.value) return samples.value.length ? '历史采样' : '未连接'
  if (online.value) return '实时采集'
  if (kind.value === 'demo' || kind.value === 'bag' || kind.value === 'external') return label.value
  return samples.value.length ? '历史采样' : '暂无采样'
})
const message = computed(() => {
  if (recorded.value) return '查看已保存的采集记录'
  if (demo.value) return '示例数据 · 仅供预览'
  if (localEdition) return '本地版未连接平台'
  if (!serviceAvailable.value) return 'SAN60 服务未连接'
  if (online.value) return 'SAN60 + RTK 实测'
  if (live.value) return '频谱在线，等待有效定位配对'
  return stale.value ? '当前采样未更新' : sourceLabel.value
})
const quality = computed(() => {
  if (recorded.value) return '记录数据'
  if (demo.value) return '示例轨迹'
  if (!serviceAvailable.value || stale.value) return '—'
  if (!live.value) return label.value || '—'
  return snapshot.value?.gnss?.status || '等待定位'
})
const frequencies = computed(() => recorded.value
  ? recorded.value.bands.map(b => ({ value: b.center_mhz, label: mhz(b.center_mhz) }))
  : frequencyOptions)
const frequencyInfo = computed(() => {
  const values = band.value.match(/\d+(?:\.\d+)?/g)?.map(Number)
  if (!values || values.length !== 2 || !values.every(Number.isFinite) || values[1]! <= values[0]!) return null
  return { center: (values[0]! + values[1]!) / 2, bandwidth: values[1]! - values[0]! }
})
const coordinateRange = computed(() => {
  const points = samples.value.filter(p => Number.isFinite(p.latitude) && Number.isFinite(p.longitude))
  if (!points.length) return null
  return { minLat: Math.min(...points.map(p => p.latitude)), maxLat: Math.max(...points.map(p => p.latitude)),
    minLon: Math.min(...points.map(p => p.longitude)), maxLon: Math.max(...points.map(p => p.longitude)) }
})
function coordinate(value: number | undefined, axis: 'lat' | 'lon') {
  if (value === undefined) return '—'
  return `${Math.abs(value).toFixed(8)}° ${axis === 'lat' ? (value < 0 ? 'S' : 'N') : (value < 0 ? 'W' : 'E')}`
}
function mhz(value: number | undefined) { return value === undefined ? '—' : `${Number(value.toFixed(6))} MHz` }
const width = ref(1000), height = ref(700), mapError = ref(false)
const imagery = ref<'amap' | 'eox'>('amap')
const gaodeCacheBase = `${import.meta.env.BASE_URL}ground-station/gaode-local`
const gaodeCache = shallowRef<{ tiles: Set<string>; revision: string } | null>(null)
const gaodeCacheRequest = new AbortController()
async function loadGaodeCache() {
  try {
    const response = await fetch(`${gaodeCacheBase}/manifest.json`, { cache: 'no-cache', signal: gaodeCacheRequest.signal })
    if (!response.ok) return
    const manifest = await response.json()
    if (disposed || manifest?.version !== 1 || !Array.isArray(manifest.tiles)) return
    const tiles = new Set<string>(manifest.tiles.filter(
      (tile: unknown): tile is string => typeof tile === 'string' && /^\d{1,2}\/\d{1,6}\/\d{1,6}$/.test(tile),
    ))
    const revision = typeof manifest.revision === 'string' && /^[a-zA-Z0-9-]{1,48}$/.test(manifest.revision) ? manifest.revision : ''
    if (tiles.size) gaodeCache.value = { tiles, revision }
  } catch {
    // Online tiles are used when the local cache is unavailable.
  }
}
const imageryName = computed(() => imagery.value === 'amap' ? '高德卫星影像' : 'EOX Sentinel-2（2024）')
function changeImagery() { pendingZoom.value = null; mapError.value = false; drag = null; draw() }
const interpolationStatus = ref('正在准备补全网格…')
const restarting = ref(false), restartFeedback = ref('')
let samplingGeneration = 0
type Grid = { values: (number | null)[]; rows: number; cols: number; minLat: number; maxLat: number; minLon: number; maxLon: number }
let grid: Grid | null = null, interpolationGeneration = 0, lastGridKey = '', renderedBandKey = ''
async function completeGrid() {
  const id = ++interpolationGeneration, points = samples.value
  if (localEdition) {
    grid = null
    interpolationStatus.value = '显示采样点 · 未插值'
    draw()
    return
  }
  const bandKey = JSON.stringify([demo.value, recorded.value?.session_id, snapshot.value?.mode, band.value])
  const key = JSON.stringify([bandKey, points])
  if (key === lastGridKey && grid) return
  // Keep the last complete frame visible while the DLL computes its replacement.
  // A source/band change or cleared measurement must not reuse an unrelated grid.
  if (bandKey !== renderedBandKey || !points.length) { grid = null; draw() }
  if (points.length < 3) { interpolationStatus.value = '需至少 3 个采样点'; return }
  const minLat = Math.min(...points.map(p => p.latitude)), maxLat = Math.max(...points.map(p => p.latitude))
  const minLon = Math.min(...points.map(p => p.longitude)), maxLon = Math.max(...points.map(p => p.longitude))
  if (maxLat - minLat < 1e-9 || maxLon - minLon < 1e-9) { interpolationStatus.value = '需要覆盖二维区域的采样轨迹'; return }
  const rows = 128, cols = 128, values = Array<number>(rows * cols).fill(0), counts = Array<number>(rows * cols).fill(0)
  for (const p of points) {
    const row = Math.min(rows - 1, Math.max(0, Math.round((maxLat - p.latitude) / (maxLat - minLat) * (rows - 1))))
    const col = Math.min(cols - 1, Math.max(0, Math.round((p.longitude - minLon) / (maxLon - minLon) * (cols - 1))))
    const index = row * cols + col
    // mW avoids confusing negative dBm or a real 0 dBm measurement with missing cells.
    values[index]! += 10 ** (p.dbm / 10); counts[index]!++
  }
  for (let i = 0; i < values.length; i++) if (counts[i]) values[i]! /= counts[i]!
  if (counts.filter(n => n > 0).length < 3) { interpolationStatus.value = '有效采样网格不足'; return }
  if (!frequencyInfo.value) { interpolationStatus.value = '等待有效测试频段'; return }
  const frequency = frequencyInfo.value.center
  interpolationStatus.value = '正在调用补全算法…'
  try {
    const data = await interpolateSan60({ rows, cols, frequency, values })
    if (!['ei2d.dll', 'IDW'].includes(data.engine) || data.values?.length !== rows * cols) throw new Error('补全结果无效')
    if (disposed || id !== interpolationGeneration) return
    grid = { rows, cols, minLat, maxLat, minLon, maxLon, values: data.values.map((v: number | null) => v !== null && Number.isFinite(v) && v > 0 ? 10 * Math.log10(v) : null) }
    lastGridKey = key; renderedBandKey = bandKey; interpolationStatus.value = `${data.engine} 补全已完成 · ${cols} × ${rows} 网格`; draw()
  } catch (error) { if (id === interpolationGeneration) interpolationStatus.value = `补全失败：${error instanceof Error ? error.message : '服务不可用'}` }
}
let timer: ReturnType<typeof setTimeout> | undefined, observer: ResizeObserver | undefined, disposed = false
let drag: { id: number; x: number; y: number; cx: number; cy: number; active: boolean } | null = null
function world(lat: number, lon: number, z = zoom.value) {
  if (imagery.value === 'amap') {
    const converted = wgs84ToGcj02(lat, lon); lat = converted.latitude; lon = converted.longitude
  }
  const size = 256 * 2 ** z, phi = Math.max(-85, Math.min(85, lat)) * Math.PI / 180
  return { x: (lon + 180) / 360 * size, y: (1 - Math.log(Math.tan(phi) + 1 / Math.cos(phi)) / Math.PI) / 2 * size }
}
function setCenter(x: number, y: number) {
  const projected = worldToLocation(x, y, zoom.value)
  const location = imagery.value === 'amap' ? gcj02ToWgs84(projected.latitude, projected.longitude) : projected
  longitude.value = location.longitude
  latitude.value = location.latitude
}
const center = computed(() => world(latitude.value, longitude.value))
function tilesAtZoom(targetZoom: number, maxLevel = targetZoom) {
  const targetCenter = world(latitude.value, longitude.value, targetZoom)
  const result = [], left = targetCenter.x - width.value / 2, top = targetCenter.y - height.value / 2
  const level = Math.min(imagery.value === 'amap' ? 18 : 14, maxLevel), size = 256 * 2 ** (targetZoom - level)
  const minX = Math.floor(left / size), maxX = Math.ceil((left + width.value) / size) - 1
  const minY = Math.floor(top / size), maxY = Math.ceil((top + height.value) / size) - 1
  // Cache a surrounding ring for the next zoom-out without waiting for offscreen tiles.
  for (let y = minY - 1; y <= maxY + 1; y++)
    for (let x = minX - 1; x <= maxX + 1; x++) {
      const n = 2 ** level
      const tileX = ((x % n) + n) % n
      const localKey = `${level}/${tileX}/${y}`
      const cache = imagery.value === 'amap' ? gaodeCache.value : null
      const onlineUrl = imagery.value === 'amap'
        ? `https://webst0${1 + (tileX + y) % 4}.is.autonavi.com/appmaptile?style=6&x=${tileX}&y=${y}&z=${level}`
        : `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/${level}/${y}/${tileX}.jpg`
      const local = cache !== null && cache.tiles.has(localKey)
      if (y >= 0 && y < n) result.push({ key: `${imagery.value}/${level}/${y}/${x}${local ? '/local/' + cache.revision : ''}`, column: x, row: y, level,
        visible: x >= minX && x <= maxX && y >= minY && y <= maxY,
        x: Math.round(x * size - left), y: Math.round(y * size - top), size,
        fallback: local ? onlineUrl : undefined,
        url: local ? `${gaodeCacheBase}/${localKey}.jpg${cache.revision ? '?v=' + cache.revision : ''}` : onlineUrl })
    }
  return result
}
// Keep a coarser, geographically aligned image beneath missing detail tiles.
const overview = computed(() => {
  const level = Math.min(imagery.value === 'amap' ? 18 : 14, zoom.value)
  return tilesAtZoom(zoom.value, level - 1).filter(tile => tile.visible)
})
const tiles = computed(() => tilesAtZoom(zoom.value))
let nextTileLayerId = 0
const activeTileLayerId = ref(0)
type ZoomFrame = { id: number; tiles: ReturnType<typeof tilesAtZoom>; loaded: Set<string>; failed: Set<string> }
const pendingZoom = shallowRef<ZoomFrame | null>(null)
const activeTiles = shallowRef<ReturnType<typeof tilesAtZoom> | null>(null)
const decodedTiles = new Set<string>()
let tileLoadTimeout: ReturnType<typeof setTimeout> | undefined
function cancelZoomLoad() { clearTimeout(tileLoadTimeout); pendingZoom.value = null }
function projectTiles(source: ReturnType<typeof tilesAtZoom>) {
  const left = center.value.x - width.value / 2, top = center.value.y - height.value / 2
  return source.map(tile => {
    const size = 256 * 2 ** (zoom.value - tile.level)
    return { ...tile, x: Math.round(tile.column * size - left), y: Math.round(tile.row * size - top), size }
  })
}
watch([latitude, longitude, imagery, width, height, gaodeCache], () => { cancelZoomLoad(); activeTiles.value = null; mapError.value = false })
const tileLayers = computed(() => {
  const layers = [{ id: activeTileLayerId.value, tiles: projectTiles(activeTiles.value ?? tiles.value), loaded: undefined as Set<string> | undefined }]
  if (pendingZoom.value) layers.push({ id: pendingZoom.value.id, tiles: projectTiles(pendingZoom.value.tiles), loaded: pendingZoom.value.loaded })
  return layers
})
function finishZoom(frame: ZoomFrame, timedOut = false) {
  if (pendingZoom.value !== frame) return
  const visible = frame.tiles.filter(tile => tile.visible)
  if (!timedOut && !visible.every(tile => frame.loaded.has(tile.key) || frame.failed.has(tile.key))) return
  if (visible.some(tile => frame.loaded.has(tile.key))) {
    activeTileLayerId.value = frame.id
    activeTiles.value = frame.tiles
  }
  cancelZoomLoad()
  mapError.value = visible.some(tile => !frame.loaded.has(tile.key))
  draw()
}
async function tileLoaded(layerId: number, key: string, event: Event) {
  const frame = pendingZoom.value
  try {
    // Only imagery replacement waits for decoding. Camera zoom and all overlays update immediately.
    const image = event.target as HTMLImageElement
    if (image.decode) await image.decode()
    if (disposed) return
    decodedTiles.delete(key); decodedTiles.add(key)
    if (decodedTiles.size > 512) decodedTiles.delete(decodedTiles.values().next().value!)
    if (!frame || frame.id !== layerId || pendingZoom.value !== frame) return
    frame.loaded.add(key)
    finishZoom(frame)
  } catch { tileFailed(layerId, key) }
}
// Retry slow or failed visible tiles once on another AMap shard.
const retryTimers = new WeakMap<HTMLImageElement, ReturnType<typeof setTimeout>>()
function retryTile(img: HTMLImageElement) {
  clearTimeout(retryTimers.get(img))
  if (img.dataset.fallback && !img.dataset.localFallback) {
    img.dataset.localFallback = 'true'
    img.src = img.dataset.fallback
    return true
  }
  if (img.dataset.retried || img.dataset.visible !== 'true' || !img.src.startsWith('https://webst0')) return false
  img.dataset.retried = 'true'
  img.src = img.src.replace(/webst0([1-4])\./, (_, n) => 'webst0' + (Number(n) % 4 + 1) + '.')
  return true
}
function scheduleRetry(img: HTMLImageElement) {
  if (img.dataset.visible !== 'true' || img.dataset.retried || img.naturalWidth || retryTimers.has(img)) return
  retryTimers.set(img, setTimeout(() => {
    retryTimers.delete(img)
    if (!img.naturalWidth) retryTile(img)
  }, 3500))
}
const vTileRetry = {
  mounted: scheduleRetry,
  updated: scheduleRetry,
  unmounted(img: HTMLImageElement) { clearTimeout(retryTimers.get(img)) },
}
function onTileError(id: number, key: string, event: Event) {
  if (!retryTile(event.target as HTMLImageElement)) tileFailed(id, key)
}
function tileFailed(layerId: number, key: string) {
  if (pendingZoom.value?.id === layerId) {
    if (!pendingZoom.value.tiles.find(tile => tile.key === key)?.visible) return
    pendingZoom.value.failed.add(key)
    finishZoom(pendingZoom.value)
  } else if (activeTileLayerId.value === layerId && tiles.value.some(tile => tile.key === key && tile.visible)) mapError.value = true
}
function screen(s: Sample) { const p = world(s.latitude, s.longitude); return { x: p.x - center.value.x + width.value / 2, y: p.y - center.value.y + height.value / 2 } }
const path = computed(() => samples.value.map(s => { const p = screen(s); return `${p.x},${p.y}` }).join(' '))
const extent = computed(() => {
  if (!samples.value.length) return null
  const p = samples.value.map(screen), xs = p.map(v => v.x), ys = p.map(v => v.y)
  return { x: Math.min(...xs) - 25, y: Math.min(...ys) - 25, w: Math.max(...xs) - Math.min(...xs) + 50, h: Math.max(...ys) - Math.min(...ys) + 50 }
})
const peak = computed(() => samples.value.reduce<Sample | null>((a, s) => !a || s.dbm > a.dbm ? s : a, null))
const peakPosition = computed(() => peak.value ? screen(peak.value) : null)
const meterPixels = computed(() => 1 / (156543.03392 * Math.cos(latitude.value * Math.PI / 180) / 2 ** zoom.value))
const settingsOpen = ref(true)
const enlarged = ref(false)
const mapScale = computed(() => {
  const target = Math.min(120, width.value * .23) / meterPixels.value
  if (!Number.isFinite(target) || target <= 0) return { pixels: 0, label: '' }
  const base = 10 ** Math.floor(Math.log10(target))
  const step = [5, 2.5, 2, 1].find(value => value * base <= target) ?? 1
  const metres = step * base
  return { pixels: metres * meterPixels.value, label: metres >= 1000 ? metres / 1000 + ' km' : metres + ' m' }
})
function example() {
  pendingZoom.value = null
  band.value = '2460–2464 MHz'
  const result: Sample[] = [], baseLat = 29.533, baseLon = 106.604
  for (let row = 0; row < 11; row++) for (let col = 0; col < 11; col++) {
    const x = (row % 2 ? 10 - col : col) * 1.4 - 7, y = row * 1.4 - 7
    result.push({ latitude: baseLat + y / 111320, longitude: baseLon + x / (111320 * Math.cos(baseLat * Math.PI / 180)),
      dbm: -94 + 48 * Math.exp(-((x - 1.5) ** 2 / 15 + (y + 1.3) ** 2 / 20)) + 8 * Math.exp(-((x + 4) ** 2 + (y - 4) ** 2) / 12), time: row * 11 + col })
  }
  samples.value = result; latitude.value = baseLat; longitude.value = baseLon; zoom.value = 21
  void completeGrid()
}
function color(t: number) {
  const stops = [[14, 48, 146], [0, 145, 208], [17, 205, 164], [152, 224, 63], [255, 207, 49], [255, 76, 53]]
  const n = Math.max(0, Math.min(.999, t)) * (stops.length - 1), i = Math.floor(n), f = n - i
  return stops[i]!.map((v, k) => Math.round(v * (1 - f) + stops[i + 1]![k]! * f))
}
function draw() {
  nextTick(() => {
    const c = canvas.value, ctx = c?.getContext('2d'); if (!c || !ctx) return
    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    const pixelWidth = Math.round(width.value * ratio), pixelHeight = Math.round(height.value * ratio)
    if (c.width !== pixelWidth) c.width = pixelWidth
    if (c.height !== pixelHeight) c.height = pixelHeight
    ctx.clearRect(0, 0, c.width, c.height)
    if (!heat.value) return
    // Offline viewing has no DLL. Display the supplied points without inventing intermediate values.
    if (localEdition) {
      ctx.globalAlpha = opacity.value / 100
      for (const p of samples.value) {
        const { x, y } = screen(p)
        if (x < -4 || y < -4 || x > width.value + 4 || y > height.value + 4) continue
        ctx.fillStyle = 'rgb(' + color((p.dbm + 100) / 60).join(',') + ')'
        ctx.fillRect((x - 3) * ratio, (y - 3) * ratio, 6 * ratio, 6 * ratio)
      }
      return
    }
    if (!grid) return
    const raster = document.createElement('canvas'); raster.width = grid.cols; raster.height = grid.rows
    const rc = raster.getContext('2d')!, image = rc.createImageData(grid.cols, grid.rows)
    grid.values.forEach((value, i) => { if (value === null) return; const rgb = color((value + 100) / 60); image.data.set([...rgb, Math.round(opacity.value * 2.55)], i * 4) })
    rc.putImageData(image, 0, 0)
    const a = screen({ latitude: grid.maxLat, longitude: grid.minLon, dbm: 0, time: 0 }), b = screen({ latitude: grid.minLat, longitude: grid.maxLon, dbm: 0, time: 0 })
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(raster, a.x * ratio, a.y * ratio, (b.x - a.x) * ratio, (b.y - a.y) * ratio)
  })
}
async function poll() {
  if (localEdition || disposed || inactive || restarting.value || recorded.value || demo.value) return
  const generation = samplingGeneration
  const startedAt = performance.now()
  try {
    const result = await fetchSan60State(), s = result.state
    if (disposed || inactive || generation !== samplingGeneration) return
    update(result, performance.now() - startedAt)
    if (!serviceAvailable.value || !s) return
    // Follow the shared backend selection; other open tabs must not force an old band back.
    if (s?.band.length === 2) targetCenterMhz.value = (s.band[0]! + s.band[1]!) / 2
    band.value = s?.band ? `${s.band.join('–')} MHz` : '等待频段'
    const values = (s?.spatial?.track || []).filter(p => Number.isFinite(p.latitude) && Number.isFinite(p.longitude))
      .map(p => ({ latitude: p.latitude!, longitude: p.longitude!, dbm: p.dbm, time: p.time }))
    samples.value = values
    if (values.length && !hadPosition) { locate(); hadPosition = true }
    await completeGrid()
  } catch {
    if (!disposed && generation === samplingGeneration) update(null)
  } finally {
    if (!disposed && !inactive && generation === samplingGeneration) timer = setTimeout(poll, serviceAvailable.value ? 250 : 2500)
  }
}
let hadPosition = false
function changeMode() {
  ++samplingGeneration; ++interpolationGeneration; clearTimeout(timer)
  restartFeedback.value = ''; importFeedback.value = ''; samples.value = []; grid = null; hadPosition = false
  update(null)
  if (demo.value) example()
  else {
    band.value = '—'
    interpolationStatus.value = localEdition ? '可选示例或导入采集记录' : '等待空间采样点'
    showQixia(); void poll()
  }
}
async function restartSampling() {
  if (!canCollect.value || restarting.value) return
  restarting.value = true; restartFeedback.value = ''; ++samplingGeneration; ++interpolationGeneration
  clearTimeout(timer)
  try {
    await controlSan60({ action: 'clear' })
    // Clear the UI as soon as the server confirms, even if resume subsequently fails.
    grid = null; samples.value = []; lastGridKey = ''; renderedBandKey = ''; hadPosition = false
    interpolationStatus.value = '等待新一轮空间采样点'; draw()
    await controlSan60({ action: 'live' })
    restartFeedback.value = `已于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })} 重新开始采样`
  } catch (error) {
    restartFeedback.value = `重新采集失败：${error instanceof Error ? error.message : '服务不可用'}`
  } finally {
    restarting.value = false
    if (!disposed) void poll()
  }
}
async function changeTargetFrequency(event: Event) {
  const select = event.target as HTMLSelectElement, nextCenter = Number(select.value)
  if (demo.value || restarting.value || !frequencies.value.some(option => option.value === nextCenter)) return
  if (recorded.value) { targetCenterMhz.value = nextCenter; showRecordedBand(); return }
  if (!canCollect.value) return
  restarting.value = true; restartFeedback.value = ''; ++samplingGeneration; ++interpolationGeneration; clearTimeout(timer)
  try {
    await controlSan60({ action: 'settings', band: [nextCenter - targetBandwidthMhz / 2, nextCenter + targetBandwidthMhz / 2], voxel: .1 })
    targetCenterMhz.value = nextCenter; band.value = `${nextCenter - 2}–${nextCenter + 2} MHz`
    grid = null; samples.value = []; lastGridKey = ''; renderedBandKey = ''; hadPosition = false
    interpolationStatus.value = '等待新频段空间采样点'; draw()
    await controlSan60({ action: 'live' })
    restartFeedback.value = `已切换至 ${mhz(nextCenter)}，重新开始采样`
  } catch (error) {
    select.value = String(targetCenterMhz.value)
    restartFeedback.value = `频率切换失败：${error instanceof Error ? error.message : '服务不可用'}`
  } finally { restarting.value = false; if (!disposed) void poll() }
}
function zoomBy(delta: number) {
  const targetZoom = Math.max(3, Math.min(22, zoom.value + delta))
  if (targetZoom === zoom.value) return
  const previous = activeTiles.value ?? tiles.value
  cancelZoomLoad()
  activeTiles.value = previous
  zoom.value = targetZoom
  mapError.value = false
  const next = tilesAtZoom(targetZoom)
  const available = new Set(previous.filter(tile => decodedTiles.has(tile.key)).map(tile => tile.key))
  if (!next.filter(tile => tile.visible).every(tile => available.has(tile.key))) {
    const frame = { id: ++nextTileLayerId, tiles: next, loaded: reactive(new Set<string>()), failed: new Set<string>() }
    pendingZoom.value = frame
    tileLoadTimeout = setTimeout(() => {
      finishZoom(frame, true)
    }, 6000)
  }
  draw()
}
function locate() {
  const range = coordinateRange.value
  if (range) fitRange(range, 156, 220)
}
function showQixia() { fitRange(qixia, 52, 80) }
function fitRange(range: typeof qixia, paddingX: number, paddingY: number) {
  cancelZoomLoad()
  activeTiles.value = null
  mapError.value = false
  latitude.value = (range.minLat + range.maxLat) / 2
  longitude.value = (range.minLon + range.maxLon) / 2
  const a = world(range.maxLat, range.minLon, 21)
  const b = world(range.minLat, range.maxLon, 21)
  const fit = Math.min(Math.max(1, width.value - paddingX) / Math.max(1, Math.abs(b.x - a.x)),
    Math.max(1, height.value - paddingY) / Math.max(1, Math.abs(b.y - a.y)))
  zoom.value = Math.max(3, Math.min(21, 21 + Math.floor(Math.log2(fit))))
  draw()
}
function down(e: PointerEvent) { if (e.button !== 0 || drag || (e.target as HTMLElement).closest('button,a,input')) return; pendingZoom.value = null; stage.value?.setPointerCapture(e.pointerId); drag = { id: e.pointerId, x: e.clientX, y: e.clientY, cx: center.value.x, cy: center.value.y, active: false } }
function move(e: PointerEvent) {
  if (!drag || drag.id !== e.pointerId) return
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y
  if (!drag.active && Math.hypot(dx, dy) < 4) return
  drag.active = true
  setCenter(drag.cx - dx, drag.cy - dy); draw()
}
function endDrag(e: PointerEvent) {
  if (drag?.id !== e.pointerId) return
  drag = null
  if (stage.value?.hasPointerCapture(e.pointerId)) stage.value.releasePointerCapture(e.pointerId)
}
function exportData() {
  const frequency = frequencyInfo.value
  if (!frequency || !samples.value.length) return
  const capture: CaptureRecord = recorded.value ?? {
    format: 'san60-rtk-heatmap-v1',
    session_id: new Date().toISOString(),
    demo: demo.value || kind.value === 'demo',
    bands: [{ center_mhz: frequency.center, bandwidth_mhz: frequency.bandwidth, points: samples.value }],
  }
  const url = URL.createObjectURL(new Blob([JSON.stringify(capture)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = capture.demo ? 'signal-heatmap-demo.json' : 'signal-heatmap.json'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
onMounted(() => {
  void loadGaodeCache()
  if (demo.value) example()
  else interpolationStatus.value = localEdition ? '可选示例或导入采集记录' : '等待空间采样点'
  let initial = true
  observer = new ResizeObserver(entries => {
    const rect = entries[0]!.contentRect
    if (!rect.width || !rect.height) return
    pendingZoom.value = null
    width.value = rect.width
    height.value = rect.height
    if (initial && !demo.value && !samples.value.length) showQixia()
    else draw()
    initial = false
  }); if (stage.value) observer.observe(stage.value); void poll() })
onBeforeUnmount(() => { disposed = true; gaodeCacheRequest.abort(); cancelZoomLoad(); clearTimeout(timer); observer?.disconnect() })
onActivated(() => { if (inactive) { inactive = false; draw(); void poll() } })
onDeactivated(() => { enlarged.value = false; inactive = true; cancelZoomLoad(); ++samplingGeneration; clearTimeout(timer); update(null) })
</script>

<template>
  <div class="heatmap-app" :class="{ embedded }">
    <header class="top"><div class="brand"><span class="brand-icon">◉</span><div><strong>电磁空间态势</strong><small>ELECTROMAGNETIC FIELD / SATELLITE</small></div></div><nav><RouterLink to="/situational-awareness">频谱与定位</RouterLink><span class="selected">卫星热力图</span></nav><div class="status"><i :class="{ live: online }" />{{ sourceLabel }}</div></header>
    <div class="summary">
      <div class="summary-title"><MapIcon :size="18" />卫星信号热力图</div>
      <div class="readings">
        <div><span>有效采样点</span><strong>{{ samples.length.toLocaleString() }}</strong></div>
        <div><span>最强功率</span><strong>{{ peak?.dbm.toFixed(1) ?? '—' }} <small>dBm</small></strong></div>
        <div><span>目标频段</span><strong>{{ band }}</strong></div>
        <div><span>定位状态</span><strong>{{ quality }}</strong></div>
      </div>
      <div class="actions">
        <ContextHelp title="卫星热力图说明">
          <p><strong>热区与轨迹</strong>热区表示采样位置的接收功率较高。轨迹连接采样点，测量范围按有效采样点的 WGS84 经纬度计算。</p>
          <p><strong>卫星底图</strong>{{ imagery === 'amap' ? '当前使用高德卫星影像，清晰度随区域变化。' : '当前使用 Sentinel-2 区域合成影像，近距离放大会模糊。' }}</p>
          <p><strong>测试参数</strong>在线采集按选定的中心频率监测，带宽为 4 MHz。切频或重采会清空本次在线样点和热力图，已保存的文件仍可导入。</p>
        </ContextHelp>
        <button :aria-expanded="settingsOpen" aria-controls="heat-settings" @click="settingsOpen = !settingsOpen">
          {{ settingsOpen ? '收起设置' : '展开设置' }}
        </button>
        <button title="导出测量数据" aria-label="导出测量数据" :disabled="!samples.length || !frequencyInfo" @click="exportData"><Download :size="14" />导出数据</button>
      </div>
    </div>
    <main>
      <aside v-show="settingsOpen" id="heat-settings" aria-label="热力图设置">
        <details name="heat-settings-group" open>
          <summary>数据输入<small>{{ recorded ? '采集记录' : demo ? '示例' : localEdition ? '离线底图' : 'SAN60 + RTK' }}</small></summary>
          <div class="settings-body data-input">
            <label>数据源
              <select :value="recorded ? 'recorded' : demo ? 'demo' : 'local'" :disabled="restarting" @change="selectDataSource">
                <option value="demo">示例数据 · 效果预览</option>
                <option value="local">{{ localEdition ? '浏览底图' : '平台 SAN60 + RTK' }}</option>
                <option v-if="recorded" value="recorded">已导入的联合采集记录</option>
              </select>
            </label>
            <label class="import-capture" title="导入联合采集记录"><Upload :size="14" />导入采集记录
              <input type="file" accept=".json,application/json" :disabled="restarting" @change="importCapture">
            </label>
          </div>
        </details>
        <details name="heat-settings-group">
          <summary>地图图层<small>{{ Number(heat) + Number(track) + Number(bounds) }} 层开启</small></summary>
          <div class="settings-body map-layers">
            <label>卫星影像源
              <select v-model="imagery" @change="changeImagery">
                <option value="amap">高德卫星影像</option>
                <option value="eox">EOX Sentinel-2（对比）</option>
              </select>
            </label>
            <label class="check"><input v-model="heat" type="checkbox" @change="draw">信号强度热力图 <span class="swatch" /></label>
            <label class="check"><input v-model="track" type="checkbox">采样轨迹 <span class="line" /></label>
            <label class="check"><input v-model="bounds" type="checkbox">测量区域边界 <span class="outline" /></label>
            <label class="range">热力图不透明度 <b>{{ opacity }}%</b>
              <input v-model.number="opacity" type="range" min="10" max="95" :disabled="!heat" @input="draw">
            </label>
            <p class="note">热区仅表示接收功率较高</p>
          </div>
        </details>
        <details name="heat-settings-group" class="measurement-info">
          <summary>测试参数<small>{{ sourceLabel }}</small></summary>
          <div class="settings-body">
            <label v-if="recorded || canCollect">目标频率
              <select :value="targetCenterMhz" :disabled="restarting || (!recorded && !canCollect)" @change="changeTargetFrequency">
                <option v-if="!frequencies.some(option => Math.abs(option.value - targetCenterMhz) < 1e-6)" :value="targetCenterMhz">当前频率（{{ mhz(targetCenterMhz) }}）</option>
                <option v-for="option in frequencies" :key="option.value" :value="option.value">{{ option.label }}</option>
              </select>
            </label>
            <button class="restart-sampling" type="button" :disabled="!canCollect || restarting" @click="restartSampling">{{ restarting ? '正在重新开始…' : '重新采集' }}</button>
            <p v-if="canCollect" class="note caution">切频或重采会清空在线样点和热力图，已保存文件保留。</p>
            <p v-else class="note">{{ recorded ? '仅查看记录中的频段，不启动采集。' : demo ? '示例数据不参与设备采集。' : '采集需要连接支持实时接收的平台。' }}</p>
            <dl>
              <dt>中心频率</dt><dd>{{ mhz(frequencyInfo?.center) }}<small v-if="canCollect && snapshot?.frequency_mode === 'manual'" class="auto-label">固定目标频率</small></dd>
              <dt>带宽</dt><dd>{{ mhz(frequencyInfo?.bandwidth) }}</dd>
            </dl>
          </div>
        </details>
        <details name="heat-settings-group">
          <summary>测量范围<small>{{ coordinateRange ? 'WGS84' : '暂无采样' }}</small></summary>
          <div class="settings-body">
            <dl>
              <dt>最小经度</dt><dd>{{ coordinate(coordinateRange?.minLon, 'lon') }}</dd>
              <dt>最大经度</dt><dd>{{ coordinate(coordinateRange?.maxLon, 'lon') }}</dd>
              <dt>最小纬度</dt><dd>{{ coordinate(coordinateRange?.minLat, 'lat') }}</dd>
              <dt>最大纬度</dt><dd>{{ coordinate(coordinateRange?.maxLat, 'lat') }}</dd>
            </dl>

          </div>
        </details>
        <div class="source">
          <span><i :class="{ live: online }" />{{ message }}</span>
          <span>{{ interpolationStatus }}</span>
          <p v-if="importFeedback" class="restart-feedback" role="status">{{ importFeedback }}</p>
          <p v-if="restartFeedback" class="restart-feedback" role="status">{{ restartFeedback }}</p>
        </div>
      </aside>
      <div ref="stage" class="map" :class="{ enlarged }" tabindex="0" aria-label="卫星信号分布地图" @keydown.esc="enlarged = false" :aria-busy="!!pendingZoom" @pointerdown="down" @pointermove="move" @pointerup="endDrag" @pointercancel="endDrag" @lostpointercapture="endDrag" @wheel.prevent="zoomBy($event.deltaY < 0 ? 1 : -1)">
      <img v-for="tile in overview" :key="tile.key" class="tile" alt="" draggable="false" fetchpriority="low"
        :src="tile.url" :style="{ left: tile.x + 'px', top: tile.y + 'px', width: tile.size + 'px', height: tile.size + 'px' }">
      <div v-for="layer in tileLayers" :key="layer.id" class="imagery-layer" :class="{ 'imagery-pending': layer.loaded }" aria-hidden="true">
        <img v-tile-retry v-for="tile in layer.tiles" :key="tile.key" class="tile" :class="{ 'tile-awaiting-decode': layer.loaded && !layer.loaded.has(tile.key) }" :src="tile.url" :data-fallback="tile.fallback" :data-visible="tile.visible" :style="{ left: tile.x + 'px', top: tile.y + 'px', width: tile.size + 'px', height: tile.size + 'px' }" draggable="false" alt="" @load="tileLoaded(layer.id, tile.key, $event)" @error="onTileError(layer.id, tile.key, $event)">
      </div>
      <canvas ref="canvas" class="overlay" />
      <svg class="overlay" :viewBox="`0 0 ${width} ${height}`"><rect v-if="bounds && extent" :x="extent.x" :y="extent.y" :width="extent.w" :height="extent.h" fill="none" stroke="#e7dd90" stroke-width="1.5" stroke-dasharray="7 5"/><polyline v-if="track" :points="path" fill="none" stroke="#7bfff0" stroke-opacity=".8" stroke-width="1.5"/><g v-if="peakPosition"><circle :cx="peakPosition.x" :cy="peakPosition.y" r="12" fill="none" stroke="#fff"/><circle :cx="peakPosition.x" :cy="peakPosition.y" r="3" fill="white"/><text :x="peakPosition.x + 18" :y="peakPosition.y - 14" fill="white" stroke="#071b24" stroke-width="3" paint-order="stroke" font-size="13">峰值 {{ peak?.dbm.toFixed(1) }} dBm</text></g></svg>
      <div class="map-top">
        <button type="button" title="返回南京市栖霞区全景" @click="showQixia"><LocateFixed :size="14" />南京市栖霞区</button>
        <span>{{ imageryName }}</span>
        <span :class="{ warning: !online && !recorded }">{{ sourceLabel }}</span>
      </div>
      <div v-if="mapError" class="map-alert">部分影像加载失败，缩放仍可用</div>
      <div v-if="!demo && !samples.length" class="empty">
        {{ recorded ? '本频段暂无采样点' : localEdition ? '可选择示例数据或导入采集记录' : live ? '等待有效定位与频谱配对' : '暂无采样数据' }}
      </div>
      <div class="map-tools">
        <button :aria-label="enlarged ? '还原地图' : '放大视图'" :title="enlarged ? '还原地图 (Esc)' : '放大视图'" @click="enlarged = !enlarged">
          <Minimize2 v-if="enlarged" :size="17" /><Maximize2 v-else :size="17" />
        </button>
        <button aria-label="放大地图" :disabled="zoom >= 22" title="放大地图" @click="zoomBy(1)"><Plus :size="18" /></button>
        <output class="zoom-level" aria-label="地图缩放级别">{{ zoom }}</output>
        <button aria-label="缩小地图" :disabled="zoom <= 3" title="缩小地图" @click="zoomBy(-1)"><Minus :size="18" /></button>
        <button aria-label="定位测量区域" title="定位测量区域" :disabled="!samples.length" @click="locate"><LocateFixed :size="18" /></button>
      </div>
      <div v-show="heat" class="legend">
        <div>接收功率 <b>dBm</b></div>
        <div class="gradient">
          <i v-if="peak" :style="{ left: Math.max(0, Math.min(100, (peak.dbm + 100) / 60 * 100)) + '%' }" />
        </div>
        <div class="ticks"><span>−100</span><span>−80</span><span>−60</span><span>−40</span></div>
      </div>
      <div class="map-footer"><span>{{ coordinate(latitude, 'lat') }} · {{ coordinate(longitude, 'lon') }} <b>WGS84</b></span><a v-if="imagery === 'amap'" href="https://www.amap.com" target="_blank" rel="noreferrer">© 高德地图 · 卫星影像</a><a v-else href="https://maps.eox.at" target="_blank" rel="noreferrer">Sentinel-2 cloudless © EOX · Contains modified Copernicus Sentinel data 2024</a></div>
      <div class="scale" :style="{ width: mapScale.pixels + 'px' }">{{ mapScale.label }}</div>
    </div></main>
  </div>
</template>

<style scoped>
.heatmap-app {
  --line: #294953;
  --panel: #0b2026;
  --glass: #0b2026f7;
  --power: linear-gradient(90deg, #c2eeee, #0091d0, #11cda4, #98e03f, #ffcf31, #ff4c35);
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: max(520px, 100dvh);
  color: #e8f7f6;
  font: 13px/1.5 'Microsoft YaHei', sans-serif;
  container: heatmap / inline-size;
}
.heatmap-app.embedded { min-height: max(480px, calc(100dvh - 98px)); }
@media (max-width: 760px) {
  .heatmap-app.embedded { min-height: max(480px, calc(100dvh - 102px)); }
}
@media (max-width: 621px) {
  .heatmap-app.embedded { min-height: max(480px, calc(100dvh - 146px)); }
}
.embedded > .top { display: none; }
.top, .brand, nav, .summary, .actions, .summary-title, button, .import-capture, .check, summary, .map-top, .map-footer, .ticks {
  display: flex;
  align-items: center;
  gap: 8px;
}
.top { justify-content: space-between; padding: 12px; }
.brand small { display: block; }
nav a, .summary-title svg, .range b, .readings div:nth-child(2) strong { color: #61dfd1; }
.summary, details, .map { border: 1px solid var(--line); border-radius: 10px; background: var(--panel); }
.summary { justify-content: space-between; flex-wrap: wrap; padding: 9px 14px; gap: 12px; }
.summary-title { font-size: 15px; font-weight: 600; }
.readings { display: flex; flex: 1; justify-content: space-evenly; gap: 10px; min-width: 0; }
.readings > div { padding-left: 14px; border-left: 1px solid var(--line); overflow-wrap: anywhere; }
.readings span, label, dt, .note, .readings small { font-size: 12px; color: #90b2b8; }
.readings strong { display: block; margin-top: 3px; color: #e8f7f6; font: 600 16px/1.3 Consolas, 'Microsoft YaHei', sans-serif; }
.readings small { font-weight: 400; }
main { display: flex; flex: 1 0 auto; gap: 12px; }
aside { width: clamp(242px, 22%, 282px); flex: none; display: grid; gap: 8px; align-content: start; }
details { min-width: 0; border-radius: 9px; }
summary {
  list-style: none;
  padding: 8px 12px;
  min-height: 42px;
  border-radius: 8px;
  cursor: pointer;
  font-weight: 600;
}
summary::-webkit-details-marker { display: none; }
summary small { margin-left: auto; font-size: 12px; font-weight: 400; color: #90b2b8; }
summary::after {
  content: '';
  width: 7px;
  height: 7px;
  margin-inline: 3px 2px;
  border: solid currentColor;
  border-width: 0 1.5px 1.5px 0;
  transform: rotate(-45deg);
}
summary:hover, details[open] > summary { background: #183e46; color: #61dfd1; }
details[open] > summary { border-radius: 8px 8px 0 0; }
details[open] > summary::after { transform: rotate(45deg); }
.settings-body { padding: 10px 12px 12px; }
button, .import-capture, select {
  box-sizing: border-box;
  justify-content: center;
  padding: 8px 11px;
  border-radius: 6px;
  border: 1px solid #294953;
  font: inherit;
  font-size: 12px;
  color: #e8f7f6;
  background: #0e2a31;
  cursor: pointer;
}
button:hover:not(:disabled), .import-capture:hover { border-color: #61dfd1; color: #61dfd1; }
button:disabled { opacity: .5; cursor: default; }
button:focus-visible, summary:focus-visible, .import-capture:focus-within, select:focus-visible { outline: 2px solid #61dfd1; }
select { display: block; width: 100%; min-width: 0; margin: 4px 0 8px; padding: 6px 8px; }
.import-capture, .restart-sampling { width: fit-content; max-width: 100%; min-height: 32px; padding: 6px 11px; }
.import-capture { position: relative; overflow: hidden; border-style: dashed; }
.import-capture input { position: absolute; inset: 0; width: 100%; opacity: 0; cursor: pointer; }
.source {
  display: grid;
  gap: 5px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--panel);
  font-size: 12px;
  color: #90b2b8;
  overflow-wrap: anywhere;
}
.source span:first-child { color: #c8e0e2; }
.source .restart-feedback { margin: 0; color: #61dfd1; }
.source i { display: inline-block; width: 7px; height: 7px; border-radius: 50%; margin-right: 7px; background: #b5620d; }
.source i.live { background: #66e6ac; }
.check { margin: 8px 0; color: #c8e0e2; cursor: pointer; }
input { accent-color: #61dfd1; }
.check input { width: 15px; height: 15px; margin: 0; }
.swatch, .line, .outline { margin-left: auto; width: 26px; height: 5px; background: var(--power); }
.line { height: 2px; background: #7bfff0; box-shadow: 0 0 0 1px #236e82; }
.outline { height: 11px; background: #25364e; border: 1px dashed #e7dd90; }
.range { display: block; padding-top: 2px; }
.range b { float: right; }
.range input { display: block; width: 100%; margin: 8px 0 0; }
.note { margin: 8px 0 0; line-height: 1.55; }
.note.caution { color: #f4c374; }
.restart-sampling { background: #61dfd1; border-color: #61dfd1; color: #102027; }
dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px; margin: 0; }
.measurement-info dl { margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--line); }
dd { text-align: right; margin: 0; font: 13px Consolas, monospace; overflow-wrap: anywhere; }
.auto-label { display: block; font: 11px 'Microsoft YaHei', sans-serif; color: #61dfd1; }
.map { position: relative; min-width: 0; min-height: 380px; flex: 1; overflow: hidden; touch-action: none; cursor: grab; background: #142e36; isolation: isolate; }
.map:active { cursor: grabbing; }
.map.enlarged { position: fixed; inset: 12px; z-index: 1300; box-shadow: 0 0 0 100vmax #101931b3; }
.imagery-layer, .overlay { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.tile-awaiting-decode { visibility: hidden; }
.tile { position: absolute; max-width: none; user-select: none; }
.map-top, .map-tools, .legend, .map-footer, .scale, .empty, .map-alert { position: absolute; font-size: 12px; }
.map-top, .legend, .scale, .empty, .map-alert { pointer-events: none; }
.map-top button { pointer-events: auto; background: #61dfd1; color: #102027; border: 1px solid #61dfd1; gap: 5px; }
.map-top { top: 14px; left: 14px; gap: 6px; flex-wrap: wrap; max-width: calc(100% - 80px); }
.map-top span, .legend, .empty, .map-alert, .map-tools {
  border: 1px solid #294953;
  background: var(--glass);
  border-radius: 7px;
  box-shadow: 0 3px 14px #0003;
  padding: 7px 11px;
}
.map-top .warning, .map-alert { color: #f4c374; background: #423425; }
.map-tools { display: grid; right: 14px; top: 14px; padding: 3px; }
.map-tools button { width: 34px; height: 34px; border: none; background: transparent; padding: 0; }
.map-tools button:hover:not(:disabled) { background: #183e46; }
.map-tools button:first-child, .map-tools button:last-child { border-radius: 0; }
.map-tools button:first-child { border-bottom: 1px solid #294953; }
.map-tools button:last-child { border-top: 1px solid #294953; }
.zoom-level { text-align: center; font: 13px Consolas, monospace; color: #61dfd1; }
.legend { bottom: 46px; right: 14px; width: clamp(165px, 25%, 250px); padding: 10px 14px; }
.legend b { float: right; color: #90b2b8; font-weight: 400; }
.gradient { position: relative; height: 9px; border-radius: 3px; background: var(--power); margin: 9px 0 5px; }
.gradient i { position: absolute; top: -3px; bottom: -3px; width: 3px; transform: translateX(-50%); border-radius: 2px; background: white; box-shadow: 0 0 3px #05151e; }
.ticks, .map-footer { justify-content: space-between; color: #c8e0e2; font: 11px Consolas, monospace; }
.map-footer { bottom: 0; left: 0; right: 0; padding: 9px 14px; background: var(--glass); flex-wrap: wrap; }
.map-footer a { color: #c8e0e2; text-decoration: none; font: 11px sans-serif; }
.map-footer b { color: #61dfd1; }
.scale { left: 16px; bottom: 50px; color: white; text-align: center; border: 2px solid white; border-top: 0; padding-bottom: 3px; text-shadow: 0 1px 4px black, 0 0 3px black; box-shadow: 0 1px 2px #0008; }
.empty, .map-alert { top: 50%; left: 50%; transform: translate(-50%, -50%); width: max-content; max-width: calc(100% - 110px); text-align: center; }
.empty { top: auto; bottom: 47px; transform: translateX(-50%); }
.map-alert { top: 90px; }
@container heatmap (max-width: 1100px) {
  .summary-title { display: none; }
  .readings > div { padding-left: 8px; }
  .readings > div:first-child { padding-left: 0; border-left: 0; }
  .readings strong { font-size: 14px; }
  .readings { justify-content: space-between; }
  .actions button { min-height: 32px; padding: 5px 8px; }
  .summary { gap: 16px; }
}
@container heatmap (max-width: 940px) {
  .empty { top: 50%; bottom: auto; }
  .map-footer { padding: 8px 10px; gap: 5px; }
  .map-footer a { overflow-wrap: anywhere; }
  .legend { bottom: 66px; right: 8px; }
  .scale { bottom: 70px; left: 8px; }
}
@container heatmap (max-width: 710px) {
  main { flex-direction: column; gap: 8px; }
  .map { min-height: 332px; }
  aside { width: auto; }
  .summary { gap: 8px; padding: 8px 10px; }
  .readings { gap: 6px; }
  .actions { flex-wrap: wrap; }
  @supports selector(details::details-content) {
    aside { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
    details { display: contents; }
    summary, details[open] > summary {
      grid-row: 1;
      justify-content: center;
      min-height: 34px;
      padding: 5px;
      gap: 4px;
      border: 1px solid var(--line);
      border-radius: 6px;
      font-size: 12px;
    }
    summary:not(:hover) { background: var(--panel); }
    details[open] > summary { background: #183e46; border-color: #bdcffc; }
    summary small { display: none; }
    details::details-content, .source { grid-column: 1 / -1; }
    details:not([open])::details-content { display: none; }
    .settings-body { padding: 8px 10px; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; }
    .source { display: flex; flex-wrap: wrap; gap: 4px 18px; padding: 6px 10px; }
    .data-input { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .data-input label:first-child { flex: 1 0 207px; display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 8px; }
    .data-input select { margin: 0; }
  }
}
@container heatmap (520px < width <= 710px) {
  .measurement-info .settings-body, .map-layers {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 6px 12px;
  }
  .measurement-info label, .map-layers label:first-child { display: flex; gap: 8px; align-items: center; white-space: nowrap; }
  .measurement-info select, .map-layers select, .map-layers .check, .settings-body .note { margin: 0; }
  .measurement-info dl { margin: 0; padding-top: 5px; grid-template-columns: auto 1fr auto 1fr; }
  .measurement-info .auto-label { display: inline; margin-left: 6px; }
  .measurement-info dl, .settings-body .note { grid-column: 1 / -1; }
  .map-layers { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .map-layers label:first-child { grid-column: 1 / 3; }
  .map-layers .range { grid-area: 1 / 3; padding: 0; }
  .map-layers .range input { margin-top: 1px; }
}
@container heatmap (max-width: 580px) {
  .readings { display: grid; grid-template-columns: 1fr 1fr; flex-basis: 100%; }
  .readings > div:nth-child(3) { border-left: 0; padding-left: 0; }
  .map-footer { font-size: 10px; gap: 4px; }
  .map-top span { padding: 5px 7px; }
}
@container heatmap (max-width: 390px) {
  summary::after { display: none; }
  .legend { width: 133px; padding: 6px; }
  .scale { bottom: 128px; }
}
.summary, details { box-shadow: 0 4px 16px #02131640; }
button[aria-expanded="true"] { color: #61dfd1; border-color: #bdcffc; background: #183e46; }
.map-top button:hover:not(:disabled), .restart-sampling:hover:not(:disabled) {
  background: #195766; border-color: #195766; color: white;
}
.map-top .warning, .map-alert { border-color: #8c7044; }
</style>
