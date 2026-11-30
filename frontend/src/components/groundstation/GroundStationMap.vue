<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Crosshair, Expand, Flag, Globe2, LocateFixed, Minus, Navigation, Plus } from '@lucide/vue'
import type { MapCoordinate, MapFeature } from '@/types/groundStationMap'
import {
  clamp,
  fitMapBounds,
  isMapCoordinate,
  nearestWorldX,
  projectMapCoordinate,
  unprojectMapCoordinate,
  wrapWorldX,
  type WorldPoint,
} from './mapProjection'

type MapTool = 'pan' | 'waypoint' | 'takeoff' | 'roi' | 'fence' | 'rally'
type PointerGesture = { id: number; start: WorldPoint; center: WorldPoint }
type MapTile = { key: string; url: string; left: number; top: number }

const props = defineProps<{
  features: MapFeature[]
  tool: MapTool
  center?: MapCoordinate | null
  selectedId?: string | null
}>()
const emit = defineEmits<{ place: [coordinate: MapCoordinate]; select: [id: string] }>()

const minZoom = 0
const maxZoom = 19
const tileSize = 256
const defaultCenter = { lat: 20, lon: 0 }
const defaultXyz = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'
const xyzTemplate = (import.meta.env.VITE_GROUND_STATION_XYZ_TILES as string | undefined)?.trim() || defaultXyz
const xyzAttribution = (import.meta.env.VITE_GROUND_STATION_XYZ_ATTRIBUTION as string | undefined)?.trim()
const isOsm = xyzTemplate === defaultXyz
const toolNames: Record<MapTool, string> = {
  pan: '平移地图', waypoint: '添加航点', takeoff: '设置起飞点', roi: '设置兴趣点',
  fence: '添加围栏顶点', rally: '添加集结点',
}
const featureNames: Record<MapFeature['kind'], string> = {
  route: '航线', fence: '围栏', rally: '集结点', roi: '兴趣点', track: '轨迹', vehicle: '设备', rehearsal: '演练无人机',
}
const directionKeys: Record<string, WorldPoint | undefined> = {
  ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 },
}

const surface = ref<HTMLElement | null>(null)
const backdrop = ref<HTMLCanvasElement | null>(null)
const dimensions = ref({ width: 0, height: 0 })
const camera = ref({ ...projectMapCoordinate(defaultCenter), zoom: 2 })
const cursor = ref<WorldPoint | null>(null)
const dragging = ref(false)
const basemap = ref<'satellite' | 'street'>('satellite')
const satellite = ref<'loading' | 'ready' | 'unavailable'>('loading')
const failedTiles = ref(new Set<string>())
let gesture: PointerGesture | undefined
let observer: ResizeObserver | undefined
let satelliteImage: HTMLImageElement | undefined
let lastWheelAt = 0

const worldSize = computed(() => tileSize * 2 ** camera.value.zoom)
const visibleBounds = computed(() => ({
  left: camera.value.x - dimensions.value.width / (2 * worldSize.value),
  top: camera.value.y - dimensions.value.height / (2 * worldSize.value),
  right: camera.value.x + dimensions.value.width / (2 * worldSize.value),
  bottom: camera.value.y + dimensions.value.height / (2 * worldSize.value),
}))

function setCamera(center: WorldPoint, zoom = camera.value.zoom) {
  camera.value = { x: wrapWorldX(center.x), y: clamp(center.y, 0, 1), zoom: clamp(zoom, minZoom, maxZoom) }
}

function resetView() {
  const center = isMapCoordinate(props.center) ? props.center : defaultCenter
  setCamera(projectMapCoordinate(center), center === defaultCenter ? 2 : 14)
}

function atScreen(point: WorldPoint): WorldPoint {
  return {
    x: visibleBounds.value.left + point.x / worldSize.value,
    y: visibleBounds.value.top + point.y / worldSize.value,
  }
}

