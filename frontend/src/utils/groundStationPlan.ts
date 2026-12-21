import { maxMercatorLatitude } from '@/components/groundstation/mapProjection'

// Bounds for editable planning fields. Vehicle-specific limits apply only at dispatch.
export const PLAN_LIMITS = {
  maxLatitude: maxMercatorLatitude,
  minSpeedMps: 0.1, maxSpeedMps: 150,
  minDefaultAltitudeM: 0, maxDefaultAltitudeM: 3000,
  minAltitudeM: -1000, maxAltitudeM: 30000,
} as const

export interface PlanCoordinate {
  lat: number
  lon: number
}

export interface PlanPoint extends PlanCoordinate {
  id: string
  altitudeM: number
}

type QgcParameters = [number | null, number | null, number | null, number | null]

export interface PlanItem extends PlanPoint {
  kind: 'waypoint' | 'takeoff' | 'roi'
  qgcParameters?: QgcParameters
}

export interface QgcExportProfile {
  firmwareType: number
  vehicleType: number
  /** Latitude, longitude, and mean sea level altitude in meters. */
  plannedHomePosition: [number, number, number]
}

interface QgcSource extends QgcExportProfile {
  groundStation: string
  cruiseSpeedMps: number
  hoverSpeedMps: number
  globalPlanAltitudeMode?: number
}

export interface GroundPlan {
  name: string
  altitudeM: number
  speedMps: number
  items: PlanItem[]
  fence: PlanPoint[]
  rally: PlanPoint[]
  returnToLaunch: boolean
  qgcSource?: QgcSource
}

const FILE_FORMAT = 'uav-usv-ground-plan'
const VERSION = 1
export const GROUND_PLAN_STORAGE_KEY = 'uav-usv.ground-station.plan.v1'
const POINT_FIELDS = ['id', 'lat', 'lon', 'altitudeM']
const QGC_COMMANDS: Record<PlanItem['kind'], number> = { waypoint: 16, takeoff: 22, roi: 195 }
const QGC_KINDS = new Map<number, PlanItem['kind']>([
  [QGC_COMMANDS.waypoint, 'waypoint'], [QGC_COMMANDS.takeoff, 'takeoff'], [QGC_COMMANDS.roi, 'roi'],
])
const QGC_RELATIVE_FRAME = 3
const QGC_RELATIVE_ALTITUDE_MODE = 1
const HOVER_SPEED_VEHICLES = new Set([2, 3, 4, 13, 14, 15, 29, 35, 43])
let fallbackPointId = 0

export function createGroundPlan(): GroundPlan {
  return { name: '新建规划', altitudeM: 50, speedMps: 5, items: [], fence: [], rally: [], returnToLaunch: false }
}

export function createPlanPoint(coordinate: PlanCoordinate, altitudeM: number): PlanPoint {
  const id = globalThis.crypto?.randomUUID?.() ?? `point-${Date.now()}-${++fallbackPointId}`
  return readPoint({ ...coordinate, altitudeM, id }, '规划点')
}

type Fields = Record<string, unknown>

function object(value: unknown, label: string, allowed: string[]): Fields {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label}应为对象。`)
  }
  const fields = value as Fields
  const unsupported = Object.keys(fields).find((key) => !allowed.includes(key))
  if (unsupported) throw new Error(`${label}含当前不支持的字段：${unsupported}。`)
  return fields
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || value.length > 2048) throw new Error(`${label}应为不超过 2048 项的数组。`)
  return value
}

function number(value: unknown, label: string, min = -Infinity, max = Infinity): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${label}超出有效数值范围。`)
  }
  return value
}

function integer(value: unknown, label: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const result = number(value, label, min, max)
  if (!Number.isInteger(result)) throw new Error(`${label}应为整数。`)
  return result
}

function positive(value: unknown, label: string): number {
  const result = number(value, label)
  if (result <= 0) throw new Error(`${label}必须大于 0。`)
  return result
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 128) {
    throw new Error(`${label}应为 1 至 128 个字符。`)
  }
  return value
}

function readPoint(fields: Fields, label: string): PlanPoint {
  return {
    id: text(fields.id, `${label}编号`),
    lat: number(fields.lat, `${label}纬度`, -90, 90),
    lon: number(fields.lon, `${label}经度`, -180, 180),
    altitudeM: number(fields.altitudeM, `${label}高度`),
  }
}

