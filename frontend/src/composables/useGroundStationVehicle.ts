import { computed, onBeforeUnmount, onMounted, ref, watch, type InjectionKey } from 'vue'

import { isRealtimeEnvelopeApplicable, poseBatchTimestampMs } from '@/services/realtimeTrajectoryAdapter'
import { fetchGroundStation, type GroundDevice, type GroundSnapshot } from '@/api/groundStation'
import { localEdition } from '@/portable/edition'
import { useAuthStore } from '@/stores/auth'
import { useMonitoringStore } from '@/stores/monitoring'
import { normalizePlatformDeviceCode, usePlatformWaypointStore } from '@/stores/platformWaypoint'
import { useRealMissionRuntimeStore } from '@/stores/realMissionRuntime'
import { useRealtimeStore } from '@/stores/realtime'
import type { MapCoordinate } from '@/types/groundStationMap'
import type { RuntimeNode } from '@/types/monitoring'

const POSE_TTL_MS = 3_000
const NODE_TELEMETRY_TTL_MS = 15_000

export function freshNodeTelemetry(node: RuntimeNode | undefined, now: number) {
  if (node?.status !== 'ONLINE' || node.telemetryStale !== false || !node.telemetryAt) return false
  const age = now - Date.parse(node.telemetryAt)
  return age >= 0 && age <= NODE_TELEMETRY_TTL_MS
}

export function isSimulationSource(source?: string | null) {
  // RuntimeStateService assigns ROS_WEBSOCKET to its Gazebo poses.
  return /^(?:ROS_WEBSOCKET)$|(?:^|[._:/-])(?:gazebo|unity|sim|simulation|simulator|simulated|demo|mock|sitl)(?:$|[._:/-])/i.test(source ?? '')
}

export function groundTelemetryOnline(device: GroundDevice, receivedAt: number, now: number) {
  const elapsed = now - receivedAt
  const age = device.heartbeatAgeMs
  return device.online === true && elapsed >= 0 && elapsed <= 5_000
    && typeof age === 'number' && age >= 0 && age + elapsed <= 5_000
}

export function groundPositionFresh(device: GroundDevice, receivedAt: number, now: number) {
  return groundTelemetryOnline(device, receivedAt, now) && device.positionValid
    && typeof device.positionAgeMs === 'number' && device.positionAgeMs >= 0
    && device.positionAgeMs + now - receivedAt <= 5_000
}

function mapCoordinate(lat?: number | null, lon?: number | null): MapCoordinate | null {
  if (typeof lat !== 'number' || typeof lon !== 'number'
    || !Number.isFinite(lat) || !Number.isFinite(lon)
    || Math.abs(lat) > 85.05112878 || Math.abs(lon) > 180) return null
  return { lat, lon }
}

