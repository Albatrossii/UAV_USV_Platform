<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import { ArrowDown, ArrowUp, Crosshair, Flag, FolderOpen, LocateFixed, MapPin, MousePointer2, PlaneTakeoff, Radar, Route, ScanLine, Shield, Trash2, Waypoints } from '@lucide/vue'
import ConsoleLayout from '@/components/layout/ConsoleLayout.vue'
import GroundStationFlight from '@/components/groundstation/GroundStationFlight.vue'
import GroundStationMap from '@/components/groundstation/GroundStationMap.vue'
import GroundStationMultiRehearsal from '@/components/groundstation/GroundStationMultiRehearsal.vue'
import GroundStationWaypointRehearsal from '@/components/groundstation/GroundStationWaypointRehearsal.vue'
import { groundStationVehicleKey, useGroundStationVehicle } from '@/composables/useGroundStationVehicle'
import { multiSlots, multiWaypointSlots, useMultiWaypointRehearsalStore, type MultiWaypointSlot } from '@/stores/multiWaypointRehearsal'
import { normalizePlatformDeviceCode, usePlatformWaypointStore } from '@/stores/platformWaypoint'
import { useWaypointRehearsalStore } from '@/stores/waypointRehearsal'
import type { MapCoordinate, MapFeature } from '@/types/groundStationMap'
import {
  createGroundPlan,
  createPlanPoint,
  groundPlanDistanceM,
  parseGroundPlan,
  resizeGroundPlanLeg,
  serializeGroundPlan,
  serializeQgcGroundPlan,
  summarizeGroundPlan,
  type GroundPlan,
  type PlanItem,
  type PlanPoint,
} from '@/utils/groundStationPlan'

type PlannerTool = 'pan' | PlanItem['kind'] | 'fence' | 'rally' | 'survey'
type Panel = 'items' | 'fence' | 'rally'
type NumericField = 'lat' | 'lon' | 'altitudeM'
type StationMode = 'plan' | 'flight' | 'multi'

const PLAN_FILE_LIMIT = 2 * 1024 * 1024
const MAX_POINTS = 500
const MAX_MAP_LATITUDE = 85.05112878
const waypointStore = usePlatformWaypointStore()
const { draft: singleDraft, accountName, draftReadFailed, draftSaveFailed } = storeToRefs(waypointStore)
const vehicle = useGroundStationVehicle()
provide(groundStationVehicleKey, vehicle)
const { devices, selectedDeviceCode, position: flightPosition } = vehicle
const mode = ref<StationMode>('plan')
const multi = useMultiWaypointRehearsalStore()
const multiSlot = ref<MultiWaypointSlot>('one')
const planning = computed(() => mode.value !== 'flight')
const plan = computed<GroundPlan>({
  get: () => mode.value === 'multi' ? multi.drafts[multiSlot.value] : singleDraft.value,
  set: (next) => {
    if (mode.value === 'multi') multi.drafts[multiSlot.value] = next
    else singleDraft.value = next
  },
})
const tool = ref<PlannerTool>('pan')
const surveyCorner = ref<MapCoordinate | null>(null)
const surveySpacingM = ref(50)
const panel = ref<Panel>('items')
const selection = ref<string | null>(null)
const mapCenter = ref<MapCoordinate | null>(null)
const mapView = ref<InstanceType<typeof GroundStationMap> | null>(null)
const flightMissionPreview = ref<MapFeature[]>([])
const rehearsal = useWaypointRehearsalStore()
const confirmedRoute = computed<MapFeature[]>(() => {
  const session = rehearsal.session
  if (!session || !rehearsal.draftOutdated) return []
  const { route } = session
  const target = session.phase === 'UPLOADED' ? null : session.targetWaypointId
  const legs = target === null ? route.legs : route.legs.slice(0, route.legs.findIndex(leg => leg.to.id === target) + 1)
  return [{
    id: 'waypoint-rehearsal-route',
    kind: 'rehearsal',
    coordinates: [route.takeoff, ...legs.map(leg => leg.to)],
  }]
})
const undoPlan = ref<GroundPlan | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const fileMenu = ref<HTMLDetailsElement | null>(null)
const planFeedback = ref('')
const planError = ref(false)
const saveIssue = computed(() => draftReadFailed.value || draftSaveFailed.value)
const qgcDialog = ref<HTMLDialogElement | null>(null)
const qgcFirmware = ref<number | ''>('')
const qgcVehicle = ref<number | ''>('')
const qgcHomeLatitude = ref<number | ''>('')
const qgcHomeLongitude = ref<number | ''>('')
const qgcHomeAltitude = ref<number | ''>('')
const qgcError = ref('')
const narrowViewport = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(max-width: 760px)') : null
const useWorkspaceNavigation = ref(!narrowViewport?.matches)
let fileReadVersion = 0

