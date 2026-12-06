import { computed, onBeforeUnmount, onMounted, ref, watch, type InjectionKey } from 'vue'

import { isRealtimeEnvelopeApplicable, poseBatchTimestampMs } from '@/services/realtimeTrajectoryAdapter'
import { useMonitoringStore } from '@/stores/monitoring'
import { normalizePlatformDeviceCode, usePlatformWaypointStore } from '@/stores/platformWaypoint'
import { useRealMissionRuntimeStore } from '@/stores/realMissionRuntime'
import { useRealtimeStore } from '@/stores/realtime'
import type { MapCoordinate } from '@/types/groundStationMap'

const POSE_TTL_MS = 3_000
const NODE_TELEMETRY_TTL_MS = 15_000

function mapCoordinate(lat?: number | null, lon?: number | null): MapCoordinate | null {
  if (typeof lat !== 'number' || typeof lon !== 'number'
    || !Number.isFinite(lat) || !Number.isFinite(lon)
    || Math.abs(lat) > 85.05112878 || Math.abs(lon) > 180) return null
  return { lat, lon }
}

export function useGroundStationVehicle() {
  const monitoring = useMonitoringStore()
  const realtime = useRealtimeStore()
  const mission = useRealMissionRuntimeStore()
  const waypoint = usePlatformWaypointStore()
  const clock = ref(Date.now())
  const track = ref<MapCoordinate[]>([])
  let timer: ReturnType<typeof setInterval> | undefined
  let unsubscribe: (() => void) | undefined

  const devices = computed(() => monitoring.nodes.filter(node => node.type === 'UAV' || node.type === 'USV'))
  const selectedDeviceCode = computed({
    get: () => waypoint.selectedDeviceCode,
    set: waypoint.setSelectedDeviceCode,
  })
  const selected = computed(() => {
    const matches = devices.value.filter(node => normalizePlatformDeviceCode(node.code) === selectedDeviceCode.value)
    return matches.length === 1 ? matches[0] : undefined
  })
  const connected = computed(() => realtime.connected)
  const deviceOnline = computed(() => selected.value?.status === 'ONLINE')
  const telemetryFresh = computed(() => {
    const node = selected.value
    if (!deviceOnline.value || node?.telemetryStale !== false || !node.telemetryAt) return false
    const age = clock.value - Date.parse(node.telemetryAt)
    return age >= 0 && age <= NODE_TELEMETRY_TTL_MS
  })
  const sample = computed(() => {
    const batch = realtime.poseBatch
    if (!deviceOnline.value || !connected.value || !batch
      || !isRealtimeEnvelopeApplicable(batch, {
        missionId: mission.currentMissionId,
        runId: mission.currentRunId,
      }, 'OBSERVATION')) return undefined
    const timestamp = poseBatchTimestampMs(batch)
    const age = clock.value - timestamp
    if (timestamp <= 0 || age < -1_000 || age > POSE_TTL_MS) return undefined
    const vehicle = batch.payload.vehicles.find(pose => normalizePlatformDeviceCode(pose.deviceCode) === selectedDeviceCode.value)
    if (!vehicle || vehicle.fresh === false || vehicle.positionValid === false) return undefined
    if (typeof vehicle.ageMs === 'number' && (vehicle.ageMs < 0 || vehicle.ageMs + Math.max(0, age) > POSE_TTL_MS)) return undefined
    return vehicle
  })
  const currentLocation = computed(() => {
    const geo = sample.value?.globalPosition
    const gps = mapCoordinate(geo?.latitudeDeg, geo?.longitudeDeg)
    if (gps) return gps
    const node = selected.value
    return telemetryFresh.value ? mapCoordinate(node?.latitude, node?.longitude) : null
  })
  const position = computed(() => {
    const node = selected.value
    const point = currentLocation.value
    if (!node || !point) return null
    const heading = sample.value?.headingDeg
    return {
      id: node.code,
      label: node.code,
      coordinates: [point],
      track: track.value,
      ...(typeof heading === 'number' && Number.isFinite(heading) ? { headingDeg: heading } : {}),
    }
  })

  watch([selectedDeviceCode, currentLocation], ([code, point], [previousCode]) => {
    if (code !== previousCode || !point) track.value = []
    if (!point) return
    const last = track.value[track.value.length - 1]
    if (!last || point.lat !== last.lat || point.lon !== last.lon) track.value = [...track.value.slice(-159), point]
  })

  function refresh() {
    clock.value = Date.now()
    return monitoring.refresh()
  }

  onMounted(() => {
    realtime.connect()
    unsubscribe = monitoring.subscribeEvents()
    void refresh()
    timer = setInterval(() => { clock.value = Date.now() }, 500)
  })
  onBeforeUnmount(() => {
    unsubscribe?.()
    clearInterval(timer)
  })

  return {
    devices, selected, selectedDeviceCode, deviceOnline, telemetryFresh, sample, position, connected, clock, refresh,
    loading: computed(() => monitoring.loading),
    error: computed(() => monitoring.error),
  }
}

export const groundStationVehicleKey: InjectionKey<ReturnType<typeof useGroundStationVehicle>> = Symbol('ground-station-vehicle')