function onScreen(point: WorldPoint): WorldPoint {
  return {
    x: (point.x - visibleBounds.value.left) * worldSize.value,
    y: (point.y - visibleBounds.value.top) * worldSize.value,
  }
}

function screenCenter(): WorldPoint {
  return { x: dimensions.value.width / 2, y: dimensions.value.height / 2 }
}

function zoomBy(delta: number, anchor = screenCenter()) {
  const nextZoom = clamp(camera.value.zoom + delta, minZoom, maxZoom)
  if (nextZoom === camera.value.zoom) return
  const worldAnchor = atScreen(anchor)
  const mid = screenCenter()
  const nextSize = tileSize * 2 ** nextZoom
  setCamera({
    x: worldAnchor.x - (anchor.x - mid.x) / nextSize,
    y: worldAnchor.y - (anchor.y - mid.y) / nextSize,
  }, nextZoom)
}

const validFeatures = computed(() => props.features.flatMap(feature => {
  const points = feature.coordinates.filter(isMapCoordinate).map(projectMapCoordinate)
  return points.length ? [{ feature, points }] : []
}))

function fitFeatures() {
  const points = validFeatures.value.flatMap(({ points }) => points)
  if (!points.length) {
    resetView()
    return
  }
  const bounds = fitMapBounds(points)
  const paddedWidth = Math.max(32, dimensions.value.width - 120)
  const paddedHeight = Math.max(32, dimensions.value.height - 120)
  const desiredSize = Math.min(paddedWidth / bounds.width, paddedHeight / bounds.height)
  setCamera(bounds, Math.min(15, Math.floor(Math.log2(desiredSize / tileSize))))
}

const paths = computed(() => validFeatures.value.flatMap(({ feature, points }) => {
  if (points.length < 2) return []
  let previousX = nearestWorldX(points[0]!.x, camera.value.x)
  const screen = points.map(point => {
    previousX = nearestWorldX(point.x, previousX)
    return onScreen({ x: previousX, y: point.y })
  })
  return [{ ...feature, points: screen.map(({ x, y }) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' '), closed: points.length >= 3 && feature.kind === 'fence' }]
}))

const markers = computed(() => validFeatures.value.flatMap(({ feature, points }) => {
  if (feature.kind === 'track'
    || (points.length > 1 && (feature.kind === 'route' || feature.kind === 'fence' || feature.kind === 'rehearsal'))) return []
  const point = points[0]!
  const screen = onScreen({ x: nearestWorldX(point.x, camera.value.x), y: point.y })
  if (screen.x < -24 || screen.y < -24 || screen.x > dimensions.value.width + 24 || screen.y > dimensions.value.height + 24) return []
  const heading = Number.isFinite(feature.headingDeg) ? feature.headingDeg! : 0
  return [{ ...feature, ...screen, heading }]
}))

const coords = computed(() => unprojectMapCoordinate(cursor.value ? atScreen(cursor.value) : camera.value))
const scale = computed(() => {
  const latitude = unprojectMapCoordinate(camera.value).lat * Math.PI / 180
  const metersPerPixel = 40_075_016.69 * Math.cos(latitude) / worldSize.value
  const maxDistance = metersPerPixel * 100
  const magnitude = 10 ** Math.floor(Math.log10(maxDistance))
  const distance = ([5, 2, 1].find(factor => factor * magnitude <= maxDistance) ?? 1) * magnitude
  return { width: distance / metersPerPixel, label: distance >= 1000 ? `${distance / 1000} km` : `${distance} m` }
})

function formatCoordinate(value: number, positive: string, negative: string) {
  return `${Math.abs(value).toFixed(5)}° ${value < 0 ? negative : positive}`
}