const tabs: { id: Panel; label: string }[] = [
  { id: 'items', label: '航点' },
  { id: 'fence', label: '围栏' },
  { id: 'rally', label: '集结' },
]
const tools = [
  { id: 'pan', label: '浏览', icon: MousePointer2 },
  { id: 'takeoff', label: '起飞点', icon: PlaneTakeoff },
  { id: 'waypoint', label: '航点', icon: MapPin },
  { id: 'roi', label: '兴趣点', icon: Crosshair },
  { id: 'survey', label: '区域往返', icon: ScanLine },
  { id: 'fence', label: '围栏', icon: Shield },
  { id: 'rally', label: '集结点', icon: Flag },
] as const
const typeNames: Record<PlanItem['kind'], string> = { takeoff: '起飞点', waypoint: '航点', roi: '兴趣点' }
const planSummary = computed(() => summarizeGroundPlan(plan.value))
const routePoints = computed(() => plan.value.items.filter((item) => item.kind !== 'roi'))
const points = computed<PlanPoint[]>(() => plan.value[panel.value])
const selected = computed(() => points.value.find((point) => point.id === selection.value))
const selectedIndex = computed(() => points.value.findIndex((point) => point.id === selection.value))
const selectedRoutePoint = computed(() => {
  if (panel.value !== 'items') return undefined
  const item = plan.value.items[selectedIndex.value]
  return item?.kind === 'takeoff' || item?.kind === 'waypoint' ? item : undefined
})
const activeLeg = computed(() => {
  const item = selectedRoutePoint.value
  if (!item) return null

  const index = routePoints.value.findIndex(point => point.id === item.id)
  const from = item.kind === 'takeoff' ? item : routePoints.value[index - 1]
  const to = item.kind === 'takeoff' ? routePoints.value[index + 1] : item
  if (!from || !to || to.kind !== 'waypoint') return null

  const distanceM = groundPlanDistanceM(from, to)
  return { from, to, distanceM, editable: resizeGroundPlanLeg(from, to, distanceM) !== null }
})
const profileScale = computed(() => Math.max(1, ...routePoints.value.map((point) => Math.abs(point.altitudeM))))
const hasSelectedDevice = computed(() =>
  devices.value.some(device => normalizePlatformDeviceCode(device.code) === selectedDeviceCode.value),
)

function displayPointId(id: string) {
  return mode.value === 'multi' ? `${multiSlot.value}:${id}` : id
}

const selectedFeatureId = computed(() => selection.value ? displayPointId(selection.value) : null)
const multiFeatures = computed<MapFeature[]>(() => multiSlots.flatMap((lane) => {
  const features: MapFeature[] = []
  if (lane !== multiSlot.value) {
    const draft = multi.drafts[lane]
    const points = draft.items.filter(point => point.kind !== 'roi')
    const launch = points[0]
    if (draft.returnToLaunch && launch && points.length > 1) points.push(launch)
    if (points.length) features.push({
      id: `multi-draft-${lane}`, kind: 'route', lane, coordinates: points,
      label: points.length === 1 ? multiWaypointSlots[lane].label : undefined,
    })
  }
  const route = multi.session?.routes[lane]
  if (route && multi.draftOutdated) features.push({
    id: `multi-confirmed-${lane}`, kind: 'rehearsal', lane,
    coordinates: [route.takeoff, ...route.legs.map(leg => leg.to)],
  })
  const progress = multi.progress[lane]
  if (progress) features.push({
    id: `multi-aircraft-${lane}`, kind: 'rehearsal', lane,
    coordinates: [progress.point], label: multiWaypointSlots[lane].label,
  })
  return features
}))

const mapFeatures = computed<MapFeature[]>(() => {
  const fix = flightPosition.value
  const marker: MapFeature[] = fix ? [
    { id: fix.id, kind: 'vehicle', coordinates: fix.coordinates, label: fix.label, headingDeg: fix.headingDeg },
  ] : []
  if (mode.value === 'flight') {
    if (!fix) return flightMissionPreview.value
    return [
      ...flightMissionPreview.value,
      { id: `${fix.id}-track`, kind: 'track', coordinates: fix.track },
      ...marker,
    ]
  }

  const stationPlan = plan.value
  const lane = mode.value === 'multi' ? multiSlot.value : undefined
  const route = [...routePoints.value]
  const start = route[0]
  if (stationPlan.returnToLaunch && start && route.length > 1) route.push(start)
  const editableFeatures: MapFeature[] = [
    ...(route.length > 1 ? [{ id: 'planned-route', kind: 'route' as const, coordinates: route, lane }] : []),
    ...(stationPlan.fence.length > 1 ? [{ id: 'planned-fence', kind: 'fence' as const, coordinates: stationPlan.fence }] : []),
    ...(surveyCorner.value ? [{ id: 'survey-corner', kind: 'roi' as const, coordinates: [surveyCorner.value], label: '区域角点' }] : []),
    ...stationPlan.items.map((item, index): MapFeature => ({
      id: displayPointId(item.id), kind: item.kind === 'roi' ? 'roi' : 'route', coordinates: [item], lane,
      label: item.kind === 'takeoff' ? '起' : item.kind === 'roi' ? '兴趣点' : String(index + 1),
    })),
    ...stationPlan.fence.map((point, index): MapFeature => ({ id: displayPointId(point.id), kind: 'fence', coordinates: [point], label: `F${index + 1}` })),
    ...stationPlan.rally.map((point, index): MapFeature => ({ id: displayPointId(point.id), kind: 'rally', coordinates: [point], label: `R${index + 1}` })),
  ]
  if (mode.value === 'multi') return [...editableFeatures, ...multiFeatures.value]
  return [
    ...editableFeatures,
    ...marker,
    ...confirmedRoute.value,
    ...(rehearsal.progress ? [{
      id: 'waypoint-rehearsal-aircraft',
      kind: 'rehearsal' as const,
      coordinates: [rehearsal.progress.point],
      label: '演练无人机',
    }] : []),
  ]
})

function setFeedback(text: string, error = false) {
  planFeedback.value = text
  planError.value = error
}

watch(accountName, () => {
  ++fileReadVersion
  undoPlan.value = null
  selection.value = null
  multiSlot.value = 'one'
  mapCenter.value = mode.value === 'plan' ? rehearsal.progress?.point ?? null : null
  if (draftReadFailed.value) {
    setFeedback('本机草稿未能读取。仍可新建任务或导入文件。', true)
  } else {
    setFeedback('')
  }
}, { immediate: true, flush: 'sync' })

