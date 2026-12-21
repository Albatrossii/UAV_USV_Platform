<script setup lang="ts">
import GroundStationMultiRehearsal from '@/components/groundstation/GroundStationMultiRehearsal.vue'
import { multiSlots, multiWaypointSlots, useMultiWaypointRehearsalStore, type MultiWaypointSlot } from '@/stores/multiWaypointRehearsal'
import { localEdition } from '@/portable/edition'
import ContextHelp from '@/components/common/ContextHelp.vue'
import { storeToRefs } from 'pinia'
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import { ArrowDown, ArrowUp, ChevronDown, CirclePlay, Crosshair, Flag, FolderOpen, LocateFixed, MapPin, MousePointer2, PanelRightClose, PanelRightOpen, PlaneTakeoff, Radar, Route, ScanLine, Settings2, Shield, Trash2, Upload, Waypoints } from '@lucide/vue'
import ConsoleLayout from '@/components/layout/ConsoleLayout.vue'
import GroundStationFlight from '@/components/groundstation/GroundStationFlight.vue'
import GroundStationMap from '@/components/groundstation/GroundStationMap.vue'
import { labelPlanItems } from '@/components/groundstation/planLabels'
import GroundStationMultiDevices from '@/components/groundstation/GroundStationMultiDevices.vue'
import GroundStationWaypointRehearsal from '@/components/groundstation/GroundStationWaypointRehearsal.vue'
import GroundStationMissionTransfer from '@/components/groundstation/GroundStationMissionTransfer.vue'
import GroundStationUsvMission from '@/components/groundstation/GroundStationUsvMission.vue'
import { groundPositionFresh, groundTelemetryOnline, groundStationVehicleKey, useGroundStationVehicle } from '@/composables/useGroundStationVehicle'
import { useMultiDevicePlansStore } from '@/stores/multiDevicePlans'
import { useAuthStore } from '@/stores/auth'
import type { GroundDevice } from '@/api/groundStation'
import { normalizePlatformDeviceCode, usePlatformWaypointStore } from '@/stores/platformWaypoint'
import { useWaypointRehearsalStore } from '@/stores/waypointRehearsal'
import type { MapCoordinate, MapFeature } from '@/types/groundStationMap'
import {
  createGroundPlan,
  createPlanPoint,
  groundPlanDistanceM,
  parseGroundPlanImport,
  PLAN_LIMITS,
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
type StationMode = 'plan' | 'flight' | 'multi' | 'devices'

const PLAN_FILE_LIMIT = 2 * 1024 * 1024
const MAX_POINTS = 500
const MAX_MAP_LATITUDE = PLAN_LIMITS.maxLatitude
const waypointStore = usePlatformWaypointStore()
const auth = useAuthStore()
const { draft: singleDraft, accountName, draftReadFailed, draftSaveFailed } = storeToRefs(waypointStore)
const vehicle = useGroundStationVehicle()
provide(groundStationVehicleKey, vehicle)
const { devices, selectedDeviceCode, position: flightPosition } = vehicle
const mode = ref<StationMode>('plan')
const sidebarCollapsed = ref(false)
const sidebarAction = computed(() => sidebarCollapsed.value ? '展开任务栏' : '收起任务栏')
watch(mode, () => { sidebarCollapsed.value = false })
const multi = useMultiWaypointRehearsalStore()
const multiSlot = ref<MultiWaypointSlot>('one')
const devicePlans = useMultiDevicePlansStore()
const multiDeviceCode = ref('')
const multiDeviceType = ref<GroundDevice['type']>()
const missingTarget = computed(() => mode.value === 'devices' && !multiDeviceCode.value)
const placementBlocked = computed(() => mode.value === 'devices' && !multiSelectedDevice.value)
const emptyMultiDraft = ref(createGroundPlan())
const realDevices = computed<GroundDevice[]>(()=>{
  if(!vehicle.adapterOnline.value)return []
  const source=vehicle.adapterSnapshot.value?.devices??[]
  return source.filter(device=>typeof device.deviceCode==='string'
    && typeof device.heartbeatAgeMs==='number' && Number.isFinite(device.heartbeatAgeMs) && device.heartbeatAgeMs>=0
    && source.filter(other=>typeof other.deviceCode==='string' && normalizePlatformDeviceCode(other.deviceCode)===normalizePlatformDeviceCode(device.deviceCode)).length===1)
    .map(device=>({...device,deviceCode:normalizePlatformDeviceCode(device.deviceCode),
      online:groundTelemetryOnline(device,vehicle.adapterCheckedAt.value,vehicle.clock.value),
      positionValid:!!realDevicePoint(device)}))
})
const multiSelectedDevice = computed(()=>realDevices.value.find(device=>device.deviceCode===multiDeviceCode.value))
const planning = computed(() => mode.value !== 'flight')
const plan = computed<GroundPlan>({
  get: () => mode.value === 'multi' ? multi.drafts[multiSlot.value] : mode.value === 'devices' ? devicePlans.drafts[multiDeviceCode.value]??emptyMultiDraft.value : singleDraft.value,
  set: (next) => {
    if (mode.value === 'multi') multi.drafts[multiSlot.value] = next
    else if (mode.value === 'devices') {
      if(multiDeviceCode.value)devicePlans.drafts[multiDeviceCode.value]=next
    }
    else singleDraft.value = next
  },
})
const tool = ref<PlannerTool>('pan')
const surveyCorner = ref<MapCoordinate | null>(null)
const surveySpacingM = ref(50)
const panel = ref<Panel>('items')
// Only switch the visible editor. The task components retain their state and polling.
type TaskPanel = 'settings' | 'rehearsal' | 'transfer' | 'usv'
const taskPanel = ref<TaskPanel | null>(null)
function toggleTaskPanel(next: TaskPanel) {
  taskPanel.value = taskPanel.value === next ? null : next
}
watch([mode, panel, multiDeviceCode], () => { taskPanel.value = null })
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
const inputIssue = ref('')
watch([mode, panel, taskPanel, selection], () => { inputIssue.value = '' })
// Keep file errors and the restore action accessible when editing from the map.
watch(planFeedback, message => {
  if (message && (planError.value || undoPlan.value)) sidebarCollapsed.value = false
})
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
const isUsvPlan = computed(() => mode.value === 'devices' && multiDeviceType.value === 'USV')
const planningTools = computed(() => isUsvPlan.value
  ? tools.filter(entry => ['pan', 'waypoint', 'survey'].includes(entry.id))
  : tools)
const itemLabels = computed(() => labelPlanItems(plan.value.items))
const planSummary = computed(() => summarizeGroundPlan(plan.value))
const routePoints = computed(() => plan.value.items.filter((item) => item.kind !== 'roi'))
const points = computed<PlanPoint[]>(() => plan.value[panel.value])
const selected = computed(() => points.value.find((point) => point.id === selection.value))
const selectedIndex = computed(() => points.value.findIndex((point) => point.id === selection.value))
const pointList = ref<HTMLUListElement | null>(null)
// Scroll only the list, keeping the map and the current editor in place.
function showSelectedRow() {
  const list = pointList.value
  if (!list || selectedIndex.value < 0) return
  const row = list.children.item(selectedIndex.value)
  if (!row) return
  const bounds = list.getBoundingClientRect()
  const item = row.getBoundingClientRect()
  if (item.top < bounds.top) list.scrollTop += item.top - bounds.top
  else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom
}
watch(selectedIndex, showSelectedRow, { flush: 'post' })
watch(pointList, (list, _previous, onCleanup) => {
  if (!list || typeof ResizeObserver === 'undefined') return
  const observer = new ResizeObserver(showSelectedRow)
  observer.observe(list)
  onCleanup(() => observer.disconnect())
}, { flush: 'post' })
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
  if (mode.value === 'multi') return `${multiSlot.value}:${id}`
  return mode.value === 'devices' ? `${multiDeviceCode.value}:${id}` : id
}