function localPoint(event: MouseEvent): WorldPoint {
  const rect = surface.value!.getBoundingClientRect()
  return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

function startGesture(event: PointerEvent) {
  if (event.button !== 0 || !event.isPrimary || !surface.value) return
  gesture = { id: event.pointerId, start: localPoint(event), center: { x: camera.value.x, y: camera.value.y } }
  if (document.activeElement !== surface.value) surface.value.focus({ preventScroll: true })
  surface.value.setPointerCapture?.(event.pointerId)
}

function moveGesture(event: PointerEvent) {
  if (!surface.value) return
  const position = localPoint(event)
  cursor.value = position
  if (!gesture || gesture.id !== event.pointerId) return
  const dx = position.x - gesture.start.x
  const dy = position.y - gesture.start.y
  if (!dragging.value && Math.hypot(dx, dy) < 4) return
  dragging.value = true
  setCamera({ x: gesture.center.x - dx / worldSize.value, y: gesture.center.y - dy / worldSize.value })
}

function placeAt(position: WorldPoint) {
  if (props.tool === 'pan') return
  const point = atScreen(position)
  if (point.y >= 0 && point.y <= 1) emit('place', unprojectMapCoordinate(point))
}

function finishGesture(event: PointerEvent) {
  if (!gesture || gesture.id !== event.pointerId || !surface.value) return
  const point = localPoint(event)
  if (!dragging.value && event.type === 'pointerup'
    && point.x >= 0 && point.y >= 0 && point.x <= dimensions.value.width && point.y <= dimensions.value.height) placeAt(point)
  gesture = undefined
  dragging.value = false
  if (surface.value.hasPointerCapture?.(event.pointerId)) surface.value.releasePointerCapture(event.pointerId)
}

function onWheel(event: WheelEvent) {
  if (event.deltaY === 0 || !surface.value) return
  if (event.timeStamp - lastWheelAt < 75 && lastWheelAt > 0) return
  lastWheelAt = event.timeStamp
  zoomBy(event.deltaY < 0 ? 1 : -1, localPoint(event))
}

function onKeyDown(event: KeyboardEvent) {
  const step = 80 / worldSize.value
  const delta = directionKeys[event.key]
  if (delta) setCamera({ x: camera.value.x + delta.x * step, y: camera.value.y + delta.y * step })
  else if (event.key === '+' || event.key === '=') zoomBy(1)
  else if (event.key === '-') zoomBy(-1)
  else if (event.key === 'Home') resetView()
  else if (event.key === 'Enter' && props.tool !== 'pan') placeAt(screenCenter())
  else return
  event.preventDefault()
}

const visibleTiles = computed<MapTile[]>(() => {
  if (basemap.value !== 'street' || !dimensions.value.width || !dimensions.value.height) return []
  const tiles: MapTile[] = []
  const count = 2 ** camera.value.zoom
  const { left, right, top, bottom } = visibleBounds.value
  const startRow = Math.max(0, Math.floor(top * count))
  const endRow = Math.min(count, Math.ceil(bottom * count))
  for (let row = startRow; row < endRow; row += 1) {
    for (let column = Math.floor(left * count); column < Math.ceil(right * count); column += 1) {
      const x = ((column % count) + count) % count
      tiles.push({
        key: `${camera.value.zoom}/${column}/${row}`,
        url: xyzTemplate.replace('{z}', String(camera.value.zoom)).replace('{x}', String(x)).replace('{y}', String(row)),
        left: (column - left * count) * tileSize,
        top: (row - top * count) * tileSize,
      })
    }
  }
  return tiles
})

const mapStatus = computed(() => {
  if (basemap.value === 'street') {
    const failed = visibleTiles.value.filter(tile => failedTiles.value.has(tile.key)).length
    if (failed && failed === visibleTiles.value.length) return '街道底图不可用，已回退'
    return failed ? '部分街道瓦片不可用' : '街道底图'
  }
  if (satellite.value === 'ready') return '离线卫星底图'
  return satellite.value === 'loading' ? '载入卫星底图' : '离线网格'
})

function changeBasemap() {
  basemap.value = basemap.value === 'satellite' ? 'street' : 'satellite'
  failedTiles.value.clear()
}

function drawSatellite() {
  const canvas = backdrop.value
  const image = satelliteImage
  const { width, height } = dimensions.value
  if (!canvas || !image || !image.naturalWidth || !width || !height) return
  const ratio = Math.min(2, window.devicePixelRatio || 1)
  const pixelWidth = Math.max(1, Math.round(width * ratio))
  const pixelHeight = Math.max(1, Math.round(height * ratio))
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth
    canvas.height = pixelHeight
  }
  const context = canvas.getContext('2d')
  if (!context) return
  context.setTransform(ratio, 0, 0, ratio, 0, 0)
  context.clearRect(0, 0, width, height)

  const { left, right, top, bottom } = visibleBounds.value
  const north = Math.max(0, top)
  const south = Math.min(1, bottom)
  if (north >= south) return
  const size = worldSize.value
  for (let copy = Math.floor(left); copy < Math.ceil(right); copy += 1) {
    const west = Math.max(left, copy)
    const east = Math.min(right, copy + 1)
    context.drawImage(image,
      (west - copy) * image.naturalWidth, north * image.naturalHeight,
      (east - west) * image.naturalWidth, (south - north) * image.naturalHeight,
      (west - left) * size, (north - top) * size, (east - west) * size, (south - north) * size,
    )
  }
}