function showMode(next: StationMode) {
  if (mode.value === next) return
  if (next !== 'plan') mapView.value?.showPlanningMap?.()
  ++fileReadVersion
  undoPlan.value = null
  mode.value = next
  showPanel('items')
  setFeedback('')
  mapCenter.value = next === 'plan' ? rehearsal.progress?.point ?? null : null
  flightMissionPreview.value = []
}

function selectMultiSlot(slot: MultiWaypointSlot) {
  if (multiSlot.value === slot) return
  multiSlot.value = slot
  undoPlan.value = null
  showPanel('items')
  setFeedback('')
}

async function fitMultiMap() {
  await nextTick()
  mapView.value?.fitFeatures?.()
}

function showPanel(next: Panel) {
  panel.value = next
  selection.value = null
  tool.value = 'pan'
  surveyCorner.value = null
}

function chooseTool(next: PlannerTool) {
  if (next !== 'pan') mapView.value?.showPlanningMap?.()
  tool.value = next
  surveyCorner.value = null
  if (next !== 'pan') panel.value = next === 'fence' || next === 'rally' ? next : 'items'
  selection.value = null
  if (next === 'takeoff') {
    const launch = plan.value.items.find(item => item.kind === 'takeoff')
    if (launch) selectPoint(launch)
  }
  setFeedback('')
}

function placePoint(coordinates: MapCoordinate) {
  const kind = tool.value
  if (!planning.value || kind === 'pan') return
  if (kind === 'survey') {
    placeSurveyCorner(coordinates)
    return
  }
  const group = kind === 'fence' || kind === 'rally' ? kind : 'items'
  const target = plan.value[group]
  const existingLaunch = kind === 'takeoff' ? plan.value.items.find((item) => item.kind === 'takeoff') : undefined
  if (target.length >= MAX_POINTS && !existingLaunch) {
    setFeedback('此图层已达到本地编辑上限。请删除部分点位。', true)
    return
  }
  const point = createPlanPoint(coordinates, group === 'fence' ? 0 : plan.value.altitudeM)
  if (group !== 'items') {
    plan.value[group].push(point)
  } else if (existingLaunch) {
    Object.assign(existingLaunch, coordinates)
  } else if (kind === 'takeoff') {
    plan.value.items.unshift({ ...point, kind })
  } else if (kind === 'waypoint' || kind === 'roi') {
    plan.value.items.push({ ...point, kind })
  }
  selection.value = existingLaunch?.id ?? point.id
  setFeedback('')
}

function placeSurveyCorner(coordinates: MapCoordinate) {
  const start = surveyCorner.value
  if (!start) {
    surveyCorner.value = coordinates
    return
  }

  const height = groundPlanDistanceM(start, { lat: coordinates.lat, lon: start.lon })
  const width = groundPlanDistanceM(start, { lat: start.lat, lon: coordinates.lon })
  if (height < 1 || width < 1 || Math.abs(start.lon - coordinates.lon) > 180) {
    setFeedback('请选择有效矩形对角点，区域不能跨日期变更线。', true)
    return
  }

  const rowCount = Math.max(2, Math.ceil(height / surveySpacingM.value) + 1)
  if (plan.value.items.length + rowCount * 2 > MAX_POINTS) {
    setFeedback('生成的航点过多，请缩小区域或增大间距。', true)
    return
  }

  const nextItems: PlanItem[] = []
  for (let row = 0; row < rowCount; row += 1) {
    const lat = start.lat + (coordinates.lat - start.lat) * row / (rowCount - 1)
    const westToEast = row % 2 === 0
    const longitudes = westToEast ? [start.lon, coordinates.lon] : [coordinates.lon, start.lon]
    for (const lon of longitudes) {
      nextItems.push({ ...createPlanPoint({ lat, lon }, plan.value.altitudeM), kind: 'waypoint' })
    }
  }
  plan.value.items.push(...nextItems)
  tool.value = 'pan'
  surveyCorner.value = null
  selection.value = nextItems[0]?.id ?? null
  setFeedback(`已追加 ${nextItems.length} 个区域航点。`)
}

function updateSurveySpacing(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.validity.valid && Number.isFinite(input.valueAsNumber)) surveySpacingM.value = input.valueAsNumber
  else input.value = String(surveySpacingM.value)
}

function selectMapFeature(id: string) {
  if (!planning.value) return
  const group = tabs.find(({ id: tab }) => plan.value[tab].some((point) => displayPointId(point.id) === id))
  if (!group) return
  panel.value = group.id
  selection.value = plan.value[group.id].find(point => displayPointId(point.id) === id)?.id ?? null
}

function selectPoint(point: PlanPoint) {
  selection.value = point.id
  mapCenter.value = { lat: point.lat, lon: point.lon }
}

function updatePoint(field: NumericField, event: Event) {
  const input = event.target as HTMLInputElement
  const point = selected.value
  if (!point) return
  if (!input.validity.valid || !Number.isFinite(input.valueAsNumber)) {
    input.value = String(point[field])
    setFeedback('输入超出允许范围，已恢复原值。', true)
    return
  }
  point[field] = input.valueAsNumber
  if (field !== 'altitudeM') mapCenter.value = { lat: point.lat, lon: point.lon }
  setFeedback('')
}