function coordinates(value: unknown, label: string, length: 2 | 3): unknown[] {
  const coordinates = array(value, label)
  if (coordinates.length !== length) throw new Error(`${label}应包含 ${length} 项。`)
  return coordinates
}

function readHome(value: unknown): [number, number, number] {
  const [lat, lon, alt] = coordinates(value, 'QGC 规划起飞位置', 3)
  const point = readPoint({ id: 'home', lat, lon, altitudeM: alt }, 'QGC 规划起飞位置')
  return [point.lat, point.lon, point.altitudeM]
}

function readQgcParameters(value: unknown, label: string): QgcParameters {
  const values = array(value, label)
  if (values.length !== 4) throw new Error(`${label}应包含 4 项。`)
  return values.map((item) => item === null ? null : number(item, label)) as QgcParameters
}

function readQgcProfile(data: Fields): QgcExportProfile {
  return {
    firmwareType: integer(data.firmwareType, 'QGC 固件类型', 0, 255),
    vehicleType: integer(data.vehicleType, 'QGC 载具类型', 0, 255),
    plannedHomePosition: readHome(data.plannedHomePosition),
  }
}

function readQgcSource(value: unknown): QgcSource {
  const data = object(value, 'QGC 来源信息', [
    'groundStation', 'firmwareType', 'vehicleType', 'cruiseSpeedMps', 'hoverSpeedMps',
    'plannedHomePosition', 'globalPlanAltitudeMode',
  ])
  return {
    ...readQgcProfile(data),
    groundStation: text(data.groundStation, 'QGC 地面站名称'),
    cruiseSpeedMps: number(data.cruiseSpeedMps, 'QGC 巡航速度', 0),
    hoverSpeedMps: number(data.hoverSpeedMps, 'QGC 旋翼速度', 0),
    ...(data.globalPlanAltitudeMode === undefined ? {} : {
      globalPlanAltitudeMode: integer(data.globalPlanAltitudeMode, 'QGC 全局高度模式', 0, 5),
    }),
  }
}

function readLocalPlan(value: unknown): GroundPlan {
  const data = object(value, '平台规划', [
    'name', 'altitudeM', 'speedMps', 'items', 'fence', 'rally', 'returnToLaunch', 'qgcSource',
  ])
  if (data.returnToLaunch !== undefined && typeof data.returnToLaunch !== 'boolean') {
    throw new Error('返航设置应为布尔值。')
  }
  const items = array(data.items, '任务项').map((item, index): PlanItem => {
    const label = `任务项 ${index + 1}`
    const fields = object(item, label, [...POINT_FIELDS, 'kind', 'qgcParameters'])
    const kind = fields.kind
    if (kind !== 'waypoint' && kind !== 'takeoff' && kind !== 'roi') throw new Error(`${label}类型不受支持。`)
    return {
      ...readPoint(fields, label), kind,
      ...(fields.qgcParameters === undefined ? {} : { qgcParameters: readQgcParameters(fields.qgcParameters, label) }),
    }
  })
  function readPoints(value: unknown, listLabel: string): PlanPoint[] {
    return array(value, listLabel).map((point, index) => {
      const label = `${listLabel} ${index + 1}`
      return readPoint(object(point, label, POINT_FIELDS), label)
    })
  }
  const fence = readPoints(data.fence, '围栏顶点')
  const rally = readPoints(data.rally, '集结点')
  const ids = [...items, ...fence, ...rally].map((point) => point.id)
  if (new Set(ids).size !== ids.length) throw new Error('规划点编号重复。')
  return {
    name: text(data.name, '规划名称'), altitudeM: number(data.altitudeM, '默认高度'),
    speedMps: positive(data.speedMps, '规划速度'), items, fence, rally,
    returnToLaunch: data.returnToLaunch ?? false,
    ...(data.qgcSource === undefined ? {} : { qgcSource: readQgcSource(data.qgcSource) }),
  }
}

function qgcPlanningSpeed(source: QgcSource): number {
  return HOVER_SPEED_VEHICLES.has(source.vehicleType)
    ? source.hoverSpeedMps || source.cruiseSpeedMps
    : source.cruiseSpeedMps || source.hoverSpeedMps
}

