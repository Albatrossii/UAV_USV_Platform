<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Crosshair, RefreshCw } from '@lucide/vue'

import { fetchGroundStation, type GroundSnapshot } from '@/api/groundStation'
import { fetchRuntimeCommandLogs, type RuntimeCommandLog } from '@/api/runtimeControl'
import GroundStationCamera from '@/components/groundstation/GroundStationCamera.vue'
import GroundStationMissionReadback from '@/components/groundstation/GroundStationMissionReadback.vue'
import { groundStationVehicleKey } from '@/composables/useGroundStationVehicle'
import { OVERVIEW_RUNTIME_INSTANCE_ID } from '@/services/singleDeviceControl'
import { useAuthStore } from '@/stores/auth'
import { normalizePlatformDeviceCode } from '@/stores/platformWaypoint'
import { useRealtimeStore } from '@/stores/realtime'
import type { MapCoordinate, MapFeature } from '@/types/groundStationMap'

const emit = defineEmits<{
  center: [value: MapCoordinate]
  missionPreview: [features: MapFeature[]]
}>()

const vehicle = inject(groundStationVehicleKey)!
const { devices, selected, selectedDeviceCode, position, sample, telemetryFresh, clock, connected, loading, error } = vehicle
const auth = useAuthStore()
const realtime = useRealtimeStore()
const snapshot = ref<GroundSnapshot>()
const checkedAt = ref(0)
const commands = ref<RuntimeCommandLog[]>([])
const commandsError = ref(false)
const videoSource = ref<'device' | 'gimbal'>('device')
const videoError = ref(false)
let mounted = false
let queryingAdapter = false
let queryVersion = 0
let poll: ReturnType<typeof setInterval> | undefined

const linkText = computed(() => connected.value ? '平台实时链路已连接' : '等待平台实时链路')
const adapterOnline = computed(() => !!snapshot.value?.adapterOnline && clock.value - checkedAt.value < 8_000)
const adapterDevice = computed(() => {
  if (!adapterOnline.value || !selected.value) return undefined
  const matches = snapshot.value!.devices.filter(device =>
    normalizePlatformDeviceCode(device.deviceCode) === selectedDeviceCode.value && device.type === selected.value?.type,
  )
  return matches.length === 1 && matches[0]?.online ? matches[0] : undefined
})
const missionAvailable = computed(() => auth.user?.role === 'ADMIN' && !!adapterDevice.value?.missionReadEnabled)
const missionUnavailable = computed(() => {
  if (!selected.value) return '请先选择平台设备。'
  if (auth.user?.role !== 'ADMIN') return '飞控回读需要管理员权限。'
  if (!adapterOnline.value) return '回读适配器未连接。'
  if (!snapshot.value?.missionReadEnabled) return '飞控回读未启用。'
  if (!adapterDevice.value) return '等待所选设备接入回读适配器。'
  return '当前设备未开放航点回读。'
})

function numberLabel(value?: number | null, unit = '', precision = 1) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(precision) + unit : '—'
}

const metrics = computed(() => {
  const velocity = sample.value?.linearVelocityMps
  const speedMps = velocity ? Math.hypot(velocity.x, velocity.y) : undefined
  return [
    { label: '海拔', value: numberLabel(sample.value?.globalPosition?.altitudeMslM, ' m') },
    { label: '地速', value: numberLabel(speedMps, ' m/s') },
    { label: '航向', value: numberLabel(sample.value?.headingDeg, '°', 0) },
    { label: '电量', value: numberLabel(telemetryFresh.value ? selected.value?.batteryLevel : null, '%', 0) },
    { label: '链路质量', value: numberLabel(selected.value?.linkQualityPercent, '%', 0) },
  ]
})