function updateLegDistance(event: Event) {
  const input = event.target as HTMLInputElement
  const leg = activeLeg.value
  if (!leg?.editable) return
  const requestedM = input.valueAsNumber
  if (!input.validity.valid || !Number.isFinite(requestedM) || requestedM <= 0) {
    input.value = leg.distanceM.toFixed(2)
    setFeedback('请输入大于 0 的航段距离。', true)
    return
  }
  const coordinate = resizeGroundPlanLeg(leg.from, leg.to, requestedM)
  if (!coordinate || Math.abs(coordinate.lat) > MAX_MAP_LATITUDE) {
    input.value = leg.distanceM.toFixed(2)
    setFeedback('距离超出当前方位的地图范围，请调整距离。', true)
    return
  }
  const index = plan.value.items.findIndex(point => point.id === leg.to.id)
  if (index < 0) return
  plan.value.items[index] = { ...leg.to, ...coordinate }
  mapCenter.value = coordinate
  setFeedback('')
}

function updatePlanNumber(field: 'altitudeM' | 'speedMps', event: Event) {
  const input = event.target as HTMLInputElement
  if (!input.validity.valid || !Number.isFinite(input.valueAsNumber)) {
    input.value = String(plan.value[field])
    setFeedback('输入超出允许范围，已恢复原值。', true)
    return
  }
  plan.value[field] = input.valueAsNumber
  setFeedback('')
}

function removePoint() {
  if (selectedIndex.value < 0) return
  points.value.splice(selectedIndex.value, 1)
  selection.value = null
}

function moveItem(offset: -1 | 1) {
  const current = selectedIndex.value
  const next = current + offset
  const items = plan.value.items
  const item = items[current]
  const neighbor = items[next]
  if (!item || !neighbor || item.kind === 'takeoff' || neighbor.kind === 'takeoff') return
  items.splice(current, 1)
  items.splice(next, 0, item)
}

const pointName = (point: PlanPoint, index: number) => {
  if (panel.value === 'fence') return `围栏顶点 ${index + 1}`
  if (panel.value === 'rally') return `集结点 ${index + 1}`
  return `${typeNames[(point as PlanItem).kind]} ${index + 1}`
}

function closeFileMenu() {
  if (fileMenu.value) fileMenu.value.open = false
}

function replacePlan(next: GroundPlan, feedback: string) {
  const before = plan.value
  undoPlan.value = before.items.length || before.fence.length || before.rally.length ? before : null
  plan.value = next
  showPanel('items')
  const firstPoint = next.items[0] ?? next.fence[0] ?? next.rally[0]
  mapCenter.value = firstPoint ? { lat: firstPoint.lat, lon: firstPoint.lon } : null
  setFeedback(feedback)
}

function newPlan() {
  ++fileReadVersion
  closeFileMenu()
  replacePlan(createGroundPlan(), '已新建任务。')
}

function restorePlan() {
  const previous = undoPlan.value
  if (!previous) return
  replacePlan(previous, '已恢复上一份任务。')
  undoPlan.value = null
}

async function importPlan(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  const version = ++fileReadVersion
  closeFileMenu()
  if (file.size > PLAN_FILE_LIMIT) {
    setFeedback('任务文件超过 2 MB，请检查文件。', true)
    return
  }
  try {
    const imported = parseGroundPlan(await file.text())
    if (version === fileReadVersion) replacePlan(imported, `已导入 ${file.name}`)
  } catch (error) {
    if (version === fileReadVersion) setFeedback(error instanceof Error ? error.message : '无法读取任务文件。', true)
  }
}

function exportPlan() {
  closeFileMenu()
  try {
    downloadPlan(serializeGroundPlan(plan.value), '.ground-plan.json')
    setFeedback('已导出平台任务文件。')
  } catch (error) {
    setFeedback(error instanceof Error ? error.message : '任务导出失败。', true)
  }
}

function downloadPlan(contents: string, extension: '.plan' | '.ground-plan.json') {
  const url = URL.createObjectURL(new Blob([contents], { type: 'application/json' }))
  const link = document.createElement('a')
  const safeName = plan.value.name.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') || '任务'
  link.href = url
  link.download = `${safeName}${extension}`
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function openQgcExport() {
  closeFileMenu()
  qgcError.value = ''
  if (plan.value.qgcSource) {
    try {
      downloadPlan(serializeQgcGroundPlan(plan.value), '.plan')
      setFeedback('已沿用原文件的载具与起飞位置，导出 QGC .plan。')
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : 'QGC 任务导出失败。', true)
    }
    return
  }
  const point = routePoints.value[0]
  qgcHomeLatitude.value = point?.lat ?? ''
  qgcHomeLongitude.value = point?.lon ?? ''
  qgcHomeAltitude.value = ''
  qgcDialog.value?.showModal()
}

function exportWithProfile() {
  if (qgcFirmware.value === '' || qgcVehicle.value === '' || qgcHomeLatitude.value === ''
    || qgcHomeLongitude.value === '' || qgcHomeAltitude.value === '') {
    qgcError.value = '请填写固件、载具和起飞位置。'
    return
  }
  try {
    const contents = serializeQgcGroundPlan(plan.value, {
      firmwareType: qgcFirmware.value, vehicleType: qgcVehicle.value,
      plannedHomePosition: [qgcHomeLatitude.value, qgcHomeLongitude.value, qgcHomeAltitude.value],
    })
    downloadPlan(contents, '.plan')
    qgcDialog.value?.close()
    setFeedback('已导出 QGC .plan。')
  } catch (error) {
    qgcError.value = error instanceof Error ? error.message : 'QGC 任务导出失败。'
  }
}

function centerMap(point: MapCoordinate) {
  mapCenter.value = { lat: point.lat, lon: point.lon }
}

function centerOnVehicle() {
  const coordinate = flightPosition.value?.coordinates[0]
  if (coordinate) centerMap(coordinate)
}

function distanceLabel(meters: number) {
  return meters >= 1000 ? `${(meters / 1000).toFixed(2)} km` : `${Math.round(meters)} m`
}