// QGC 4.x Plan v1 and Mission v2. Keep format settings in platform JSON for re-export.
function readQgcPlan(value: unknown): GroundPlan {
  const root = object(value, 'QGC 规划文件', ['fileType', 'version', 'groundStation', 'mission', 'geoFence', 'rallyPoints'])
  if (root.version !== 1) throw new Error('仅支持 QGC Plan v1。')
  const mission = object(root.mission, 'QGC 任务', [
    'version', 'items', 'cruiseSpeed', 'hoverSpeed', 'plannedHomePosition', 'firmwareType',
    'vehicleType', 'globalPlanAltitudeMode',
  ])
  if (mission.version !== 2) throw new Error('仅支持 QGC Mission v2。')
  const qgcSource = readQgcSource({
    groundStation: root.groundStation, firmwareType: mission.firmwareType, vehicleType: mission.vehicleType,
    cruiseSpeedMps: mission.cruiseSpeed, hoverSpeedMps: mission.hoverSpeed,
    plannedHomePosition: mission.plannedHomePosition, globalPlanAltitudeMode: mission.globalPlanAltitudeMode,
  })
  const items = array(mission.items, 'QGC 任务项').map((value, index): PlanItem => {
    const label = `QGC 任务项 ${index + 1}`
    const item = object(value, label, ['type', 'command', 'frame', 'params', 'autoContinue', 'doJumpId', 'Altitude', 'AltitudeMode', 'AMSLAltAboveTerrain'])
    const kind = QGC_KINDS.get(integer(item.command, `${label}指令编号`))
    if (item.type !== 'SimpleItem' || !kind) throw new Error(`${label}的指令尚不受支持。`)
    // QGC 4.3's guide gives an older example with AltitudeMode 0. The
    // MAVLink frame is decisive and QGC 4.3 source writes 1 for relative mode.
    const mode = item.AltitudeMode
    if (item.frame !== QGC_RELATIVE_FRAME || item.autoContinue !== true
      || (mode !== undefined && mode !== 0 && mode !== QGC_RELATIVE_ALTITUDE_MODE)) {
      throw new Error(`${label}仅支持相对起飞点高度和自动继续。`)
    }
    if (item.AMSLAltAboveTerrain != null) throw new Error(`${label}使用了当前不支持的地形高度。`)
    const params = array(item.params, `${label}参数`)
    if (params.length !== 7) throw new Error(`${label}参数应包含 7 项。`)
    if (item.Altitude !== undefined && item.Altitude !== params[6]) {
      throw new Error(`${label}的高度字段不一致。`)
    }
    return {
      ...readPoint({ id: `qgc-item-${integer(item.doJumpId, `${label}编号`, 1)}`, lat: params[4], lon: params[5], altitudeM: params[6] }, label),
      kind, qgcParameters: readQgcParameters(params.slice(0, 4), label),
    }
  })
  const defaults = createGroundPlan()
  const firstAltitude = items.find(item => item.kind !== 'roi')?.altitudeM ?? defaults.altitudeM
  return readLocalPlan({
    ...defaults, name: '导入 QGC 规划', items,
    // QGC stores point altitudes only. Never clamp a point to the new-point default range.
    altitudeM: firstAltitude >= PLAN_LIMITS.minDefaultAltitudeM && firstAltitude <= PLAN_LIMITS.maxDefaultAltitudeM
      ? firstAltitude : defaults.altitudeM,
    speedMps: qgcPlanningSpeed(qgcSource),
    fence: readQgcFence(root.geoFence), rally: readQgcRally(root.rallyPoints), qgcSource,
  })
}