const videoUrl = computed(() => {
  const address = adapterDevice.value?.videoUrl?.trim() ?? ''
  if (!/^https?:\/\//i.test(address)) return ''
  try {
    const url = new URL(address)
    if (url.username || url.password || url.port === '0') return ''
    if (window.location.protocol === 'https:' && url.protocol !== 'https:') return ''
    return url.href
  } catch {
    return ''
  }
})

watch([selectedDeviceCode, videoUrl], () => { videoError.value = false })

async function refreshAdapter() {
  if (queryingAdapter) return
  queryingAdapter = true
  try {
    const status = await fetchGroundStation()
    if (mounted) {
      checkedAt.value = Date.now()
      snapshot.value = status
    }
  } catch {
    if (mounted) snapshot.value = undefined
  } finally {
    queryingAdapter = false
  }
}

const commandLabels: Partial<Record<string, string>> = {
  UAV_TAKEOFF: '起飞', UAV_HOVER: '悬停', UAV_RETURN: '返航', UAV_LAND: '降落', UAV_RESUME: '继续',
  UAV_EMERGENCY_LAND: '紧急降落', USV_DEPART: '离泊启动', USV_HOLD: '定点保持', USV_RESUME: '继续',
  USV_RETURN: '返航', USV_STOP: '停止推进', USV_EMERGENCY_STOP: '紧急停止',
}
const statusLabels: Record<RuntimeCommandLog['status'], string> = {
  PENDING: '待发送', DISPATCHED: '已发送', ACCEPTED: '设备已接收', EXECUTING: '执行中',
  SUCCEEDED: '已完成', REJECTED: '已拒绝', FAILED: '失败', TIMEOUT: '超时', CANCELLED: '已取消', EXPIRED: '已过期',
}

async function refreshCommands() {
  const generation = ++queryVersion
  const id = selected.value?.id
  if (id === undefined) return
  try {
    const recent = await fetchRuntimeCommandLogs({ limit: 100 })
    if (generation !== queryVersion) return
    commands.value = recent.filter(item => item.deviceId === id && item.runtimeScope === 'SYSTEM_OVERVIEW'
      && item.runtimeInstanceId === OVERVIEW_RUNTIME_INSTANCE_ID && !!commandLabels[item.commandType])
    commandsError.value = false
  } catch {
    if (generation === queryVersion) commandsError.value = true
  }
}

watch(() => selected.value?.id, () => {
  commands.value = []
  commandsError.value = false
  void refreshCommands()
}, { immediate: true })
watch(() => realtime.controlEvents[0], () => { void refreshCommands() })

function refresh() {
  void vehicle.refresh()
  void refreshAdapter()
  void refreshCommands()
}

function timeLabel(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleTimeString('zh-CN', { hour12: false })
}

onMounted(() => {
  mounted = true
  void refreshAdapter()
  poll = setInterval(refreshAdapter, 4_000)
})
onBeforeUnmount(() => {
  mounted = false
  ++queryVersion
  clearInterval(poll)
})
</script>

<template>
  <aside class="flight-status" aria-label="飞行状态">
    <section class="flight-section">
      <div class="flight-section-header">
        <h2>飞行状态</h2>
        <button type="button" class="icon-action" :disabled="loading" aria-label="刷新设备状态" @click="refresh">
          <RefreshCw :size="16" aria-hidden="true" />
        </button>
      </div>
      <div class="link-status" :data-online="connected" role="status">{{ linkText }}</div>
      <p v-if="error" class="flight-detail flight-error">平台设备状态暂不可用，请重试。</p>
      <label class="device-field">
        <span>平台设备</span>
        <select v-model="selectedDeviceCode">
          <option value="">{{ devices.length ? '选择设备' : '暂无平台设备' }}</option>
          <option v-if="selectedDeviceCode && !selected" :value="selectedDeviceCode" disabled>{{ selectedDeviceCode.toUpperCase() }} · 等待设备</option>
          <option v-for="device in devices" :key="device.id" :value="normalizePlatformDeviceCode(device.code)">
            {{ device.code }} · {{ device.type === 'USV' ? '无人艇' : '无人机' }} · {{ device.status === 'ONLINE' ? '在线' : device.status === 'OFFLINE' ? '离线' : '等待遥测' }}
          </option>
        </select>
      </label>
    </section>

    <section class="flight-section">
      <div class="flight-section-header">
        <h2>设备遥测</h2>
        <button type="button" class="text-action" :disabled="!position" @click="position?.coordinates[0] && emit('center', position.coordinates[0])">
          <Crosshair :size="15" aria-hidden="true" />定位到设备
        </button>
      </div>
      <dl class="metrics">
        <div v-for="metric in metrics" :key="metric.label">
          <dt>{{ metric.label }}</dt><dd>{{ metric.value }}</dd>
        </div>
      </dl>
      <p v-if="position?.coordinates[0]" class="flight-detail coordinate-line">
        纬度 {{ position.coordinates[0].lat.toFixed(6) }} · 经度 {{ position.coordinates[0].lon.toFixed(6) }}
      </p>
      <p v-else class="flight-detail">等待所选设备上报有效定位。</p>
    </section>

    <GroundStationMissionReadback :device-code="adapterDevice?.deviceCode ?? ''" :enabled="missionAvailable" :unavailable="missionUnavailable"
      @preview="emit('missionPreview', $event)" @center="emit('center', $event)" />

    <section class="flight-section">
      <div class="flight-section-header"><h2>设备视频</h2></div>
      <nav class="video-source-picker" aria-label="视频来源">
        <button type="button" :aria-pressed="videoSource === 'device'" @click="videoSource = 'device'">所选设备</button>
        <button type="button" :aria-pressed="videoSource === 'gimbal'" @click="videoSource = 'gimbal'">平台云台</button>
      </nav>
      <GroundStationCamera v-if="videoSource === 'gimbal'" />
      <template v-else>
        <video
          v-if="videoUrl && !videoError" :key="videoUrl" class="device-video" :src="videoUrl"
          controls playsinline preload="none" aria-label="设备视频" @error="videoError = true"
        />
        <div v-else class="video-empty">{{ videoError ? '视频加载失败。' : '等待所选设备的视频源。' }}</div>
      </template>
    </section>

    <section class="flight-section" aria-labelledby="flight-command-log-title">
      <div class="flight-section-header">
        <h2 id="flight-command-log-title">平台控制记录</h2>
        <RouterLink class="text-action" :to="{ name: 'dashboard' }">系统总览</RouterLink>
      </div>
      <p v-if="commandsError" class="flight-detail flight-error">控制记录暂时无法读取。</p>
      <p v-else-if="!commands.length" class="flight-detail">{{ selected ? '所选设备暂无系统总览控制记录。' : '选择设备后查看。' }}</p>
      <ul v-if="commands.length" class="record-list" aria-label="所选设备控制记录">
        <li v-for="command in commands" :key="command.commandKey">
          <time :datetime="command.requestedAt">{{ timeLabel(command.requestedAt) }}</time>
          <span>{{ commandLabels[command.commandType] }} <strong>{{ statusLabels[command.status] }}</strong></span>
        </li>
      </ul>
    </section>
  </aside>
</template>

<style scoped>
.flight-status {
  --flight-text: #edf0f2;
  --flight-muted: #b6bec5;
  --flight-divider: #3d454b;
  --flight-amber: #f1c16e;
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: auto;
  background: #252a2e;
  color: var(--flight-text);
  color-scheme: dark;
}

.flight-section { padding: 14px; border-bottom: 1px solid var(--flight-divider); }
.flight-section:last-child { border-bottom: 0; }
.flight-section-header { display: flex; gap: 8px; align-items: center; justify-content: space-between; margin-bottom: 10px; }
.flight-section-header h2 { margin: 0; font-size: 14px; font-weight: 650; }
.icon-action,
.text-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 30px;
  padding: 3px 8px;
  border: 1px solid var(--flight-divider);
  border-radius: 5px;
  background: #202529;
  color: var(--flight-text);
  font: inherit;
  font-size: 12px;
  text-decoration: none;
  cursor: pointer;
}