const selectedFeatureId = computed(() => selection.value ? displayPointId(selection.value) : null)
function realDevicePoint(device:GroundDevice):MapCoordinate|null {
  if(!groundPositionFresh(device,vehicle.adapterCheckedAt.value,vehicle.clock.value)
    || typeof device.latitude!=='number' || typeof device.longitude!=='number'
    || !Number.isFinite(device.latitude) || !Number.isFinite(device.longitude)
    || Math.abs(device.latitude)>MAX_MAP_LATITUDE || Math.abs(device.longitude)>180)return null
  return {lat:device.latitude,lon:device.longitude}
}
function deviceLane(code:string):'one'|'two'|undefined {
  const index=realDevices.value.findIndex(device=>device.deviceCode===code)
  return index===0?'one':index===1?'two':undefined
}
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

const deviceFeatures = computed<MapFeature[]>(() => realDevices.value.flatMap((device) => {
  const features: MapFeature[] = []
  const lane=deviceLane(device.deviceCode)
  if (device.deviceCode !== multiDeviceCode.value && devicePlans.drafts[device.deviceCode]) {
    const draft = devicePlans.drafts[device.deviceCode]!
    const points = draft.items.filter(point => point.kind !== 'roi')
    const launch = points[0]
    if (draft.returnToLaunch && launch && points.length > 1) points.push(launch)
    if (points.length) features.push({
      id: `multi-draft-${device.deviceCode}`, kind: 'route', lane, coordinates: points,
      label: points.length === 1 ? device.displayName || device.deviceCode : undefined,
    })
  }
  const point=realDevicePoint(device)
  if(point) features.push({
    id:`multi-device-${device.deviceCode}`,kind:'vehicle',lane,
    coordinates:[point],label:device.displayName || device.deviceCode,headingDeg:device.headingDeg??undefined,
  })
  if(point && device.trajectory?.length)features.push({id:`multi-track-${device.deviceCode}`,kind:'track',lane,
    coordinates:device.trajectory.filter(([lon,lat])=>Number.isFinite(lon)&&Number.isFinite(lat)&&Math.abs(lat)<=MAX_MAP_LATITUDE&&Math.abs(lon)<=180).map(([lon,lat])=>({lat,lon}))})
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
  const lane = mode.value === 'multi' ? multiSlot.value : mode.value === 'devices' ? deviceLane(multiDeviceCode.value) : undefined
  const route = [...routePoints.value]
  const start = route[0]
  if (stationPlan.returnToLaunch && start && route.length > 1) route.push(start)
  const editableFeatures: MapFeature[] = [
    ...(route.length > 1 ? [{ id: 'planned-route', kind: 'route' as const, coordinates: route, lane }] : []),
    ...(stationPlan.fence.length > 1 ? [{ id: 'planned-fence', kind: 'fence' as const, coordinates: stationPlan.fence }] : []),
    ...(surveyCorner.value ? [{ id: 'survey-corner', kind: 'roi' as const, coordinates: [surveyCorner.value], label: '区域角点' }] : []),
    ...stationPlan.items.map((item): MapFeature => ({
      id: displayPointId(item.id), kind: item.kind === 'roi' ? 'roi' : 'route', coordinates: [item], lane,
      label: itemLabels.value.get(item.id)?.marker,
    })),
    ...stationPlan.fence.map((point, index): MapFeature => ({ id: displayPointId(point.id), kind: 'fence', coordinates: [point], label: `F${index + 1}` })),
    ...stationPlan.rally.map((point, index): MapFeature => ({ id: displayPointId(point.id), kind: 'rally', coordinates: [point], label: `R${index + 1}` })),
  ]
  if (mode.value === 'multi') return [...editableFeatures, ...multiFeatures.value]
  if (mode.value === 'devices') return [...editableFeatures, ...deviceFeatures.value]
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
  multiDeviceCode.value = ''
  multiDeviceType.value = undefined
  emptyMultiDraft.value=createGroundPlan()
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

function selectMultiDevice(code:string) {
  const device=realDevices.value.find(entry=>entry.deviceCode===code)
  if(!device)return
  devicePlans.ensureDevice(code,device.type)
  multiDeviceType.value = device.type
  selectedDeviceCode.value=code
  if(multiDeviceCode.value===code)return
  multiDeviceCode.value=code
  mapCenter.value = realDevicePoint(device)
  undoPlan.value = null
  showPanel('items')
  setFeedback('')
}
watch([realDevices,mode],([,nextMode],[,previousMode])=>{
  if(nextMode!=='devices')return
  if(multiDeviceCode.value){
    const current=multiSelectedDevice.value
    if(current){
      multiDeviceType.value = current.type
      devicePlans.ensureDevice(current.deviceCode,current.type);selectedDeviceCode.value=current.deviceCode
      const point=realDevicePoint(current)
      if(point && (previousMode!=='devices' || !mapCenter.value))centerMap(point)
    }
    return // Preserve the target and its draft when a device disconnects.
  }
  const first=realDevices.value.find(d=>d.deviceCode===selectedDeviceCode.value)??realDevices.value.find(d=>d.online)??realDevices.value[0]
  if(first)selectMultiDevice(first.deviceCode)
})
function locateMultiDevice(code:string) {
  const device=realDevices.value.find(d=>d.deviceCode===code)
  const point=device?realDevicePoint(device):null
  if(point)centerMap(point)
  else setFeedback('当前设备没有新鲜有效的定位数据。',true)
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
  if (next !== 'pan' && placementBlocked.value) return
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
  if(mode.value==='devices' && !multiSelectedDevice.value){setFeedback('请先选择已识别的真实设备。',true);return}
  const kind = tool.value
  if (!planningTools.value.some(entry => entry.id === kind)) return
  if (!planning.value || kind === 'pan') return
  if (!Number.isFinite(coordinates.lat) || Math.abs(coordinates.lat) > MAX_MAP_LATITUDE
    || !Number.isFinite(coordinates.lon) || Math.abs(coordinates.lon) > 180) {
    setFeedback('超出可规划的经纬度范围。', true)
    return
  }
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
  const point = createPlanPoint(coordinates, group === 'fence' || isUsvPlan.value ? 0 : plan.value.altitudeM)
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
      nextItems.push({ ...createPlanPoint({ lat, lon }, isUsvPlan.value ? 0 : plan.value.altitudeM), kind: 'waypoint' })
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
  if (validNumber(input, surveySpacingM.value, '往返间距', 'm')) surveySpacingM.value = input.valueAsNumber
}

// Show E7 precision in the compact editor. Only a real change writes to the draft.
function displayDegrees(value: number) {
  const rounded = Number(value.toFixed(7))
  return Math.abs(value) <= MAX_MAP_LATITUDE && Math.abs(rounded) > MAX_MAP_LATITUDE
    ? Math.trunc(value * 1e7) / 1e7 : rounded
}

function validNumber(input: HTMLInputElement, previous: number, name: string, unit: string) {
  const value = input.valueAsNumber
  if (!input.validity.valid || !Number.isFinite(value) || value < Number(input.min) || value > Number(input.max)) {
    input.value = String(unit === '°' ? displayDegrees(previous) : previous)
    inputIssue.value = `${name}应在 ${input.min} 至 ${input.max} ${unit} 之间，已恢复原值。`
    return false
  }
  inputIssue.value = ''
  return true
}

function finishNumericEdit(event: Event) {
  const input = event.target
  if (input instanceof HTMLInputElement && input.type === 'number' && document.activeElement === input) input.blur()
}

function selectMapFeature(id: string) {
  if (!planning.value) return
  const group = tabs.find(({ id: tab }) => plan.value[tab].some((point) => displayPointId(point.id) === id))
  if (!group) return
  showPanel(group.id)
  selection.value = plan.value[group.id].find(point => displayPointId(point.id) === id)?.id ?? null
}

function selectPoint(point: PlanPoint) {
  selection.value = point.id
  mapCenter.value = { lat: point.lat, lon: point.lon }
}

function inspectPoint(point: PlanPoint) {
  tool.value = 'pan'
  surveyCorner.value = null
  selectPoint(point)
}

function updatePoint(field: NumericField, event: Event) {
  const input = event.target as HTMLInputElement
  const point = selected.value
  if (!point) return
  const name = { lat: '纬度', lon: '经度', altitudeM: '高度' }[field]
  if (!validNumber(input, point[field], name, field === 'altitudeM' ? 'm' : '°')) return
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
    inputIssue.value = '请输入大于 0 m 的航段距离，已恢复原值。'
    return
  }
  const coordinate = resizeGroundPlanLeg(leg.from, leg.to, requestedM)
  if (!coordinate || Math.abs(coordinate.lat) > MAX_MAP_LATITUDE) {
    input.value = leg.distanceM.toFixed(2)
    inputIssue.value = '距离超出当前方位的地图范围，已恢复原值。'
    return
  }
  const index = plan.value.items.findIndex(point => point.id === leg.to.id)
  if (index < 0) return
  plan.value.items[index] = { ...leg.to, ...coordinate }
  inputIssue.value = ''
  mapCenter.value = selected.value?.id === leg.to.id ? coordinate : { lat: leg.from.lat, lon: leg.from.lon }
  setFeedback('')
}

function updatePlanNumber(field: 'altitudeM' | 'speedMps', event: Event) {
  const input = event.target as HTMLInputElement
  const speed = field === 'speedMps'
  if (!validNumber(input, plan.value[field], speed ? '巡航速度' : '默认高度', speed ? 'm/s' : 'm')) return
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
  items.splice(Math.min(current, next), 2, ...(offset === 1 ? [neighbor, item] : [item, neighbor]))
}

const pointName = (point: PlanPoint, index: number) => {
  if (panel.value === 'fence') return `围栏顶点 ${index + 1}`
  if (panel.value === 'rally') return `集结点 ${index + 1}`
  return itemLabels.value.get(point.id)?.name ?? '航线点位'
}

function closeFileMenu() {
  if (fileMenu.value) fileMenu.value.open = false
}

function replacePlan(next: GroundPlan, feedback: string) {
  const before = plan.value
  undoPlan.value = JSON.stringify(before) === JSON.stringify(createGroundPlan()) ? null : before
  plan.value = next
  showPanel('items')
  const firstPoint = next.items[0] ?? next.fence[0] ?? next.rally[0]
  mapCenter.value = firstPoint ? { lat: firstPoint.lat, lon: firstPoint.lon } : null
  setFeedback(feedback)
}

function newPlan() {
  if (missingTarget.value) return
  ++fileReadVersion
  closeFileMenu()
  const next = createGroundPlan()
  if (isUsvPlan.value) next.altitudeM = 0
  replacePlan(next, '已新建任务。')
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
  const before = JSON.stringify(plan.value)
  try {
    const imported = parseGroundPlanImport(await file.text())
    if (version !== fileReadVersion) return
    if (before !== JSON.stringify(plan.value)) {
      setFeedback('读取文件期间草稿有改动，已保留当前草稿。', true)
      return
    }
    replacePlan(imported, `已导入 ${file.name}`)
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
    <section class="station" :class="{ 'map-expanded': sidebarCollapsed }" aria-labelledby="station-title">
      <header class="station-header">
        <div class="station-identity">
          <span class="station-icon"><Route :size="23" aria-hidden="true" /></span>
          <h1 id="station-title">海空地面站</h1>
          <ContextHelp v-if="mode === 'plan'" title="航点规划与地图缓存">
            <p><strong>布设航线</strong>选择“起飞点”后在地图上点选位置。切换到“航点”可连续添加，选择“浏览”结束布点。起飞点和兴趣点单独计数。</p>
            <p><strong>定位与编辑</strong>点击列表中的航点可定位并保持缩放。坐标用度，高度和航段距离用米，巡航速度用米每秒。调整航段距离会移动对应航点。</p>
            <p><strong>保存任务</strong>草稿按账号保存在当前浏览器。使用“文件”可导入平台任务或 QGC 规划文件，也可将草稿导出备份。</p>
            <p><strong>离线回看</strong>浏览时自动缓存允许保存的图块。点击底图旁的“缓存”，检查目标区域在各比例尺下的覆盖情况。请使用同一浏览器和站点，离线时本地服务仍需运行。</p>
          </ContextHelp>
          <ContextHelp v-else-if="mode === 'flight'" title="飞行监控说明">
            <p><strong>连接状态</strong>平台连接、遥测适配器和设备心跳分别判断。缺少新鲜有效的定位时无法定位设备。</p>
            <p><strong>遥测来源</strong>界面标记飞控、平台或模拟数据。横线表示该项暂无可用读数。旧的飞控快照仅供回看。</p>
            <p><strong>飞控序号</strong>飞控任务还可能包含 HOME、起飞和调速指令，序号与规划页的航点编号不同。</p>
          </ContextHelp>
        </div>
        <nav class="mode-switch" aria-label="地面站视图">
          <button type="button" :aria-pressed="mode === 'plan'" @click="showMode('plan')"><Route :size="15" />航点规划</button>
          <button type="button" :aria-pressed="mode === 'flight'" @click="showMode('flight')"><Radar :size="15" />飞行监控</button>
          <button type="button" :aria-pressed="mode === 'multi'" @click="showMode('multi')"><Waypoints :size="15" />双机演练</button>
          <button type="button" data-mode="devices" :aria-pressed="mode === 'devices'" @click="showMode('devices')"><Waypoints :size="15" />多机任务</button>
        </nav>
        <div class="header-file">
          <template v-if="mode === 'plan'">
            <span v-if="waypointStore.draftConflict" class="save-status save-error" role="alert"
              title="其他标签页已保存新草稿。请先导出当前编辑内容，再刷新查看新草稿。">草稿冲突，请导出</span>
            <span v-else class="save-status" :class="{ 'save-error': saveIssue }">{{ saveIssue ? '草稿未保存，请导出' : '本机草稿' }}</span>
            <details ref="fileMenu" class="file-menu">
              <summary><FolderOpen :size="16" aria-hidden="true" />文件<ChevronDown :size="13" aria-hidden="true" /></summary>
              <div class="file-actions">
                <button type="button" @click="newPlan">新建任务</button>
                <button type="button" title="导入任务文件" @click="fileInput?.click()">导入任务</button>
                <button type="button" @click="exportPlan">导出平台任务</button>
                <button type="button" @click="openQgcExport">导出 QGC .plan</button>
              </div>
            </details>
            <input ref="fileInput" class="file-input" type="file" accept=".json,.plan,application/json" aria-label="导入任务文件" @change="importPlan" />
          </template>
          <button type="button" class="sidebar-toggle" aria-controls="station-panel" :aria-expanded="!sidebarCollapsed"
            :aria-label="sidebarAction" :title="sidebarAction" @click="sidebarCollapsed = !sidebarCollapsed">
            <component :is="sidebarCollapsed ? PanelRightOpen : PanelRightClose" :size="17" aria-hidden="true" />
            <span>{{ sidebarAction }}</span>
          </button>
        </div>
      </header>

      <div class="station-body" :class="{ 'flight-mode': mode === 'flight' }">
        <aside v-if="planning" class="station-tools" aria-label="规划工具">
          <button v-for="entry in planningTools" :key="entry.id" type="button" :aria-pressed="tool === entry.id"
            :disabled="placementBlocked && entry.id !== 'pan'" :aria-label="entry.label"
            :title="placementBlocked && entry.id !== 'pan' ? '请先选择已识别的真实设备' : sidebarCollapsed ? entry.label : undefined" @click="chooseTool(entry.id)">
            <component :is="entry.icon" :size="21" aria-hidden="true" />
            <span>{{ entry.label }}</span>
          </button>
        </aside>

        <div class="map-column" :class="{ 'with-profile': planning, 'has-route': routePoints.length }">
          <GroundStationMap
            ref="mapView"
            :view-owner="accountName"
            live-satellite
            :features="mapFeatures" :tool="planning ? (tool === 'survey' ? 'waypoint' : tool) : 'pan'" :center="mapCenter" :selected-id="selectedFeatureId"
            @place="placePoint" @select="selectMapFeature"
          />
          <section v-if="planning" v-show="!sidebarCollapsed" class="profile" aria-label="规划高度剖面">
            <div class="profile-heading">
              <h2>{{ isUsvPlan ? '航线' : '高度剖面' }}</h2>
              <span>航点 <b>{{ planSummary.waypointCount }}</b></span>
              <span>航程 <b>{{ distanceLabel(planSummary.distanceM) }}</b></span>
              <span v-if="!isUsvPlan">预计 <b>{{ Math.ceil(planSummary.estimatedSeconds / 60) }} 分钟</b></span>
            </div>
            <div v-if="routePoints.length && !isUsvPlan" class="profile-values" aria-label="各航线点的规划高度">
              <div v-for="point in routePoints" :key="point.id" class="profile-value" :class="{ current: point.id === selection }" :title="`${itemLabels.get(point.id)?.name} · ${point.altitudeM} 米`">
                <span>{{ point.altitudeM }} m</span>
                <span class="profile-bar" :style="{ '--fraction': Math.abs(point.altitudeM) / profileScale }" />
              </div>
            </div>
          </section>
        </div>

        <aside v-if="planning" v-show="!sidebarCollapsed" id="station-panel" class="station-inspector" aria-label="任务编辑">
          <nav class="inspector-tabs" aria-label="规划图层">
            <button v-for="tab in tabs" :key="tab.id" type="button" :aria-pressed="panel === tab.id"
              :disabled="tab.id !== 'items' && (missingTarget || (isUsvPlan && !plan[tab.id].length))"
              :title="missingTarget ? '请先选择设备' : isUsvPlan && tab.id !== 'items' ? '船端任务仅支持航点' : undefined" @click="showPanel(tab.id)">
              {{ tab.label }}
              <span v-if="tab.id === 'items' ? planSummary.waypointCount : plan[tab.id].length">
                {{ tab.id === 'items' ? planSummary.waypointCount : plan[tab.id].length }}
              </span>
            </button>
          </nav>
          <div class="inspector-content" @wheel.capture.passive="finishNumericEdit" @keydown.enter="finishNumericEdit">
            <GroundStationMultiRehearsal v-if="mode === 'multi'" :selected-slot="multiSlot"
              @select-slot="selectMultiSlot" @started="fitMultiMap" />
            <GroundStationMultiDevices v-if="mode === 'devices'" :devices="realDevices" :selected-device-code="multiDeviceCode"
              :drafts="devicePlans.drafts" :storage-issue="devicePlans.storageIssue" :source-available="vehicle.adapterOnline.value"
              @select-device="selectMultiDevice" @locate-device="locateMultiDevice" @fit="fitMultiMap" />
            <div v-show="panel === 'items'" class="plan-settings">
              <div v-if="mode === 'multi'" class="multi-plan-heading">
                <h2>{{ multiWaypointSlots[multiSlot].label }}航点</h2>
                <button type="button" @click="newPlan">新建此任务</button>
              </div>
              <div v-else-if="mode === 'devices'" class="multi-plan-heading">
                <h2>{{multiSelectedDevice?.displayName || multiDeviceCode || '请选择真实设备'}}</h2>
                <button type="button" :disabled="missingTarget" :title="missingTarget ? '请先选择设备' : undefined" @click="newPlan">新建任务</button>
              </div>
              <div v-else class="plan-title">
                <h2 :title="plan.name">{{ plan.name || '未命名任务' }}</h2>
                <span v-if="selectedDeviceCode" class="device-state" :class="{ online: vehicle.adapterDevice.value }">
                  {{ vehicle.adapterDevice.value ? '遥测在线' : '等待遥测' }}
                </span>
              </div>
              <div v-if="mode === 'plan'" class="planner-vehicle">
                <label class="settings-line">
                  <span>当前设备</span>
                  <select v-model="selectedDeviceCode" aria-label="航点规划当前设备" :disabled="!devices.length && !selectedDeviceCode">
                    <option value="">{{ devices.length ? '选择设备' : '无平台设备' }}</option>
                    <option v-if="selectedDeviceCode && !hasSelectedDevice" :value="selectedDeviceCode" disabled>{{ selectedDeviceCode.toUpperCase() }} · 等待设备</option>
                    <option v-for="device in devices" :key="device.code" :value="normalizePlatformDeviceCode(device.code)">{{ device.code.toUpperCase() }}{{ device.name && normalizePlatformDeviceCode(device.name) !== normalizePlatformDeviceCode(device.code) ? ` · ${device.name}` : '' }}</option>
                  </select>
                </label>
                <button type="button" :title="flightPosition ? '定位设备' : selectedDeviceCode ? '当前设备没有有效定位' : '请先选择设备'" aria-label="定位设备" :disabled="!flightPosition" @click="centerOnVehicle"><LocateFixed :size="15" />定位</button>
              </div>
              <div class="task-buttons" role="group" aria-label="任务操作">
                <button type="button" :disabled="missingTarget" :title="missingTarget ? '请先选择设备' : undefined" aria-controls="ground-task-settings" :aria-expanded="taskPanel === 'settings'" @click="toggleTaskPanel('settings')">
                  <Settings2 :size="15" />任务设置
                </button>
                <button v-if="mode === 'plan'" type="button" aria-controls="ground-task-rehearsal" :aria-expanded="taskPanel === 'rehearsal'" @click="toggleTaskPanel('rehearsal')">
                  <CirclePlay :size="15" />本地演练
                </button>
                <button v-if="mode === 'plan' || (mode === 'devices' && multiSelectedDevice?.missionUploadEnabled)"
                  type="button" class="transfer-toggle" :disabled="localEdition"
                  :title="localEdition ? '实机下发需先连接平台并登录' : '查看下发条件与选项，不发送指令'"
                  aria-controls="ground-task-transfer" :aria-expanded="taskPanel === 'transfer'" @click="toggleTaskPanel('transfer')">
                  <Upload :size="15" />实机下发<ChevronDown :size="12" />
                </button>
                <button v-if="isUsvPlan && multiDeviceCode === 'usv-01' && auth.user?.role === 'ADMIN'"
                  type="button" class="transfer-toggle" aria-controls="ground-task-usv" :aria-expanded="taskPanel === 'usv'" @click="toggleTaskPanel('usv')">
                  <Upload :size="15" />船端任务<ChevronDown :size="12" />
                </button>
              </div>
              <dl v-if="!missingTarget && !isUsvPlan && taskPanel !== 'settings'" class="plan-summary" aria-label="任务参数">
                <div><dt>默认高度</dt><dd>{{ plan.altitudeM }} <small>m</small></dd></div>
                <div><dt>巡航速度</dt><dd>{{ plan.speedMps }} <small>m/s</small></dd></div>
                <div><dt>任务后返航</dt><dd>{{ plan.returnToLaunch ? '开启' : '关闭' }}</dd></div>
              </dl>
              <div v-show="taskPanel === 'settings'" id="ground-task-settings" class="task-settings-fields">
                <label class="settings-line"><span>任务名称</span><input v-model="plan.name" maxlength="128" placeholder="未命名任务" @blur="plan.name = plan.name.trim() || '新建规划'" /></label>
                <div v-if="!isUsvPlan" class="settings-pair">
                  <label><span>默认高度 (m)</span><input type="number" :min="PLAN_LIMITS.minDefaultAltitudeM" :max="PLAN_LIMITS.maxDefaultAltitudeM" step="any" required :value="plan.altitudeM" @change="updatePlanNumber('altitudeM', $event)" /></label>
                  <label><span>巡航速度 (m/s)</span><input type="number" :min="PLAN_LIMITS.minSpeedMps" :max="PLAN_LIMITS.maxSpeedMps" step="any" required :value="plan.speedMps" @change="updatePlanNumber('speedMps', $event)" /></label>
                </div>
                <label v-if="!isUsvPlan || plan.returnToLaunch" class="return-option"><input v-model="plan.returnToLaunch" type="checkbox" />任务完成后返航</label>
                <p v-if="plan.returnToLaunch && !isUsvPlan" class="leg-hint">演练回起点，实机按飞控设置返航。</p>
              </div>
              <GroundStationMissionTransfer v-if="mode === 'plan' || (mode === 'devices' && multiSelectedDevice?.missionUploadEnabled)" :plan="plan" :target-device-code="mode==='devices'?multiDeviceCode:undefined"
                id="ground-task-transfer" :class="{ 'task-collapsed': taskPanel !== 'transfer' }" />
              <GroundStationWaypointRehearsal v-if="mode === 'plan'" :plan="plan" :selected-id="selection"
                id="ground-task-rehearsal" :class="{ 'task-collapsed': taskPanel !== 'rehearsal' }" @center="centerMap" />
              <GroundStationUsvMission v-if="mode === 'devices' && multiDeviceCode === 'usv-01' && multiSelectedDevice?.type === 'USV'" :plan="plan" :device="multiSelectedDevice"
                id="ground-task-usv" :class="{ 'task-collapsed': taskPanel !== 'usv' }" />
              <template v-if="tool === 'survey'">
                <label class="settings-line"><span>往返间距 (m)</span><input type="number" min="5" max="10000" step="any" required :value="surveySpacingM" @change="updateSurveySpacing" /></label>
                <p class="survey-hint">{{ surveyCorner ? '选择对角点' : '选择区域起点' }}</p>
              </template>
            </div>

            <div v-if="mode !== 'devices' || multiSelectedDevice || points.length" class="point-heading">
              <h2>{{ panel === 'items' ? '航线点位' : panel === 'fence' ? '多边形围栏' : '集结点' }}</h2>
              <span v-if="points.length">共 {{ points.length }} 项</span>
              <span v-else-if="tool !== 'pan' && tool !== 'survey'">在地图上选点</span>
              <div v-else-if="tool === 'pan' && (!isUsvPlan || panel === 'items')" class="add-point">
                <button v-if="panel === 'fence'" type="button" @click="chooseTool('fence')"><Shield :size="15" />添加顶点</button>
                <button v-else-if="panel === 'rally'" type="button" @click="chooseTool('rally')"><Flag :size="15" />添加集结点</button>
                <button v-else-if="!isUsvPlan" type="button" @click="chooseTool('takeoff')"><PlaneTakeoff :size="15" />设置起飞点</button>
                <button v-else type="button" @click="chooseTool('waypoint')"><MapPin :size="15" />添加航点</button>
              </div>
            </div>
            <p v-if="panel === 'fence' && points.length && points.length < 3" class="empty-points">闭合围栏还需 {{ 3 - points.length }} 个顶点</p>
            <ul v-if="points.length" ref="pointList" class="point-list" aria-label="规划点位列表">
              <li v-for="(point, index) in points" :key="point.id">
                <button type="button" :aria-pressed="selection === point.id" @click="inspectPoint(point)">
                  <span>{{ pointName(point, index) }}</span>
                  <small>{{ point.lat.toFixed(5) }}°, {{ point.lon.toFixed(5) }}°</small>
                </button>
              </li>
            </ul>

            <section v-if="selected" :key="selected.id" class="point-editor" aria-label="选中点位属性">
              <div class="point-heading">
                <h2>{{ pointName(selected, selectedIndex) }}</h2>
                <button type="button" class="locate-point" title="定位选中点位" aria-label="定位选中点位" @click="inspectPoint(selected)"><LocateFixed :size="15" />定位</button>
              </div>
              <div class="settings-pair coordinates">
                <label><span>纬度 (°)</span><input type="number" :min="-MAX_MAP_LATITUDE" :max="MAX_MAP_LATITUDE" step="any" required :title="String(selected.lat)" :value="displayDegrees(selected.lat)" @change="updatePoint('lat', $event)" /></label>
                <label><span>经度 (°)</span><input type="number" min="-180" max="180" step="any" required :title="String(selected.lon)" :value="displayDegrees(selected.lon)" @change="updatePoint('lon', $event)" /></label>
              </div>
              <label v-if="panel !== 'fence' && !isUsvPlan" class="settings-line"><span>{{ selectedRoutePoint?.kind === 'takeoff' ? '起飞高度 (m)' : selectedRoutePoint?.kind === 'waypoint' ? '航点高度 (m)' : '规划高度 (m)' }}</span><input type="number" :min="PLAN_LIMITS.minAltitudeM" :max="PLAN_LIMITS.maxAltitudeM" step="any" required :value="selected.altitudeM" @change="updatePoint('altitudeM', $event)" /></label>
              <template v-if="selectedRoutePoint">
                <label v-if="activeLeg?.editable" class="settings-line"
                  :title="selectedRoutePoint.kind === 'takeoff' ? '修改距离会沿原方向移动首个航点' : '修改距离会沿原方向移动当前航点'">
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

            <p v-if="inputIssue" class="input-issue plan-feedback" role="alert">{{ inputIssue }}</p>
            <div v-if="planFeedback || undoPlan" class="plan-feedback" :class="{ 'plan-error': planError }" role="status">
              <span>{{ planFeedback }}</span>
              <button v-if="undoPlan" type="button" @click="restorePlan">恢复上一份</button>
            </div>
          </div>
        </aside>

        <GroundStationFlight v-else v-show="!sidebarCollapsed" id="station-panel" @center="centerMap" @mission-preview="flightMissionPreview = $event" />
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
            <label><span>起飞位置纬度 (°)</span><input v-model.number="qgcHomeLatitude" required type="number" min="-90" max="90" step="any" /></label>
            <label><span>起飞位置经度 (°)</span><input v-model.number="qgcHomeLongitude" required type="number" min="-180" max="180" step="any" /></label>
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
  container: station / inline-size;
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
.station button:focus-visible, .station input:focus-visible, .station select:focus-visible, .file-menu summary:focus-visible { outline: 2px solid var(--action); outline-offset: -2px; }
.station button:disabled { cursor: default; }
.station :deep(:is(button, select):disabled) { background: #1b1f23; color: #65738b; border-color: #41474d; }
.station :deep(:is(select, input, button, summary):focus-visible:not(.map-marker)) { outline: 2px solid var(--action); }
.station :deep(dialog) { box-shadow: 0 18px 48px #16254a2b; }
.station :deep(input::placeholder) { color: var(--muted); }
.station :deep(.inspector-content button:enabled:hover) { border-color: var(--action); }
.mode-switch button:not([aria-pressed='true']):hover, .file-menu summary:hover, .file-menu[open] summary, .inspector-tabs button:hover { color: var(--action); background: #453d2c; }
.station-header { display: grid; grid-template-columns: 1fr auto 1fr; gap: 15px; align-items: center; padding: 0 14px; border-bottom: 1px solid var(--line); background: #262b30; }
.station-identity, .header-file, .mode-switch, .mode-switch button, .file-menu summary { display: flex; align-items: center; gap: 9px; white-space: nowrap; }
.multi-plan-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.multi-plan-heading button {
  padding: 5px 8px;
  border: 1px solid var(--line);
  border-radius: 4px;
  background: #1b1f23;
  color: #d8dfe5;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.station-identity h1 { margin: 0; font-size: 17px; font-weight: 700; }
.station-icon { color: var(--action); display: grid; place-items: center; width: 32px; height: 32px; border-radius: 8px; background: #453d2c; }
.mode-switch { gap: 3px; border: 1px solid var(--line); background: #1b1f23; padding: 3px; border-radius: 8px; }
.mode-switch button { background: transparent; border: 0; padding: 6px 12px; border-radius: 5px; font-size: 13px; }
.mode-switch button[aria-pressed='true'] { background: var(--action); color: #102027; font-weight: 700; }
.header-file { justify-content: end; }
.station .sidebar-toggle {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-height: 32px; min-width: 34px; padding: 0 9px; border-radius: 5px;
  background: #252a2f; border: 1px solid var(--line); font-size: 13px;
}
.station .sidebar-toggle { color: var(--action); }
.sidebar-toggle:hover { border-color: #41474d; background: #453d2c; }
.station .sidebar-toggle[aria-expanded='false'] { color: #102027; background: var(--action); border-color: var(--action); }
.save-status { color: var(--muted); font-size: 12px; }
.save-error { color: #ff989e; }
.file-input { display: none; }
.file-menu { position: relative; z-index: 10; }
.file-menu summary { color: #d8dfe5; background: #1b1f23; list-style: none; min-height: 32px; padding: 0 10px; border: 1px solid var(--line); border-radius: 4px; font-size: 13px; }
.file-menu summary::-webkit-details-marker { display: none; }
.file-actions { position: absolute; right: 0; top: calc(100% + 8px); min-width: 146px; padding: 4px; display: grid; background: #252a2f; border: 1px solid #41474d; border-radius: 5px; box-shadow: 0 9px 25px #152b4529; }
.file-actions button { white-space: nowrap; text-align: left; padding: 9px 10px; border: 0; background: transparent; font-size: 13px; }
.file-actions button:hover { background: #453d2c; }
.station-body { display: grid; grid-template-columns: 76px minmax(0, 1fr) clamp(266px, 24vw, 340px); min-height: 0; }
.station-body.flight-mode { grid-template-columns: minmax(0, 1fr) clamp(278px, 25vw, 352px); }
.station-tools { color: #d8dfe5; display: flex; flex-direction: column; align-self: start; gap: 3px; padding: 6px 5px; background: #252a2f; }
.station-tools button { display: grid; place-items: center; gap: 5px; padding: 8px 0; background: transparent; border: 1px solid transparent; border-radius: 7px; font-size: 11px; }
.station-tools button:hover { background: #453d2c; }
.station-tools button[aria-pressed='true'] { color: var(--action); border-color: #41474d; background: #453d2c; }
.file-menu summary svg { color: var(--action); }
.map-column { container: planner-map / inline-size; display: grid; grid-template-rows: minmax(0, 1fr); min-width: 0; min-height: 0; overflow: hidden; }
.map-column.with-profile { grid-template-rows: minmax(0, 1fr) auto; }
.profile { display: grid; gap: 5px; padding: 10px 14px; min-width: 0; background: var(--panel); border-top: 1px solid var(--line); }
.profile-heading { display: flex; align-items: center; gap: 10px 18px; flex-wrap: wrap; color: var(--muted); font-size: 12px; }
.profile-heading span { white-space: nowrap; }
.profile-heading b { margin-left: 4px; font-variant-numeric: tabular-nums; color: var(--paper); }
.profile h2, .station-inspector h2 { margin: 0; color: var(--paper); font-size: 13px; font-weight: 700; }
.profile-values { display: flex; align-items: end; gap: 8px; min-height: 0; overflow-x: auto; padding-bottom: 2px; }
.profile-value { display: grid; justify-items: center; align-content: end; gap: 2px; min-width: 37px; color: var(--muted); font-size: 10px; white-space: nowrap; }
.profile-bar { width: 18px; height: max(3px, calc(var(--profile-height, 28px) * var(--fraction))); border-radius: 2px 2px 0 0; background: var(--action); }
.profile-values:has(.current) .profile-value:not(.current) .profile-bar { background: #acc2f2; }
.profile-value.current { color: var(--action); font-weight: 700; }
.station-inspector { container: inspector / inline-size; display: grid; grid-template-rows: 42px minmax(0, 1fr); min-height: 0; min-width: 0; background: var(--panel); overflow: hidden; }
.inspector-tabs { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); border-bottom: 1px solid var(--line); padding: 0 6px; }
.inspector-tabs button { background: transparent; color: var(--muted); border: 0; font-size: 13px; }
.inspector-tabs button span { font-size: 11px; font-variant-numeric: tabular-nums; margin-left: 2px; }
.inspector-tabs button[aria-pressed='true'] { color: var(--action); box-shadow: inset 0 -2px var(--action); font-weight: 700; }
.inspector-content { min-height: 0; overflow-y: auto; display: flex; flex-direction: column; padding: 14px; scrollbar-width: thin; }
.inspector-content > * { flex-shrink: 0; }
.plan-settings { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; padding-bottom: 13px; margin-bottom: 13px; border-bottom: 1px solid var(--line); }
.plan-title { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
.plan-title h2, .multi-plan-heading h2 { font-size: 15px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.multi-plan-heading button { flex: none; }
.device-state { display: inline-flex; align-items: center; gap: 5px; flex: none; color: var(--muted); font-size: 12px; }
.device-state::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.device-state.online { color: #66e6ac; }
.plan-summary { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0; margin: 0; padding: 9px 0; background: var(--surface); border-radius: 7px; }
.plan-summary div { min-width: 0; text-align: center; padding: 0 3px; }
.plan-summary div + div { border-left: 1px solid var(--line); }
.plan-summary dt, .plan-summary small { font-size: 11px; color: var(--muted); font-weight: 400; }
.plan-summary dd { margin: 3px 0 0; font-size: 14px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; font-weight: 650; }
.task-buttons { display: flex; gap: 6px; }
.task-buttons button, .add-point button {
  display: inline-flex; justify-content: center; align-items: center; gap: 5px; min-height: 34px;
  background: #1b1f23; font-size: 12px; color: #d8dfe5; border: 1px solid #c9d2e3; border-radius: 6px;
}
.task-buttons button { flex: 1; padding: 5px 2px; white-space: nowrap; }
.task-buttons .transfer-toggle { flex-grow: 1.15; }
.task-buttons button[aria-expanded='true'], .add-point button { background: #453d2c; border-color: #41474d; color: var(--action); }
.task-buttons .transfer-toggle { background: var(--action); color: #102027; border-color: var(--action); }
.task-buttons .transfer-toggle:hover, .task-buttons .transfer-toggle[aria-expanded='true'] { background: #195766; color: #fff; }
.task-buttons .transfer-toggle:disabled { color: #64748b; background: #eef2f8; border-color: #d5deeb; cursor: not-allowed; }
.transfer-toggle[aria-expanded='true'] svg:last-child { transform: rotate(180deg); }
.task-settings-fields { display: grid; gap: 9px; padding: 10px; border-radius: 8px; border: 1px solid #41474d; background: #1b1f23; }
.task-settings-fields input:not([type='checkbox']) { background: #1b1f23; }
.settings-line, .settings-pair label { display: grid; gap: 5px; min-width: 0; color: var(--muted); font-size: 12px; }
.inspector-content .settings-line { grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 8px; }
.settings-line input, .settings-line select, .settings-pair input { width: 100%; min-width: 0; padding: 7px 6px; border-radius: 3px; border: 1px solid #41474d; background: #1b1f23; color: var(--paper); }
.planner-vehicle { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
.planner-vehicle button { display: flex; align-items: center; gap: 5px; min-height: 32px; padding: 0 9px; border: 1px solid #41474d; border-radius: 4px; background: #453d2c; color: var(--action); font-size: 12px; white-space: nowrap; }
.settings-pair { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.return-option { display: flex; align-items: center; gap: 6px; color: var(--paper); font-size: 12px; }
.return-option input { accent-color: var(--action); margin: 0; }
.survey-hint { font-size: 12px; color: var(--action); margin: 0; }
.point-heading { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; color: var(--muted); }
.empty-points { color: var(--muted); font-size: 12px; line-height: 1.55; margin: 8px 0; }
.add-point button { padding: 5px 10px; }
.point-list { list-style: none; margin: 8px 0 0; padding: 0; display: grid; grid-auto-rows: max-content; gap: 4px; overflow-y: auto; scrollbar-width: thin; }
.point-list:has(li:nth-child(4)) { flex-shrink: 1; min-height: 110px; }
.point-list button { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 7px; width: 100%; min-height: 34px; border: 1px solid transparent; border-radius: 3px; padding: 5px 8px; background: #1b1f23; font-size: 12px; text-align: left; }
.point-list button[aria-pressed='true'] { background: #453d2c; border-color: #f2cd78; color: var(--action); }
.point-list small { color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.point-editor .point-heading h2 { color: var(--action); }
.point-editor .locate-point { display: inline-flex; align-items: center; gap: 4px; padding: 3px 6px; font-size: 12px; background: #453d2c; color: var(--action); border: 1px solid #cbd9fd; border-radius: 5px; }
.coordinates input { font-variant-numeric: tabular-nums; }
.input-issue { position: sticky; bottom: 0; margin: 6px 0 0; padding: 6px 8px; font-size: 12px; color: #ff989e; background: #fff1f2; border-radius: 5px; overflow-wrap: anywhere; }
.plan-feedback { overflow-wrap: anywhere; }
.point-editor { display: grid; gap: 9px; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line); }
.leg-hint { margin: 0; color: var(--muted); font-size: 12px; line-height: 1.45; }
.point-actions { display: flex; flex-wrap: wrap; gap: 5px; }
.point-actions button, .plan-feedback button { display: inline-flex; align-items: center; gap: 3px; border: 1px solid var(--line); border-radius: 3px; background: #1b1f23; padding: 5px 7px; font-size: 11px; }
.point-actions .remove { color: #ff989e; background: #44252a; border-color: #7f424d; }
.plan-feedback { display: grid; justify-items: start; gap: 6px; margin-top: 12px; color: var(--action); font-size: 12px; }
.plan-error { color: #ff989e; }
.qgc-dialog { color: var(--paper); background: #252a2f; border: 1px solid #41474d; border-radius: 8px; width: min(420px, calc(100vw - 26px)); padding: 18px; }
.qgc-dialog::backdrop { background: #16254457; }
.qgc-dialog form { display: grid; gap: 12px; }
.qgc-dialog h2 { margin: 0; font-size: 18px; }
.qgc-dialog select { min-width: 0; color: var(--paper); font: inherit; padding: 7px 6px; background: #1b1f23; border: 1px solid #41474d; border-radius: 3px; }
.qgc-dialog p { margin: 0; font-size: 12px; }
.qgc-actions { display: flex; justify-content: flex-end; gap: 8px; }
.qgc-actions button { color: var(--paper); background: #1b1f23; border: 1px solid #41474d; border-radius: 4px; padding: 6px 10px; }
.qgc-actions button[type='submit'] { background: var(--action); color: #102027; border-color: var(--action); }
@container inspector (max-width: 318px) {
  .inspector-content { padding: 11px; }
  .task-buttons { gap: 4px; }
  .task-buttons button { gap: 3px; }
  .transfer-toggle svg:last-child { display: none; }
  .plan-settings { gap: 8px; margin-bottom: 10px; padding-bottom: 10px; }
  .point-editor { gap: 7px; margin-top: 9px; padding-top: 9px; }
}
@container station (max-width: 960px) {
  .station-body:not(.flight-mode) {
    grid-template-columns: minmax(0, 1fr) 294px;
    grid-template-rows: auto minmax(0, 1fr);
  }
  .station-inspector { grid-area: 1 / 2 / 3 / 3; }
  .station-tools { flex-flow: row wrap; gap: 2px; padding: 5px; }
  .station-tools button { flex: 1; min-width: 48px; gap: 3px; padding: 5px 1px; }
  .station-tools button svg { width: 17px; height: 17px; }
  .station-tools span { white-space: nowrap; }
  .mode-switch button { padding-inline: 9px; gap: 5px; }
}
@container station (max-width: 725px) {
  .station-body:not(.flight-mode), .station-body.flight-mode { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto; gap: 8px; }
  .station-inspector { grid-area: auto; }
  .map-column { height: clamp(310px, 44dvh, 415px); }
  .map-column.has-route.with-profile { min-height: 350px; }
  .station-body :deep(.flight-status) { height: auto; }
  .station-header { gap: 7px; padding-inline: 9px; }
  .station-icon { display: none; }
  .station-identity h1 { font-size: 15px; }
  .save-status:not(.save-error) { display: none; }
  .station-tools button { display: flex; justify-content: center; align-items: center; padding: 6px 2px; min-width: 56px; }
  .station-tools button:has(.lucide-scan-line) { flex-grow: 1.25; }
  .station-inspector { grid-template-rows: 37px auto; }
  .point-list { max-height: 224px; }
  .plan-settings { gap: 8px; }
  .profile { padding: 7px 10px; }
}
@container station (max-width: 540px) {
  .station-header { grid-template-columns: 1fr auto; grid-template-rows: auto auto; padding: 5px 8px; }
  .mode-switch { grid-row: 2; grid-column: 1 / -1; justify-self: stretch; }
  .mode-switch button { flex: 1; padding: 6px 1px; justify-content: center; font-size: 12px; }
  .station-tools button { flex-basis: 22%; }
  .profile-heading { gap: 4px 8px; font-size: 11px; }
  .profile h2 { font-size: 12px; }
  .profile-heading b { margin-left: 0; }
}
@media (max-width: 940px) {
  .station { grid-template-rows: auto minmax(0, 1fr); }
  .station-header { min-height: 50px; }
}
/* A stacked inspector should grow with the form instead of adding a second scroll area. */
.ground-station-shell :deep(.console-workspace) { min-width: 0; container: station-workspace / inline-size; }
@container station-workspace (max-width: 725px) {
  .station { height: auto; min-height: 0; grid-template-rows: auto auto; gap: 8px; }
  .station-header { min-height: 50px; }
}
@media (max-width: 760px) {
  .ground-station-shell :deep(.console-navigation) { grid-template-columns: minmax(0, 1fr); width: 100%; }
  .ground-station-shell :deep(.console-sidebar) { height: 100dvh; overflow-y: auto; }
}
@container station (max-width: 900px) {
  .save-status:not(.save-error) { display: none; }
}
@container station (max-width: 760px) {
  .station .sidebar-toggle { padding-inline: 7px; }
  .sidebar-toggle span { display: none; }
  .header-file { gap: 5px; }
  .save-error { white-space: normal; font-size: 11px; }
}

/* Keep the map and panels mounted when switching to the full map. */
.station.map-expanded { height: calc(100dvh - 30px); min-height: 380px; grid-template-rows: auto minmax(0, 1fr); }
.map-expanded .station-header { min-height: 54px; }
.map-expanded .station-body, .map-expanded .map-column {
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
}
.map-expanded .station-body { position: relative; }
.map-expanded .map-column { height: auto; min-height: 0; }
.map-expanded .station-tools {
  position: absolute; z-index: 4; left: 12px; top: 50%; transform: translateY(-50%);
  flex-flow: column nowrap; gap: 3px; padding: 4px; max-height: calc(100% - 168px);
  overflow-y: auto; scrollbar-width: thin;
}
.map-expanded .station-tools button { flex: none; display: grid; place-items: center; min-width: 0; width: 35px; height: 35px; padding: 0; }
.map-expanded .station-tools button svg { width: 18px; height: 18px; }
.map-expanded .station-tools button span { display: none; }
@media (max-width: 940px) {
  .map-expanded .station-header { min-height: 50px; }
}
@media (max-width: 510px) {
  .station.map-expanded { height: calc(100dvh - 16px); }
}
@media (max-height: 660px) {
  .station:not(.map-expanded) { gap: 8px; }
  @container station-workspace (min-width: 726px) {
    .station, .station.map-expanded { grid-template-rows: 46px minmax(0, 1fr); }
  }
  @container station (min-width: 726px) {
    .station-header, .map-expanded .station-header { min-height: 46px; }
    .station-body { gap: 8px; }
    .station-inspector { grid-template-rows: 34px minmax(0, 1fr); }
    .inspector-content { padding: 8px 10px; }
    .plan-settings { gap: 5px; padding-bottom: 6px; margin-bottom: 6px; }
    .plan-summary { padding: 4px 0; grid-template-columns: 1fr 1.1fr 1.1fr; }
    .plan-summary div { display: flex; gap: 3px; align-items: baseline; justify-content: center; flex-wrap: wrap; }
    .plan-summary dd { font-size: 12px; margin: 0; }
    .task-buttons button, .planner-vehicle button, .settings-line select { min-height: 30px; }
    .point-list { margin-top: 5px; gap: 3px; }
    .point-list:has(li:nth-child(3)) { flex-shrink: 1; min-height: 63px; }
    .point-list button { min-height: 30px; padding: 4px 6px; }
    .point-editor { gap: 5px; margin-top: 6px; padding-top: 5px; }
    .point-editor .settings-pair label { gap: 2px; }
    .inspector-content :is(input[type='number'], select) { padding: 5px; font-size: 12px; }
    .profile { padding: 6px 12px; gap: 3px; --profile-height: 18px; }
  }
}
</style>