function readQgcFence(value: unknown): PlanPoint[] {
  if (value === undefined) return []
  const data = object(value, 'QGC 围栏', ['version', 'circles', 'polygons'])
  const polygons = array(data.polygons, 'QGC 多边形围栏')
  if (data.version !== 2 || array(data.circles, 'QGC 圆形围栏').length || polygons.length > 1) {
    throw new Error('当前只能导入一个 QGC v2 多边形围栏。')
  }
  if (!polygons.length) return []
  const polygon = object(polygons[0], 'QGC 多边形围栏', ['version', 'inclusion', 'polygon'])
  if (polygon.version !== 1 || polygon.inclusion !== true) {
    throw new Error('当前只支持 QGC v1 包含型多边形围栏。')
  }
  const points = array(polygon.polygon, 'QGC 围栏顶点')
  if (points.length < 3) throw new Error('QGC 围栏至少需要 3 个顶点。')
  return points.map((value, index) => {
    const [lat, lon] = coordinates(value, 'QGC 围栏顶点', 2)
    return readPoint({ id: `qgc-fence-${index + 1}`, lat, lon, altitudeM: 0 }, 'QGC 围栏顶点')
  })
}

function readQgcRally(value: unknown): PlanPoint[] {
  if (value === undefined) return []
  const data = object(value, 'QGC 集结点', ['version', 'points'])
  if (data.version !== 2) throw new Error('当前只支持 QGC v2 相对高度集结点。')
  return array(data.points, 'QGC 集结点').map((value, index) => {
    const [lat, lon, altitudeM] = coordinates(value, 'QGC 集结点', 3)
    return readPoint({ id: `qgc-rally-${index + 1}`, lat, lon, altitudeM }, 'QGC 集结点')
  })
}

export function parseGroundPlan(source: string): GroundPlan {
  if (source.length > 4 * 1024 * 1024) throw new Error('规划文件过大。')
  let value: unknown
  try { value = JSON.parse(source.replace(/^\uFEFF/, '')) as unknown }
  catch { throw new Error('规划文件不是有效的 JSON。') }
  if (value && typeof value === 'object' && 'fileType' in value && value.fileType === 'Plan') return readQgcPlan(value)
  const envelope = object(value, '规划文件', ['format', 'version', 'plan'])
  if (envelope.format !== FILE_FORMAT || envelope.version !== VERSION) {
    throw new Error('无法识别规划文件格式或版本。')
  }
  return readLocalPlan(envelope.plan)
}

// Apply editor limits only to incoming files. Existing local snapshots must remain readable.
export function parseGroundPlanImport(source: string): GroundPlan {
  const plan = parseGroundPlan(source)
  const limits = PLAN_LIMITS
  // A draft may omit takeoff, but its route cannot contain a second launch.
  const route = plan.items.filter(point => point.kind !== 'roi')
  if (route.some((point, index) => index > 0 && point.kind === 'takeoff')) {
    throw new Error('起飞点只能设置一次，并且必须位于第一个航点之前。')
  }
  number(plan.speedMps, '巡航速度 (m/s)', limits.minSpeedMps, limits.maxSpeedMps)
  number(plan.altitudeM, '默认高度 (m)', limits.minDefaultAltitudeM, limits.maxDefaultAltitudeM)
  for (const [label, points] of [['任务项', plan.items], ['围栏顶点', plan.fence], ['集结点', plan.rally]] as const) {
    points.forEach((point, i) => {
      number(point.lat, `${label} ${i + 1} 的地图纬度`, -limits.maxLatitude, limits.maxLatitude)
      number(point.altitudeM, `${label} ${i + 1} 的高度 (m)`, limits.minAltitudeM, limits.maxAltitudeM)
    })
  }
  return plan
}

export function serializeGroundPlan(plan: GroundPlan): string {
  return `${JSON.stringify({ format: FILE_FORMAT, version: VERSION, plan: readLocalPlan(plan) }, null, 2)}\n`
}

function cross(a: PlanCoordinate, b: PlanCoordinate, c: PlanCoordinate): number {
  return (b.lon - a.lon) * (c.lat - a.lat) - (b.lat - a.lat) * (c.lon - a.lon)
}

function onSegment(a: PlanCoordinate, b: PlanCoordinate, c: PlanCoordinate): boolean {
  return c.lat >= Math.min(a.lat, b.lat) && c.lat <= Math.max(a.lat, b.lat)
    && c.lon >= Math.min(a.lon, b.lon) && c.lon <= Math.max(a.lon, b.lon)
}