watch(visibleBounds, drawSatellite, { flush: 'post' })
watch(visibleTiles, next => {
  const current = new Set(next.map(tile => tile.key))
  for (const key of failedTiles.value) if (!current.has(key)) failedTiles.value.delete(key)
})
watch(() => [props.center?.lat, props.center?.lon], () => {
  if (isMapCoordinate(props.center)) resetView()
})

onMounted(() => {
  resetView()
  const measure = () => {
    if (!surface.value) return
    const { clientWidth: width, clientHeight: height } = surface.value
    dimensions.value = { width, height }
  }
  measure()
  if (surface.value && typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(measure)
    observer.observe(surface.value)
  }
  satelliteImage = new Image()
  satelliteImage.onload = () => {
    satellite.value = 'ready'
    drawSatellite()
  }
  satelliteImage.onerror = () => { satellite.value = 'unavailable' }
  satelliteImage.src = `${import.meta.env.BASE_URL}ground-station/blue-marble-mercator.jpg`
})

onBeforeUnmount(() => {
  observer?.disconnect()
  if (satelliteImage) {
    satelliteImage.onload = null
    satelliteImage.onerror = null
  }
})

defineExpose({ fitFeatures, resetView })
</script>

<template>
  <div
    ref="surface"
    class="ground-map"
    :class="{ placing: tool !== 'pan', dragging }"
    tabindex="0"
    aria-label="地面站地图，可用方向键平移，加减键缩放，编辑模式下按回车在画面中心添加点位"
    @pointerdown="startGesture"
    @pointermove="moveGesture"
    @pointerup="finishGesture"
    @pointercancel="finishGesture"
    @lostpointercapture="finishGesture"
    @pointerleave="cursor = null"
    @wheel.prevent="onWheel"
    @keydown.self="onKeyDown"
  >
    <canvas ref="backdrop" class="map-layer" aria-hidden="true" />
    <div v-if="basemap === 'street'" class="map-layer" aria-hidden="true">
      <img
        v-for="tile in visibleTiles"
        v-show="!failedTiles.has(tile.key)"
        :key="tile.key"
        :src="tile.url"
        :style="{ left: `${tile.left}px`, top: `${tile.top}px` }"
        alt=""
        draggable="false"
        decoding="async"
        class="map-tile"
        @error="failedTiles.add(tile.key)"
      />
    </div>

    <svg class="map-layer map-lines" aria-hidden="true">
      <g v-for="path in paths" :key="path.id" :data-kind="path.kind">
        <polygon v-if="path.closed" :points="path.points" />
        <polyline v-else :points="path.points" />
      </g>
    </svg>

    <button
      v-for="marker in markers"
      :key="marker.id"
      class="map-marker"
      :class="{ 'is-selected': marker.id === selectedId }"
      :data-kind="marker.kind"
      type="button"
      :aria-label="marker.label || featureNames[marker.kind]"
      :aria-pressed="marker.id === selectedId"
      :style="{ left: `${marker.x}px`, top: `${marker.y}px` }"
      @pointerdown.stop
      @click.stop="emit('select', marker.id)"
    >
      <Navigation v-if="marker.kind === 'vehicle' || marker.kind === 'rehearsal'" :size="18" :style="{ transform: `rotate(${marker.heading - 45}deg)` }" aria-hidden="true" />
      <Flag v-else-if="marker.kind === 'rally'" :size="14" aria-hidden="true" />
      <Crosshair v-else-if="marker.kind === 'roi'" :size="14" aria-hidden="true" />
      <span v-else class="marker-dot" aria-hidden="true" />
      <span v-if="marker.label" class="marker-label" aria-hidden="true">{{ marker.label }}</span>
    </button>

    <span v-if="tool !== 'pan'" class="map-target" aria-hidden="true"><Crosshair :size="20" /></span>

    <div class="map-mode" @pointerdown.stop>
      <span>{{ mapStatus }}</span>
      <span v-if="tool !== 'pan'" class="map-tool">{{ toolNames[tool] }}</span>
    </div>

    <div class="map-controls" role="group" aria-label="地图操作" @pointerdown.stop @wheel.stop>
      <button type="button" :disabled="camera.zoom >= maxZoom" title="放大" aria-label="放大" @click="zoomBy(1)"><Plus :size="18" aria-hidden="true" /></button>
      <button type="button" :disabled="camera.zoom <= minZoom" title="缩小" aria-label="缩小" @click="zoomBy(-1)"><Minus :size="18" aria-hidden="true" /></button>
      <button type="button" title="适应所有要素" aria-label="适应所有要素" @click="fitFeatures"><Expand :size="18" aria-hidden="true" /></button>
      <button type="button" title="复位地图" aria-label="复位地图" @click="resetView"><LocateFixed :size="18" aria-hidden="true" /></button>
      <button
        type="button"
        :title="basemap === 'street' ? '切换到离线卫星底图' : '加载在线街道底图'"
        aria-label="在线街道底图"
        :aria-pressed="basemap === 'street'"
        @click="changeBasemap"
      ><Globe2 :size="18" aria-hidden="true" /></button>
    </div>

    <div class="map-coordinates" @pointerdown.stop>
      <span>{{ formatCoordinate(coords.lat, 'N', 'S') }}　{{ formatCoordinate(coords.lon, 'E', 'W') }}</span>
      <span class="map-scale" :style="{ width: `${scale.width}px` }">{{ scale.label }}</span>
    </div>
    <div v-if="satellite === 'ready' || basemap === 'street'" class="map-attribution" @pointerdown.stop>
      <template v-if="basemap === 'street'">
        <a v-if="isOsm" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">© OpenStreetMap contributors</a>
        <span v-else>{{ xyzAttribution || '街道瓦片' }}</span>
      </template>
      <span v-if="satellite === 'ready'">NASA Earth Observatory</span>
    </div>
  </div>