function updateNavigation(event: MediaQueryListEvent) {
  useWorkspaceNavigation.value = !event.matches
}

onMounted(() => narrowViewport?.addEventListener('change', updateNavigation))
onBeforeUnmount(() => {
  ++fileReadVersion
  narrowViewport?.removeEventListener('change', updateNavigation)
})
</script>

<template>
  <ConsoleLayout class="ground-station-shell" title="地面站" eyebrow="GROUND CONTROL" immersive :workspace-navigation="useWorkspaceNavigation" :show-refresh="false" :default-sidebar-collapsed="true">
    <section class="station" aria-labelledby="station-title">
      <header class="station-header">
        <div class="station-identity">
          <span class="station-icon"><Route :size="23" aria-hidden="true" /></span>
          <h1 id="station-title">海空地面站</h1>
        </div>
        <nav class="mode-switch" aria-label="地面站视图">
          <button type="button" :aria-pressed="mode === 'plan'" @click="showMode('plan')"><Route :size="15" />航点规划</button>
          <button type="button" :aria-pressed="mode === 'flight'" @click="showMode('flight')"><Radar :size="15" />飞行监控</button>
          <button type="button" :aria-pressed="mode === 'multi'" @click="showMode('multi')"><Waypoints :size="15" />多机任务</button>
        </nav>
        <div class="header-file" v-if="mode === 'plan'">
          <span class="save-status" :class="{ 'save-error': saveIssue }">{{ saveIssue ? '草稿未保存，请导出' : '本机草稿' }}</span>
          <details ref="fileMenu" class="file-menu">
            <summary><FolderOpen :size="17" aria-hidden="true" />文件</summary>
            <div class="file-actions">
              <button type="button" @click="newPlan">新建任务</button>
              <button type="button" @click="fileInput?.click()">导入任务文件</button>
              <button type="button" @click="exportPlan">导出平台任务</button>
              <button type="button" @click="openQgcExport">导出 QGC .plan</button>
            </div>
          </details>
          <input ref="fileInput" class="file-input" type="file" accept=".json,.plan,application/json" aria-label="导入任务文件" @change="importPlan" />
        </div>
      </header>

      <div class="station-body" :class="{ 'flight-mode': mode === 'flight' }">
        <aside v-if="planning" class="station-tools" aria-label="规划工具">
          <button v-for="entry in tools" :key="entry.id" type="button" :aria-pressed="tool === entry.id" @click="chooseTool(entry.id)">
            <component :is="entry.icon" :size="21" aria-hidden="true" />
            <span>{{ entry.label }}</span>
          </button>
        </aside>

        <div class="map-column" :class="{ 'with-profile': planning }">
          <GroundStationMap
            ref="mapView"
            default-satellite
            :features="mapFeatures" :tool="planning ? (tool === 'survey' ? 'waypoint' : tool) : 'pan'" :center="mapCenter" :selected-id="selectedFeatureId"
            @place="placePoint" @select="selectMapFeature"
          />
          <section v-if="planning" class="profile" aria-label="规划高度剖面">
            <div class="profile-heading">
              <h2>高度剖面</h2>
              <span>{{ planSummary.waypointCount }} 个航线点</span>
              <span>{{ distanceLabel(planSummary.distanceM) }}</span>
              <span>约 {{ Math.ceil(planSummary.estimatedSeconds / 60) }} 分钟</span>
            </div>
            <div v-if="routePoints.length" class="profile-values" aria-label="各航线点的规划高度">
              <div v-for="(point, index) in routePoints" :key="point.id" class="profile-value" :title="`第 ${index + 1} 点 · ${point.altitudeM} 米`">
                <span>{{ point.altitudeM }} m</span>
                <span class="profile-bar" :style="{ height: `${Math.max(3, Math.abs(point.altitudeM) / profileScale * 28)}px` }" />
              </div>
            </div>
            <div v-else class="profile-empty">添加航线点后显示高度</div>
          </section>
        </div>

        <aside v-if="planning" class="station-inspector" aria-label="任务编辑">
          <nav class="inspector-tabs" aria-label="规划图层">
            <button v-for="tab in tabs" :key="tab.id" type="button" :aria-pressed="panel === tab.id" @click="showPanel(tab.id)">{{ tab.label }}</button>
          </nav>
          <div class="inspector-content">
            <GroundStationMultiRehearsal v-if="mode === 'multi'" :selected-slot="multiSlot"
              @select-slot="selectMultiSlot" @started="fitMultiMap" />
            <div v-if="panel === 'items'" class="plan-settings">
              <div v-if="mode === 'multi'" class="multi-plan-heading">
                <h2>{{ multiWaypointSlots[multiSlot].label }}航点</h2>
                <button type="button" @click="newPlan">新建此任务</button>
              </div>
              <h2 v-else>航点规划</h2>
              <div v-if="mode === 'plan'" class="planner-vehicle">
                <label class="settings-line">
                  <span>当前设备</span>
                  <select v-model="selectedDeviceCode" aria-label="航点规划当前设备">
                    <option value="">{{ devices.length ? '选择设备' : '无平台设备' }}</option>
                    <option v-if="selectedDeviceCode && !hasSelectedDevice" :value="selectedDeviceCode" disabled>{{ selectedDeviceCode.toUpperCase() }} · 等待设备</option>
                    <option v-for="device in devices" :key="device.code" :value="normalizePlatformDeviceCode(device.code)">{{ device.code.toUpperCase() }}{{ device.name && normalizePlatformDeviceCode(device.name) !== normalizePlatformDeviceCode(device.code) ? ` · ${device.name}` : '' }}</option>
                  </select>
                </label>
                <button type="button" :disabled="!flightPosition" @click="centerOnVehicle"><LocateFixed :size="15" />定位设备</button>
              </div>
              <label class="settings-line"><span>任务名称</span><input v-model="plan.name" maxlength="128" placeholder="未命名任务" @blur="plan.name = plan.name.trim() || '新建规划'" /></label>
              <div class="settings-pair">
                <label><span>默认高度 (m)</span><input type="number" min="0" max="3000" step="any" required :value="plan.altitudeM" @change="updatePlanNumber('altitudeM', $event)" /></label>
                <label><span>巡航速度 (m/s)</span><input type="number" min="0.1" max="150" step="any" required :value="plan.speedMps" @change="updatePlanNumber('speedMps', $event)" /></label>
              </div>
              <label class="return-option"><input v-model="plan.returnToLaunch" type="checkbox" />规划返回航线起点</label>
              <p v-if="tool === 'takeoff'" class="survey-hint">在地图上设置或移动起飞点，在点位属性中填写起飞高度和首段距离。</p>
              <template v-if="tool === 'survey'">
                <label class="settings-line"><span>往返间距 (m)</span><input type="number" min="5" max="10000" step="any" required :value="surveySpacingM" @change="updateSurveySpacing" /></label>
                <p class="survey-hint">{{ surveyCorner ? '选择矩形区域的另一角。' : '在地图上选择矩形区域的一角。' }}</p>
              </template>
            </div>

            <div class="point-heading">
              <h2>{{ panel === 'items' ? '航线点位' : panel === 'fence' ? '多边形围栏' : '集结点' }}</h2>
              <span>{{ points.length }}</span>
            </div>
            <p v-if="!points.length" class="empty-points">
              {{ panel === 'items' ? '选择左侧「航点」，在地图上添加位置。' : panel === 'fence' ? '选左侧「围栏」，添加至少三个顶点。' : '选左侧「集结点」，在地图上添加位置。' }}
            </p>
            <p v-else-if="panel === 'fence' && points.length < 3" class="empty-points">围栏还需 {{ 3 - points.length }} 个顶点才能闭合。</p>
            <ul v-if="points.length" class="point-list" aria-label="规划点位列表">
              <li v-for="(point, index) in points" :key="point.id">
                <button type="button" :aria-pressed="selection === point.id" @click="selectPoint(point)">
                  <span>{{ pointName(point, index) }}</span>
                  <small>{{ point.lat.toFixed(5) }}°, {{ point.lon.toFixed(5) }}°</small>
                </button>
              </li>
            </ul>

            <section v-if="selected" class="point-editor" aria-label="选中点位属性">
              <div class="point-heading"><h2>{{ pointName(selected, selectedIndex) }}</h2><LocateFixed :size="16" aria-hidden="true" /></div>
              <div class="settings-pair coordinates">
                <label><span>纬度</span><input type="number" :min="-MAX_MAP_LATITUDE" :max="MAX_MAP_LATITUDE" step="any" required :value="selected.lat" @change="updatePoint('lat', $event)" /></label>
                <label><span>经度</span><input type="number" min="-180" max="180" step="any" required :value="selected.lon" @change="updatePoint('lon', $event)" /></label>
              </div>
              <label v-if="panel !== 'fence'" class="settings-line"><span>{{ selectedRoutePoint?.kind === 'takeoff' ? '起飞高度 (m)' : selectedRoutePoint?.kind === 'waypoint' ? '航点高度 (m)' : '规划高度 (m)' }}</span><input type="number" min="-1000" max="30000" step="any" required :value="selected.altitudeM" @change="updatePoint('altitudeM', $event)" /></label>
              <template v-if="selectedRoutePoint">
                <label v-if="activeLeg?.editable" class="settings-line">
                  <span>{{ selectedRoutePoint.kind === 'takeoff' ? '起飞首段距离 (m)' : '航段距离 (m)' }}</span>
                  <input type="number" min="0" step="any" required :value="activeLeg.distanceM.toFixed(2)" @change="updateLegDistance" />
                </label>
                <p v-if="activeLeg?.editable" class="leg-hint">
                  {{ selectedRoutePoint.kind === 'takeoff' ? '按现有方位移动首个航点。' : '距前一航线点的水平距离，修改后按现有方位移动本点。' }}
                </p>
                <p v-else-if="activeLeg" class="leg-hint">当前两点无法确定方位，请先调整点位。</p>
                <p v-else class="leg-hint">
                  {{ selectedRoutePoint.kind === 'takeoff' ? '添加首个航点后可设置起飞首段距离。' : '添加起飞点或前序航点后可设置航段距离。' }}
                </p>
              </template>
              <div class="point-actions">
                <template v-if="panel === 'items' && plan.items[selectedIndex]?.kind !== 'takeoff'">
                  <button type="button" :disabled="selectedIndex <= 0 || plan.items[selectedIndex - 1]?.kind === 'takeoff'" aria-label="上移航线点" @click="moveItem(-1)"><ArrowUp :size="15" />上移</button>
                  <button type="button" :disabled="selectedIndex + 1 >= points.length" aria-label="下移航线点" @click="moveItem(1)"><ArrowDown :size="15" />下移</button>
                </template>
                <button type="button" class="remove" @click="removePoint"><Trash2 :size="15" />删除点位</button>
              </div>
            </section>

            <div v-if="planFeedback || undoPlan" class="plan-feedback" :class="{ 'plan-error': planError }" role="status">
              <span>{{ planFeedback }}</span>
              <button v-if="undoPlan" type="button" @click="restorePlan">恢复上一份</button>
            </div>
            <GroundStationWaypointRehearsal v-if="mode === 'plan' && panel === 'items'" :plan="plan" :selected-id="selection"
              @center="centerMap" />
          </div>
        </aside>

        <GroundStationFlight v-else @center="centerMap" @mission-preview="flightMissionPreview = $event" />
      </div>
      <dialog ref="qgcDialog" class="qgc-dialog" aria-labelledby="qgc-export-title">
        <form @submit.prevent="exportWithProfile">
          <h2 id="qgc-export-title">导出 QGC 任务</h2>
          <div class="settings-pair">
            <label><span>飞控固件</span><select v-model="qgcFirmware" required>
              <option disabled value="">选择固件</option><option :value="3">ArduPilot</option><option :value="12">PX4</option>
            </select></label>
            <label><span>载具</span><select v-model="qgcVehicle" required>
              <option disabled value="">选择载具</option><option :value="2">四旋翼</option><option :value="1">固定翼</option><option :value="11">水面艇</option>
            </select></label>
          </div>
          <div class="settings-pair">
            <label><span>起飞位置纬度</span><input v-model.number="qgcHomeLatitude" required type="number" min="-90" max="90" step="any" /></label>
            <label><span>起飞位置经度</span><input v-model.number="qgcHomeLongitude" required type="number" min="-180" max="180" step="any" /></label>
          </div>
          <label class="settings-line"><span>起飞位置海拔 (m)</span><input v-model.number="qgcHomeAltitude" required type="number" step="any" /></label>
          <p v-if="qgcError" class="plan-error" role="alert">{{ qgcError }}</p>
          <div class="qgc-actions"><button type="button" @click="qgcDialog?.close()">取消</button><button type="submit">导出 .plan</button></div>
        </form>
      </dialog>
    </section>
  </ConsoleLayout>