function segmentsIntersect(a: PlanCoordinate, b: PlanCoordinate, c: PlanCoordinate, d: PlanCoordinate): boolean {
  const abc = Math.sign(cross(a, b, c))
  const abd = Math.sign(cross(a, b, d))
  const cda = Math.sign(cross(c, d, a))
  const cdb = Math.sign(cross(c, d, b))
  return (abc * abd < 0 && cda * cdb < 0)
    || (abc === 0 && onSegment(a, b, c)) || (abd === 0 && onSegment(a, b, d))
    || (cda === 0 && onSegment(c, d, a)) || (cdb === 0 && onSegment(c, d, b))
}

function writeQgcFence(points: PlanPoint[]): Array<{ version: 1; inclusion: true; polygon: number[][] }> {
  if (!points.length) return []
  if (points.length < 3 || new Set(points.map(({ lat, lon }) => `${lat},${lon}`)).size !== points.length) {
    throw new Error('QGC 围栏需至少 3 个不同的顶点，并且不能有重复顶点。')
  }
  if (points.some((point) => point.altitudeM !== 0)) throw new Error('QGC 多边形围栏无法保存顶点高度。')
  const longitudes = points.map(({ lon }) => lon)
  if (Math.max(...longitudes) - Math.min(...longitudes) >= 180) {
    throw new Error('当前 QGC 导出不支持跨日界线或跨度过大的围栏。')
  }
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 2; j < points.length; j++) {
      if (i === 0 && j === points.length - 1) continue
      if (segmentsIntersect(points[i]!, points[i + 1]!, points[j]!, points[(j + 1) % points.length]!)) {
        throw new Error('QGC 围栏边界不能自相交。')
      }
    }
  }
  const [first, ...rest] = points
  const signedArea = rest.slice(1).reduce((area, point, index) => area + cross(first!, rest[index]!, point), 0)
  if (signedArea === 0) throw new Error('QGC 围栏应包围有效面积。')
  // QGC specifies clockwise vertex order and closes the polygon implicitly.
  const clockwise = signedArea < 0 ? points : [first!, ...rest.reverse()]
  return [{ version: 1, inclusion: true, polygon: clockwise.map(({ lat, lon }) => [lat, lon]) }]
}

// QGC requires explicit vehicle types and a planned home with AMSL altitude.
// Speeds in a QGC plan describe planning estimates, not a change-speed command.
export function serializeQgcGroundPlan(plan: GroundPlan, profile?: QgcExportProfile): string {
  const draft = readLocalPlan(plan)
  if (draft.returnToLaunch) {
    throw new Error('无法把“返回航线起点”准确转换为 QGC 返航指令。请使用平台规划格式保存。')
  }
  if (!draft.items.some((point) => point.kind !== 'roi')) throw new Error('导出 QGC 文件前请至少添加一个航点或起飞点。')
  const source = draft.qgcSource
  const target = profile === undefined ? source : readQgcProfile(object(profile, 'QGC 导出配置', [
    'firmwareType', 'vehicleType', 'plannedHomePosition',
  ]))
  if (!target) throw new Error('请先为 QGC 导出选择固件、载具及规划起飞位置。')
  if (source && (source.firmwareType !== target.firmwareType || source.vehicleType !== target.vehicleType)) {
    throw new Error('当前 QGC 导出不支持转换来源文件的固件或载具类型。')
  }
  let cruiseSpeed = source?.cruiseSpeedMps ?? draft.speedMps
  let hoverSpeed = source?.hoverSpeedMps ?? draft.speedMps
  if (source && draft.speedMps !== qgcPlanningSpeed(source)) {
    if (HOVER_SPEED_VEHICLES.has(target.vehicleType)) hoverSpeed = draft.speedMps
    else cruiseSpeed = draft.speedMps
  }
  const result = {
    fileType: 'Plan', version: 1, groundStation: source?.groundStation ?? 'UAV-USV',
    mission: {
      version: 2,
      firmwareType: target.firmwareType, vehicleType: target.vehicleType,
      plannedHomePosition: target.plannedHomePosition,
      cruiseSpeed, hoverSpeed,
      globalPlanAltitudeMode: source ? source.globalPlanAltitudeMode : QGC_RELATIVE_ALTITUDE_MODE,
      items: draft.items.map((item, index) => ({
        type: 'SimpleItem', command: QGC_COMMANDS[item.kind], doJumpId: index + 1,
        autoContinue: true, frame: QGC_RELATIVE_FRAME,
        Altitude: item.altitudeM, AltitudeMode: QGC_RELATIVE_ALTITUDE_MODE, AMSLAltAboveTerrain: null,
        params: [...(item.qgcParameters ?? (item.kind === 'roi' ? [0, null, null, null] : [0, 0, 0, null])),
          item.lat, item.lon, item.altitudeM],
      })),
    },
    geoFence: { version: 2, circles: [], polygons: writeQgcFence(draft.fence) },
    rallyPoints: { version: 2, points: draft.rally.map(({ lat, lon, altitudeM }) => [lat, lon, altitudeM]) },
  }
  return `${JSON.stringify(result, null, 2)}\n`
}