.icon-action { min-width: 32px; padding: 3px; }
.flight-status button:disabled { color: #a0a6ab; opacity: .7; cursor: default; }
.flight-status button:enabled:hover { border-color: var(--flight-amber); }
.flight-status :is(button, select, input):focus-visible { outline: 2px solid var(--flight-amber); outline-offset: 2px; }
.link-status { display: flex; gap: 7px; align-items: center; color: var(--flight-muted); font-size: 12px; }
.link-status::before { width: 7px; height: 7px; flex: 0 0 7px; border-radius: 50%; background: #9aa2a8; content: ''; }
.link-status[data-online='true'] { color: #bfe3d1; }
.link-status[data-online='true']::before { background: #85c5a7; }
.flight-detail { margin: 8px 0 0; color: var(--flight-muted); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.flight-error { color: #ffd39a; }
.device-field { display: grid; gap: 5px; margin-top: 12px; color: var(--flight-muted); font-size: 12px; }
.device-field select { width: 100%; min-height: 33px; padding: 4px 8px; border: 1px solid var(--flight-divider); border-radius: 5px; background: #1b1f22; color: var(--flight-text); font: inherit; }
.device-field select:disabled { color: var(--flight-muted); }
.metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1px; margin: 0; background: var(--flight-divider); border: 1px solid var(--flight-divider); border-radius: 5px; overflow: hidden; }
.metrics > div { display: grid; gap: 4px; min-width: 0; padding: 8px; background: #202529; }
.metrics dt { color: var(--flight-muted); font-size: 11px; }
.metrics dd { margin: 0; font-size: 13px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.coordinate-line { font-variant-numeric: tabular-nums; }
.device-video, .video-empty { display: grid; place-items: center; width: 100%; aspect-ratio: 16 / 8; border: 1px solid var(--flight-divider); border-radius: 5px; background: #1b1f22; }
.video-source-picker { display: flex; gap: 5px; margin-bottom: 8px; }
.video-source-picker button { padding: 5px 8px; background: #1b1f22; color: inherit; border: 1px solid var(--flight-divider); border-radius: 4px; cursor: pointer; font: inherit; font-size: 12px; }
.video-source-picker button[aria-pressed='true'] { color: #f2cd78; border-color: #946f35; }
.video-empty { box-sizing: border-box; padding: 12px; color: var(--flight-muted); font-size: 12px; text-align: center; }
.record-list { display: grid; gap: 0; margin: 8px 0 0; padding: 0; list-style: none; color: var(--flight-text); font-size: 12px; }
.record-list li { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px; padding: 7px 0; border-bottom: 1px solid var(--flight-divider); overflow-wrap: anywhere; }
.record-list li:last-child { border-bottom: 0; }
.record-list time, .record-list small { color: var(--flight-muted); }
.record-list strong { margin-left: 5px; color: var(--flight-amber); font-size: 11px; font-weight: 600; }
.record-list small { display: block; margin-top: 3px; font-size: 11px; }
</style>