</template>

<style scoped>
.station {
  --surface: #1b1f23;
  --panel: #252a2f;
  --line: #41474d;
  --paper: #edf0f2;
  --muted: #b0b8bf;
  --action: #f2cd78;
  color: var(--paper);
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 9px;
  display: grid;
  grid-template-rows: 54px minmax(0, 1fr);
  height: calc(100dvh - 40px);
  min-height: 590px;
  min-width: 0;
  overflow: hidden;
  color-scheme: dark;
}
.station button, .station input { font: inherit; }
.station button, .file-menu summary { cursor: pointer; color: inherit; }
.station button:focus-visible, .station input:focus-visible, .file-menu summary:focus-visible { outline: 2px solid var(--action); outline-offset: -2px; }
.station button:disabled { cursor: default; opacity: .36; }
.station-header { display: grid; grid-template-columns: 1fr auto 1fr; gap: 15px; align-items: center; padding: 0 14px; border-bottom: 1px solid var(--line); background: #262b30; }
.station-identity, .header-file, .mode-switch, .mode-switch button, .file-menu summary { display: flex; align-items: center; gap: 9px; white-space: nowrap; }
.multi-plan-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.multi-plan-heading button {
  padding: 5px 8px;
  border: 1px solid var(--line);
  border-radius: 4px;
  background: #20252b;
  color: #dee6ec;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.station-identity h1 { margin: 0; font-size: 17px; font-weight: 700; }
.station-icon { color: var(--action); display: grid; place-items: center; }
.mode-switch { gap: 3px; border: 1px solid var(--line); background: #181b1f; padding: 3px; border-radius: 5px; }
.mode-switch button { background: transparent; border: 0; padding: 6px 12px; border-radius: 3px; font-size: 13px; }
.mode-switch button[aria-pressed='true'] { background: var(--action); color: #222120; font-weight: 700; }
.header-file { justify-content: end; }
.save-status { color: var(--muted); font-size: 12px; }
.save-error { color: #ffb18d; }
.file-input { display: none; }
.file-menu { position: relative; z-index: 10; }
.file-menu summary { list-style: none; min-height: 32px; padding: 0 10px; border: 1px solid var(--line); border-radius: 4px; font-size: 13px; }
.file-menu summary::-webkit-details-marker { display: none; }
.file-actions { position: absolute; right: 0; top: calc(100% + 8px); min-width: 146px; padding: 4px; display: grid; background: #292e33; border: 1px solid #596067; border-radius: 5px; box-shadow: 0 9px 25px #0007; }
.file-actions button { white-space: nowrap; text-align: left; padding: 9px 10px; border: 0; background: transparent; font-size: 13px; }
.file-actions button:hover { background: #3b4147; }
.station-body { display: grid; grid-template-columns: 76px minmax(0, 1fr) clamp(266px, 24vw, 340px); min-height: 0; }
.station-body.flight-mode { grid-template-columns: minmax(0, 1fr) clamp(278px, 25vw, 352px); }
.station-tools { display: flex; flex-direction: column; gap: 3px; padding: 9px 6px; background: #202429; border-right: 1px solid var(--line); }
.station-tools button { display: grid; place-items: center; gap: 6px; padding: 10px 0; background: transparent; border: 1px solid transparent; border-radius: 5px; font-size: 11px; }
.station-tools button:hover { background: #2f353a; }
.station-tools button[aria-pressed='true'] { color: var(--action); border-color: #876f41; background: #3d3629; }
.map-column { display: grid; grid-template-rows: minmax(0, 1fr); min-width: 0; min-height: 0; overflow: hidden; }
.map-column.with-profile { grid-template-rows: minmax(0, 1fr) 92px; }
.profile { display: grid; grid-template-rows: 21px minmax(0, 1fr); gap: 6px; padding: 8px 12px; min-width: 0; background: #20252a; border-top: 1px solid var(--line); }
.profile-heading { display: flex; align-items: center; gap: 12px; color: var(--muted); white-space: nowrap; overflow-x: auto; font-size: 11px; }
.profile h2, .station-inspector h2 { margin: 0; color: var(--paper); font-size: 13px; font-weight: 700; }
.profile-values { display: flex; align-items: end; gap: 8px; min-height: 0; overflow-x: auto; padding-bottom: 2px; }
.profile-value { display: grid; justify-items: center; align-content: end; gap: 2px; min-width: 37px; color: var(--muted); font-size: 10px; white-space: nowrap; }
.profile-bar { width: 18px; border-radius: 2px 2px 0 0; background: var(--action); }
.profile-empty { align-self: center; color: var(--muted); font-size: 12px; }
.station-inspector { display: grid; grid-template-rows: 43px minmax(0, 1fr); min-height: 0; background: var(--panel); border-left: 1px solid var(--line); }
.inspector-tabs { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0; border-bottom: 1px solid var(--line); }
.inspector-tabs button { background: #20252a; border: 0; border-inline-end: 1px solid var(--line); font-size: 13px; }
.inspector-tabs button:last-child { border-inline-end: 0; }
.inspector-tabs button[aria-pressed='true'] { background: #34332e; color: var(--action); box-shadow: inset 0 -2px var(--action); font-weight: 700; }
.inspector-content { min-height: 0; overflow-y: auto; padding: 14px; }
.plan-settings { display: grid; gap: 12px; padding-bottom: 14px; margin-bottom: 13px; border-bottom: 1px solid var(--line); }
.settings-line, .settings-pair label { display: grid; gap: 5px; min-width: 0; color: var(--muted); font-size: 12px; }
.settings-line input, .settings-line select, .settings-pair input { width: 100%; min-width: 0; padding: 7px 6px; border-radius: 3px; border: 1px solid #545c63; background: #171a1d; color: var(--paper); }
.planner-vehicle { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; align-items: end; }
.planner-vehicle button { display: flex; align-items: center; gap: 5px; min-height: 33px; padding: 0 7px; border: 1px solid var(--line); border-radius: 3px; background: #333a41; white-space: nowrap; }
.settings-pair { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.return-option { display: flex; align-items: center; gap: 6px; color: var(--paper); font-size: 12px; }
.return-option input { accent-color: var(--action); margin: 0; }
.survey-hint { font-size: 12px; color: var(--action); margin: 0; }
.point-heading { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; color: var(--muted); }
.empty-points { color: var(--muted); font-size: 12px; line-height: 1.7; margin: 12px 0; }
.point-list { list-style: none; margin: 8px 0 0; padding: 0; display: grid; gap: 4px; }
.point-list button { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 7px; width: 100%; min-height: 34px; border: 1px solid transparent; border-radius: 3px; padding: 5px 8px; background: #1f2327; font-size: 12px; text-align: left; }
.point-list button[aria-pressed='true'] { border-color: #a88c50; color: var(--action); }
.point-list small { color: var(--muted); font-size: 10px; font-variant-numeric: tabular-nums; }
.point-editor { display: grid; gap: 9px; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line); }
.leg-hint { margin: 0; color: var(--muted); font-size: 12px; line-height: 1.45; }
.point-actions { display: flex; flex-wrap: wrap; gap: 5px; }
.point-actions button, .plan-feedback button { display: inline-flex; align-items: center; gap: 3px; border: 1px solid var(--line); border-radius: 3px; background: #1f2327; padding: 5px 7px; font-size: 11px; }
.point-actions .remove { color: #ffbaad; }
.plan-feedback { display: grid; justify-items: start; gap: 6px; margin-top: 12px; color: var(--action); font-size: 12px; }
.plan-error { color: #ffbaad; }
.qgc-dialog { color: var(--paper); background: #252a2f; border: 1px solid #596168; border-radius: 8px; width: min(420px, calc(100vw - 26px)); padding: 18px; }
.qgc-dialog::backdrop { background: #111a; }
.qgc-dialog form { display: grid; gap: 12px; }
.qgc-dialog h2 { margin: 0; font-size: 18px; }
.qgc-dialog select { min-width: 0; color: var(--paper); font: inherit; padding: 7px 6px; background: #171a1d; border: 1px solid #545c63; border-radius: 3px; }
.qgc-dialog p { margin: 0; font-size: 12px; }
.qgc-actions { display: flex; justify-content: flex-end; gap: 8px; }
.qgc-actions button { color: var(--paper); background: #20252a; border: 1px solid #545c63; border-radius: 4px; padding: 6px 10px; }
.qgc-actions button[type='submit'] { background: var(--action); color: #24211b; }
@media (max-width: 940px) {
  .station { height: auto; }
  .station-body, .station-body.flight-mode { grid-template-columns: minmax(0, 1fr); }
  .station-tools { flex-direction: row; overflow-x: auto; border-right: 0; border-bottom: 1px solid var(--line); padding: 5px; }
  .station-tools button { min-width: 59px; padding: 6px 2px; }
  .map-column { height: min(56vh, 460px); min-height: 300px; }
  .station-inspector { border-left: 0; border-top: 1px solid var(--line); }
}
@media (max-width: 760px) {
  .ground-station-shell :deep(.console-navigation) { grid-template-columns: minmax(0, 1fr); width: 100%; }
  .ground-station-shell :deep(.console-sidebar) { height: 100dvh; overflow-y: auto; }
}
@media (max-width: 540px) {
  .station { grid-template-rows: auto minmax(0, 1fr); }
  .station-header { grid-template-columns: 1fr auto; gap: 5px; padding: 8px; }
  .mode-switch { grid-row: 2; grid-column: 1 / -1; justify-self: stretch; }
  .mode-switch button { flex: 1; justify-content: center; }
  .station-identity h1 { font-size: 15px; }
  .save-status { display: none; }
}
</style>