const EARTH_RADIUS_M = 6371008.8
const RADIANS_PER_DEGREE = Math.PI / 180

export function groundPlanDistanceM(from: PlanCoordinate, to: PlanCoordinate): number {
  const radians = RADIANS_PER_DEGREE
  const deltaLat = (to.lat - from.lat) * radians
  const deltaLon = (to.lon - from.lon) * radians
  const a = Math.sin(deltaLat / 2) ** 2 + Math.cos(from.lat * radians) * Math.cos(to.lat * radians) * Math.sin(deltaLon / 2) ** 2
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(Math.min(1, Math.max(0, a))))
}

/** Move the destination along the original initial bearing for a requested surface distance. */
export function resizeGroundPlanLeg(from: PlanCoordinate, to: PlanCoordinate, distanceM: number): PlanCoordinate | null {
  if (!Number.isFinite(distanceM) || distanceM <= 0 || distanceM >= Math.PI * EARTH_RADIUS_M) return null

  const originLat = from.lat * RADIANS_PER_DEGREE
  const targetLat = to.lat * RADIANS_PER_DEGREE
  const deltaLon = (to.lon - from.lon) * RADIANS_PER_DEGREE
  const east = Math.sin(deltaLon) * Math.cos(targetLat)
  const north = Math.cos(originLat) * Math.sin(targetLat)
    - Math.sin(originLat) * Math.cos(targetLat) * Math.cos(deltaLon)
  if (Math.hypot(east, north) <= 8 * Number.EPSILON) return null

  const heading = Math.atan2(east, north)
  const arc = distanceM / EARTH_RADIUS_M
  const sineLat = Math.sin(originLat) * Math.cos(arc) + Math.cos(originLat) * Math.sin(arc) * Math.cos(heading)
  const lat = Math.asin(Math.max(-1, Math.min(1, sineLat)))
  const lonOffset = Math.atan2(
    Math.sin(heading) * Math.sin(arc) * Math.cos(originLat),
    Math.cos(arc) - Math.sin(originLat) * Math.sin(lat),
  ) / RADIANS_PER_DEGREE
  return { lat: lat / RADIANS_PER_DEGREE, lon: ((from.lon + lonOffset + 540) % 360) - 180 }
}

export function summarizeGroundPlan(plan: GroundPlan) {
  const route = plan.items.filter((item) => item.kind !== 'roi')
  const pathDistanceM = route.slice(1).reduce((meters, point, index) => meters + groundPlanDistanceM(route[index]!, point), 0)
  const returnDistanceM = plan.returnToLaunch && route.length >= 2
    ? groundPlanDistanceM(route[route.length - 1]!, route[0]!) : 0
  const distanceM = pathDistanceM + returnDistanceM
  return {
    waypointCount: route.filter((point) => point.kind === 'waypoint').length,
    routePointCount: route.length, distanceM, returnDistanceM,
    estimatedSeconds: Number.isFinite(plan.speedMps) && plan.speedMps > 0 ? distanceM / plan.speedMps : 0,
  }
}

export function loadGroundPlan(storage?: Pick<Storage, 'getItem'>): GroundPlan | null {
  try {
    const value = (storage ?? globalThis.localStorage).getItem(GROUND_PLAN_STORAGE_KEY)
    return value === null ? null : parseGroundPlan(value)
  } catch { return null }
}

export function saveGroundPlan(plan: GroundPlan, storage?: Pick<Storage, 'setItem'>): boolean {
  try {
    (storage ?? globalThis.localStorage).setItem(GROUND_PLAN_STORAGE_KEY, serializeGroundPlan(plan))
    return true
  } catch { return false }
}