</template>

<style scoped>
.ground-map {
  position: relative;
  isolation: isolate;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 255px;
  overflow: hidden;
  background-color: #101d27;
  background-image: linear-gradient(#60778333 1px, transparent 1px), linear-gradient(90deg, #60778333 1px, transparent 1px);
  background-position: center;
  background-size: 48px 48px;
  color: #ecf6f6;
  cursor: grab;
  touch-action: none;
  user-select: none;
}

.ground-map.placing { cursor: crosshair; }
.ground-map.dragging { cursor: grabbing; }
.ground-map:focus-visible { outline: 2px solid #98e8df; outline-offset: -2px; }
.map-layer { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.map-tile { position: absolute; width: 256px; height: 256px; max-width: none; }
.map-lines polyline, .map-lines polygon { fill: none; stroke-width: 3; stroke-linejoin: round; stroke-linecap: round; }
.map-lines [data-kind='route'] { stroke: #6de6ed; }
.map-lines [data-kind='track'] { stroke: #acd0ff; stroke-dasharray: 4 6; }
.map-lines [data-kind='rehearsal'] { stroke: #e5b25a; stroke-dasharray: 4 6; }
.map-lines [data-kind='fence'] { stroke: #f2cb6f; stroke-dasharray: 8 5; }
.map-lines [data-kind='fence'] polygon { fill: #eeae432b; }

.map-marker,
.map-controls button {
  display: grid;
  place-items: center;
  padding: 0;
  cursor: pointer;
}

.map-marker {
  position: absolute;
  width: 25px;
  height: 25px;
  transform: translate(-50%, -50%);
  border: 1px solid currentColor;
  border-radius: 50%;
  color: #93eff2;
  background: #0c242ce8;
  box-shadow: 0 2px 7px #020a15a1;
}

.map-marker:focus-visible, .map-marker:hover { z-index: 2; outline: 2px solid #fff; }
.map-marker.is-selected { z-index: 1; outline: 2px solid #fff; outline-offset: 3px; }
.map-marker[data-kind='fence'] { color: #ffda84; }
.map-marker[data-kind='rally'] { color: #b9eea0; }
.map-marker[data-kind='roi'] { color: #ffb9d9; }
.map-marker[data-kind='vehicle'] { width: 31px; height: 31px; color: #e6f0ff; border-color: #9ebbe7; }
.map-marker[data-kind='rehearsal'] { width: 31px; height: 31px; color: #ffe2a4; border: 2px dashed #e5b25a; }
.marker-dot { width: 7px; height: 7px; border-radius: 100%; background: currentColor; }
.marker-label { position: absolute; top: 100%; left: 50%; margin-top: 5px; padding: 2px 6px; transform: translateX(-50%); border-radius: 4px; color: #eff6fa; background: #07131cdd; font-size: 11px; white-space: nowrap; pointer-events: none; }
.map-target { position: absolute; top: 50%; left: 50%; display: grid; place-items: center; transform: translate(-50%, -50%); color: #edf7ff; filter: drop-shadow(0 1px 2px #030912); pointer-events: none; }

.map-mode, .map-coordinates, .map-attribution {
  position: absolute;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 5px 8px;
  border-radius: 5px;
  color: #e8f5f3;
  background: #0b1825ed;
  font-size: 11px;
  line-height: 1.35;
  cursor: default;
}

.map-mode { top: 12px; left: 12px; flex-wrap: wrap; }
.map-tool { color: #9ce8d8; }
.map-controls { position: absolute; top: 12px; right: 12px; display: grid; gap: 4px; }
.map-controls button { width: 35px; height: 35px; border: 1px solid #66838e80; border-radius: 6px; color: #eef7f8; background: #0b1825ed; }
.map-controls button:hover:not(:disabled), .map-controls button[aria-pressed='true'] { color: #a0e9dc; border-color: #a0e9dc; }
.map-controls button:focus-visible { outline: 2px solid #a0e9dc; outline-offset: 2px; }
.map-controls button:disabled { opacity: 0.5; cursor: default; }
.map-coordinates { bottom: 12px; left: 12px; font-variant-numeric: tabular-nums; }
.map-attribution { right: 12px; bottom: 12px; flex-wrap: wrap; justify-content: end; text-align: right; }
.map-attribution a { color: inherit; }
.map-scale { display: grid; place-items: center; min-width: 28px; border: 1px solid #d7eaed; border-top: 0; white-space: nowrap; }

@container (max-width: 660px) {
  .map-coordinates { bottom: 36px; }
  .map-attribution { bottom: 8px; }
}
</style>