export function useGroundStationVehicle() {
  const auth = useAuthStore()
  const monitoring = useMonitoringStore()
  const realtime = useRealtimeStore()
  const mission = useRealMissionRuntimeStore()
  const waypoint = usePlatformWaypointStore()
  const clock = ref(Date.now())
  const track = ref<MapCoordinate[]>([])
  const adapterSnapshot = ref<GroundSnapshot>()
  const adapterCheckedAt = ref(0)
  const adapterError = ref('')
  const adapterLoading = ref(false)
  let mounted = false
  let unsubscribe: (() => void) | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let adapterTimer: ReturnType<typeof setInterval> | undefined

  const adapterOnline = computed(() => !localEdition && adapterSnapshot.value?.enabled !== false
    && adapterSnapshot.value?.adapterOnline === true
    && clock.value - adapterCheckedAt.value >= 0 && clock.value - adapterCheckedAt.value <= 5_000)

  async function refreshAdapter() {
    if (localEdition || adapterLoading.value) return
    adapterLoading.value = true
    const startedAt = Date.now()
    try {
      const next = await fetchGroundStation()
      if (!mounted) return
      if (!Array.isArray(next?.devices) || !next.devices.every(device => device
        && typeof device.deviceCode === 'string' && device.deviceCode.trim()
        && (device.type === 'UAV' || device.type === 'USV'))) throw new Error('无效设备快照')
      adapterCheckedAt.value = startedAt
      clock.value = Date.now()
      adapterSnapshot.value = next
      adapterError.value = ''
    } catch {
      if (mounted) {
        adapterSnapshot.value = undefined
        adapterError.value = '本机遥测适配器暂不可用，正在重试。'
      }
    } finally { adapterLoading.value = false }
  }

  function matchingAdapter(node: RuntimeNode) {
    const matches = adapterSnapshot.value?.devices.filter(device => typeof device.deviceCode === 'string'
      && normalizePlatformDeviceCode(device.deviceCode) === normalizePlatformDeviceCode(node.code)
      && device.type === node.type) ?? []
    return matches.length === 1 ? matches[0] : undefined
  }
  const devices = computed(() => localEdition ? [] : monitoring.nodes.filter(node => node.type === 'UAV' || node.type === 'USV').map(node => {
    const device = matchingAdapter(node)
    if (!device) return node
    const online = adapterOnline.value && groundTelemetryOnline(device, adapterCheckedAt.value, clock.value)
    const valid = online && groundPositionFresh(device, adapterCheckedAt.value, clock.value)
    return { ...node, status: online ? 'ONLINE' as const : 'OFFLINE' as const,
      name: device.displayName || node.name,
      latitude: valid ? device.latitude ?? null : null, longitude: valid ? device.longitude ?? null : null,
      batteryLevel: online ? device.batteryPercent ?? null : null,
      linkQualityPercent: null,
      telemetrySource: 'MAVLink',
      telemetryAt: online ? new Date(adapterCheckedAt.value - (device.heartbeatAgeMs ?? 0)).toISOString() : null,
      telemetryStale: !online,
    }
  }))
  const selectedDeviceCode = computed({
    get: () => waypoint.selectedDeviceCode,
    set: waypoint.setSelectedDeviceCode,
  })
  const selected = computed(() => {
    const matches = devices.value.filter(node => normalizePlatformDeviceCode(node.code) === selectedDeviceCode.value)
    return matches.length === 1 ? matches[0] : undefined
  })
  const connected = computed(() => !localEdition && (adapterOnline.value || realtime.connected))
  const adapterDevice = computed(() => {
    if (!adapterOnline.value || !selected.value) return undefined
    const device = matchingAdapter(selected.value)
    return device && groundTelemetryOnline(device, adapterCheckedAt.value, clock.value) ? device : undefined
  })
  // Both read actions use the same decision. A legacy snapshot can omit the
  // platform flag, but the selected device must explicitly allow reads.
  const readUnavailable = computed(() => {
    if (localEdition) return '连接平台后可读取飞控。'
    if (!selectedDeviceCode.value) return '请先选择已接入的设备。'
    if (!selected.value) return '设备缺失或编号重复。'
    if (auth.user?.role !== 'ADMIN') return '飞控回读需要管理员权限。'
    if (adapterSnapshot.value?.enabled === false) return '遥测适配器未启用。'
    if (!adapterOnline.value) return '回读适配器未连接。'
    if (adapterSnapshot.value?.missionReadEnabled === false) return '飞控回读未启用。'
    if (selected.value.status === 'OFFLINE') return '设备离线或心跳已过期。'
    if (!adapterDevice.value) return '等待所选设备接入回读适配器。'
    return adapterDevice.value.missionReadEnabled === true ? '' : '当前设备未开放飞控回读。'
  })
  const deviceOnline = computed(() => selected.value?.status === 'ONLINE')
  const telemetryFresh = computed(() => freshNodeTelemetry(selected.value, clock.value))
  const sample = computed(() => {
    const batch = realtime.poseBatch
    if (adapterDevice.value || !deviceOnline.value || !realtime.connected || !batch
      || !Array.isArray(batch.payload?.vehicles)
      || !isRealtimeEnvelopeApplicable(batch, {
        missionId: mission.currentMissionId,
        runId: mission.currentRunId,
      }, 'OBSERVATION')) return undefined
    const timestamp = poseBatchTimestampMs(batch)
    const age = clock.value - timestamp
    if (timestamp <= 0 || age < -1_000 || age > POSE_TTL_MS) return undefined
    const matches = batch.payload.vehicles.filter(pose => typeof pose?.deviceCode === 'string'
      && normalizePlatformDeviceCode(pose.deviceCode) === selectedDeviceCode.value)
    const vehicle = matches.length === 1 ? matches[0] : undefined
    if (!vehicle || vehicle.fresh === false || vehicle.positionValid === false) return undefined
    if ([batch.payload.staleDeviceCodes, batch.payload.missingDeviceCodes].some(codes =>
      codes?.some(code => normalizePlatformDeviceCode(code) === selectedDeviceCode.value))) return undefined
    const limit = batch.payload.freshnessThresholdMs
    const maxAge = limit && limit > 0 ? Math.min(limit, POSE_TTL_MS) : POSE_TTL_MS
    if (age > maxAge) return undefined
    if (vehicle.ageMs != null && (!Number.isFinite(vehicle.ageMs) || vehicle.ageMs < 0
      || vehicle.ageMs + Math.max(0, age) > maxAge)) return undefined
    if (vehicle.sourceTimestamp) {
      const sourceAge = clock.value - Date.parse(vehicle.sourceTimestamp)
      if (!Number.isFinite(sourceAge) || sourceAge < -1_000 || sourceAge > maxAge) return undefined
    }
    return vehicle
  })
  const adapterPosition = computed(() => {
    const device = adapterDevice.value
    return device && groundPositionFresh(device, adapterCheckedAt.value, clock.value)
      ? mapCoordinate(device.latitude, device.longitude) : null
  })
  const samplePosition = computed(() => {
    const geo = sample.value?.globalPosition
    return mapCoordinate(geo?.latitudeDeg, geo?.longitudeDeg)
  })
  const nodePosition = computed(() => telemetryFresh.value
    ? mapCoordinate(selected.value?.latitude, selected.value?.longitude) : null)
  // A live adapter owns all map and motion fields, even if its GPS has expired.
  // Never fill individual gaps with a pose from the simulator or another stream.
  const source = computed(() => {
    if (adapterDevice.value) return 'adapter'
    if (sample.value && (samplePosition.value || !nodePosition.value)) return 'pose'
    return telemetryFresh.value ? 'node' : 'none'
  })
  const sourceId = computed(() => {
    if (source.value === 'adapter') return 'MAVLink'
    if (source.value === 'pose') return realtime.poseBatch?.source
    return selected.value?.telemetrySource || selected.value?.source
  })
  const simulated = computed(() => isSimulationSource(sourceId.value))
  const sourceLabel = computed(() => {
    if (source.value === 'adapter') return '飞控遥测'
    if (source.value === 'none') return ''
    const prefix = simulated.value ? '模拟' : '平台'
    return prefix + (source.value === 'pose' ? '位姿' : '遥测')
  })
  const currentLocation = computed(() => {
    if (source.value === 'adapter') return adapterPosition.value
    if (source.value === 'pose') return samplePosition.value
    return nodePosition.value
  })
  const position = computed(() => {
    const node = selected.value
    const point = currentLocation.value
    if (!node || !point) return null
    const heading = source.value === 'adapter' ? adapterDevice.value?.headingDeg
      : source.value === 'pose' ? sample.value?.headingDeg : undefined
    return {
      id: node.code,
      label: source.value === 'adapter' ? node.code : node.code + (simulated.value ? ' · 模拟' : ' · 平台'),
      coordinates: [point],
      track: track.value,
      ...(typeof heading === 'number' && Number.isFinite(heading) ? { headingDeg: heading } : {}),
    }
  })

  watch([selectedDeviceCode, source, sourceId, currentLocation], ([code, channel, id, point], [oldCode, oldChannel, oldId]) => {
    if (code !== oldCode || channel !== oldChannel || id !== oldId || !point) track.value = []
    if (!point) return
    const last = track.value[track.value.length - 1]
    if (!last || point.lat !== last.lat || point.lon !== last.lon) track.value = [...track.value.slice(-159), point]
  })

  function refresh() {
    if (localEdition) return Promise.resolve()
    clock.value = Date.now()
    return Promise.all([monitoring.refresh(), refreshAdapter()])
  }

  onMounted(() => {
    if (localEdition) return
    mounted = true
    realtime.connect()
    if (typeof EventSource !== 'undefined') unsubscribe = monitoring.subscribeEvents()
    void refresh()
    timer = setInterval(() => { clock.value = Date.now() }, 500)
    adapterTimer = setInterval(() => { void refreshAdapter() }, 1_000)
  })
  onBeforeUnmount(() => {
    mounted = false
    unsubscribe?.()
    clearInterval(timer)
    clearInterval(adapterTimer)
  })

  return {
    devices, selected, selectedDeviceCode, deviceOnline, telemetryFresh, sample, position, connected, clock, refresh,
    adapterSnapshot, adapterCheckedAt, adapterOnline, adapterDevice, adapterPosition, readUnavailable, source, sourceLabel, simulated,
    loading: computed(() => monitoring.loading || adapterLoading.value),
    error: computed(() => adapterError.value || (monitoring.error ? '平台设备列表暂不可用' : '')),
  }
}

export const groundStationVehicleKey: InjectionKey<ReturnType<typeof useGroundStationVehicle>> = Symbol('ground-station-vehicle')
