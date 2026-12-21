<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue'
import { Crosshair, RefreshCw } from '@lucide/vue'

import { fetchRuntimeCommandLogs, type RuntimeCommandLog } from '@/api/runtimeControl'
import GroundStationCamera from '@/components/groundstation/GroundStationCamera.vue'
import GroundStationFcu from '@/components/groundstation/GroundStationFcu.vue'
import GroundStationUsvPilot from '@/components/groundstation/GroundStationUsvPilot.vue'
import GroundStationMissionReadback from '@/components/groundstation/GroundStationMissionReadback.vue'
import { freshNodeTelemetry, groundStationVehicleKey, isSimulationSource } from '@/composables/useGroundStationVehicle'
import { localEdition, offlineMessage } from '@/portable/edition'
import { useAuthStore } from '@/stores/auth'
import { normalizePlatformDeviceCode } from '@/stores/platformWaypoint'
import { useRealtimeStore } from '@/stores/realtime'
import type { MapCoordinate, MapFeature } from '@/types/groundStationMap'

const emit = defineEmits<{
  center: [value: MapCoordinate]
  missionPreview: [features: MapFeature[]]
}>()

const OVERVIEW_RUNTIME_INSTANCE_ID = 'overview-unity-01'

const vehicle = inject(groundStationVehicleKey)!
const { devices, selected, selectedDeviceCode, position, sample, loading, error, adapterSnapshot: snapshot,
  adapterOnline, adapterDevice, adapterPosition, readUnavailable, source, sourceLabel, simulated } = vehicle
const auth = useAuthStore()
const realtime = useRealtimeStore()
const commands = ref<RuntimeCommandLog[]>([])
const commandsError = ref(false)
const videoSource = ref<'device' | 'gimbal'>('device')
const videoError = ref(false)
let queryVersion = 0

const liveDevices = computed(() => devices.value.filter(device => freshNodeTelemetry(device, vehicle.clock.value)))
const linkText = computed(() => {
  if (localEdition) return offlineMessage
  if (adapterOnline.value) return '遥测适配器在线'
  if (snapshot.value?.enabled === false) return '遥测适配器未启用'
  if (snapshot.value?.adapterOnline) return '适配器数据已过期'
  return realtime.connected ? '平台已连接 · 无本机遥测' : '等待遥测连接'
})
const positionHint = computed(() => {
  if (localEdition) return '请从左下角连接平台，登录后查看遥测。'
  if (position.value) return ''
  if (!selectedDeviceCode.value) return devices.value.length ? '选择设备后查看遥测和定位' : '暂无可用设备，定位和飞控读取不可用'
  if (!selected.value) return '设备缺失或编号重复'
  if (adapterDevice.value) return adapterDevice.value.positionValid ? '定位已过期或坐标无效' : '暂无有效定位'
  if (!vehicle.deviceOnline.value) return selected.value.status === 'OFFLINE' ? '设备离线' : '等待设备心跳'
  if (source.value === 'none') return selected.value.telemetryAt ? '遥测已过期' : '等待遥测'
  return '暂无有效定位'
})

function numberLabel(value?: number | null, unit = '', precision = 1) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(precision) + unit : '—'
}

const metrics = computed(() => {
  const raw = adapterDevice.value
  const motion = adapterPosition.value ? raw : undefined
  const pose = source.value === 'pose' ? sample.value : undefined
  const node = source.value === 'node' ? selected.value : undefined
  const velocity = pose?.linearVelocityMps
  const speedMps = velocity ? Math.hypot(velocity.x, velocity.y) : undefined
  return [
    { label: '海拔', value: numberLabel(motion?.altitudeMslM ?? pose?.globalPosition?.altitudeMslM, ' m') },
    { label: '相对高度', value: numberLabel(motion?.relativeAltitudeM, ' m') },
    { label: '地速', value: numberLabel(motion?.speedMps ?? speedMps, ' m/s') },
    { label: '航向', value: numberLabel(motion?.headingDeg ?? pose?.headingDeg, '°', 0) },
    { label: '电量', value: numberLabel(raw?.batteryPercent ?? node?.batteryLevel, '%', 0) },
    { label: '卫星数', value: numberLabel(raw?.satellites, '', 0) },
    { label: '定位状态', value: raw?.gpsFix == null ? '—' : ({ 0: '无定位', 1: '无定位', 2: '2D', 3: '3D 单点',
      4: '差分定位', 5: 'RTK 浮点', 6: 'RTK 固定', 7: '静态', 8: 'PPP' } as Record<number, string>)[raw.gpsFix] ?? '未知' },
    { label: '飞控状态', value: raw?.armed == null ? '—' : raw.armed ? '已解锁' : '未解锁' },
    { label: '链路质量', value: numberLabel(node?.linkQualityPercent, '%', 0) },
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
  if (localEdition || id === undefined) return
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
  void refreshCommands()
}

function timeLabel(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleTimeString('zh-CN', { hour12: false })
}

onBeforeUnmount(() => {
  ++queryVersion
})
</script>

<template>
  <aside class="flight-status" aria-label="飞行状态">
    <section class="flight-section">
      <div class="flight-section-header connection-header">
        <h2>飞行状态</h2>
        <div class="link-status" :data-online="adapterOnline" role="status">{{ linkText }}</div>
        <button v-if="!localEdition" type="button" class="icon-action" :disabled="loading" aria-label="刷新设备状态" title="刷新设备状态" @click="refresh">
          <RefreshCw :size="16" aria-hidden="true" />
        </button>
      </div>
      <div class="live-devices" aria-label="实时接入设备">
        <button v-for="device in liveDevices" :key="device.code" type="button"
          :aria-pressed="selectedDeviceCode === normalizePlatformDeviceCode(device.code)"
          @click="selectedDeviceCode = normalizePlatformDeviceCode(device.code)">{{ device.name }} · {{ device.telemetrySource === 'MAVLink' ? '飞控' : isSimulationSource(device.telemetrySource || device.source) ? '模拟' : '平台' }}</button>
      </div>
      <p v-if="!localEdition && error" class="flight-detail flight-error" role="status">{{ error }}</p>
      <label class="device-field">
        <span>平台设备</span>
        <select v-model="selectedDeviceCode" :disabled="!devices.length && !selectedDeviceCode">
          <option value="">{{ devices.length ? '选择设备' : '暂无平台设备' }}</option>
          <option v-if="selectedDeviceCode && !selected" :value="selectedDeviceCode" disabled>{{ selectedDeviceCode.toUpperCase() }} · 等待设备</option>
          <option v-for="device in devices" :key="device.id" :value="normalizePlatformDeviceCode(device.code)">
            {{ device.code }} · {{ device.name }} · {{ freshNodeTelemetry(device, vehicle.clock.value) ? '在线' : device.status === 'OFFLINE' ? '离线' : '等待遥测' }}
          </option>
        </select>
      </label>
    </section>

    <section class="flight-section">
      <div class="flight-section-header">
        <h2>设备遥测</h2>
        <span v-if="sourceLabel" class="source-label" :class="{ simulated }">{{ sourceLabel }}</span>
        <button type="button" class="text-action" :disabled="!position" :title="positionHint || '定位设备'" @click="position?.coordinates[0] && emit('center', position.coordinates[0])">
          <Crosshair :size="15" aria-hidden="true" />定位设备
        </button>
      </div>
      <dl v-if="selected" class="metrics">
        <div v-for="metric in metrics" :key="metric.label">
          <dt>{{ metric.label }}</dt><dd>{{ metric.value }}</dd>
        </div>
      </dl>
      <p v-if="position?.coordinates[0]" class="flight-detail coordinate-line">
        纬度 {{ position.coordinates[0].lat.toFixed(6) }} · 经度 {{ position.coordinates[0].lon.toFixed(6) }}
      </p>
      <p v-else-if="positionHint" class="flight-detail" role="status">{{ positionHint }}</p>
    </section>

    <GroundStationUsvPilot v-if="auth.user?.role === 'ADMIN' && selectedDeviceCode === 'usv-01'" />
    <GroundStationFcu />
    <GroundStationMissionReadback :device-code="adapterDevice?.deviceCode ?? ''" :enabled="!readUnavailable" :unavailable="readUnavailable"
      @preview="emit('missionPreview', $event)" @center="emit('center', $event)" />

    <section class="flight-section">
      <div class="flight-section-header">
        <h2>设备视频</h2>
        <nav v-if="!localEdition" class="video-source-picker" aria-label="视频来源">
          <button type="button" :aria-pressed="videoSource === 'device'" @click="videoSource = 'device'">所选设备</button>
          <button type="button" :aria-pressed="videoSource === 'gimbal'" @click="videoSource = 'gimbal'">平台云台</button>
        </nav>
      </div>
      <p v-if="localEdition" class="flight-detail">连接平台后可查看设备和云台视频。</p>
      <GroundStationCamera v-else-if="videoSource === 'gimbal'" />
      <template v-else>
        <video
          v-if="videoUrl && !videoError" :key="selectedDeviceCode + ':' + videoUrl" class="device-video" :src="videoUrl"
          controls playsinline preload="none" aria-label="设备视频" @error="videoError = true"
        />
        <p v-else class="flight-detail" :class="{ 'flight-error': videoError }">{{ videoError ? '视频加载失败。' : selected ? '暂无视频源' : '选择设备后查看视频' }}</p>
      </template>
    </section>

    <section class="flight-section command-log" aria-labelledby="flight-command-log-title">
      <details>
        <summary id="flight-command-log-title">总览控制记录 <span>{{ !selected ? '未选设备' : commandsError ? '读取失败' : commands.length + ' 条' }}</span></summary>
        <ul v-if="commands.length" class="record-list" aria-label="所选设备控制记录">
          <li v-for="command in commands" :key="command.commandKey">
            <time :datetime="command.requestedAt">{{ timeLabel(command.requestedAt) }}</time>
            <span>{{ commandLabels[command.commandType] }} <strong>{{ statusLabels[command.status] }}</strong></span>
          </li>
        </ul>
      </details>
      <RouterLink class="text-action" :to="{ name: 'dashboard' }">系统总览</RouterLink>
      <p v-if="commandsError" class="flight-detail flight-error" role="alert">控制记录暂时无法读取。</p>
      <p v-else-if="!commands.length" class="flight-detail empty-history">{{ selected ? '暂无系统总览控制记录。' : '选择设备后查看。' }}</p>
    </section>
  </aside>
</template>

<style scoped>
.flight-status {
  --flight-text: #edf0f2;
  --flight-muted: #b0b8bf;
  --flight-divider: #41474d;
  --flight-accent: #f2cd78;
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow-y: auto;
  scrollbar-width: thin;
  padding: 8px;
  background: #1b1f23;
  color: var(--flight-text);
  color-scheme: dark;
  container-type: inline-size;
  overflow-wrap: anywhere;
}

.flight-status > section {
  padding: 9px 10px;
  border: 1px solid var(--flight-divider);
  border-radius: 8px;
  background: #252a2f;
}
.flight-status > section + section { margin-top: 7px; }
.live-devices { display: flex; flex-wrap: wrap; gap: 5px; margin: 6px 0; }
.live-devices:empty { margin: 0; }
.live-devices button { border: 1px solid #8ad1ba; border-radius: 5px; padding: 5px 7px; background: #153b33; color: #66e6ac; font-size: 12px; overflow-wrap: anywhere; cursor: pointer; }
.flight-section-header { display: flex; gap: 6px; align-items: center; justify-content: space-between; margin-bottom: 6px; flex-wrap: wrap; }
.connection-header { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 8px; }
.flight-section-header h2 { margin: 0; font-size: 14px; font-weight: 650; }
.source-label { margin-right: auto; border-radius: 4px; padding: 2px 5px; font-size: 11px; color: #f2cd78; background: #453d2c; }
.source-label.simulated { color: #f4c374; background: #3f3323; }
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
  background: #1b1f23;
  color: var(--flight-text);
  font: inherit;
  font-size: 12px;
  text-decoration: none;
  cursor: pointer;
}

.icon-action { min-width: 32px; padding: 3px; }
.flight-status button:disabled { color: #b0b8bf; cursor: default; }
.flight-status button:enabled:hover { border-color: var(--flight-accent); }
.flight-status :is(button, select, input, summary, a):focus-visible { outline: 2px solid var(--flight-accent); outline-offset: 2px; }
.link-status { display: flex; gap: 5px; align-items: center; justify-self: end; color: var(--flight-muted); font-size: 11px; line-height: 1.4; text-wrap: balance; }
.link-status::before { width: 7px; height: 7px; flex: 0 0 7px; border-radius: 50%; background: #b0b8bf; content: ''; }
.link-status[data-online='true'] { color: #66e6ac; }
.link-status[data-online='true']::before { background: #66e6ac; }
.flight-detail { margin: 5px 0 0; color: var(--flight-muted); font-size: 12px; line-height: 1.45; overflow-wrap: anywhere; }
.flight-error { color: #ff989e; }
.device-field { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 8px; margin-top: 6px; color: var(--flight-muted); font-size: 12px; }
.device-field select { width: 100%; min-height: 30px; padding: 4px 8px; border: 1px solid var(--flight-divider); border-radius: 5px; background: #1b1f23; color: var(--flight-text); font: inherit; }
.device-field select:disabled { color: var(--flight-muted); }
.metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1px; margin: 0; padding: 0; background: var(--flight-divider); border: 1px solid var(--flight-divider); border-radius: 5px; overflow: hidden; }
.metrics > div { display: grid; align-content: start; gap: 2px; min-width: 0; padding: 5px 6px; background: #1b1f23; }
.metrics dt { color: var(--flight-muted); font-size: 11px; }
.metrics dd { margin: 0; font-size: 13px; font-variant-numeric: tabular-nums; line-height: 1.35; font-weight: 600; overflow-wrap: anywhere; }
.coordinate-line { font-variant-numeric: tabular-nums; }
.device-video { display: block; width: 100%; aspect-ratio: 16 / 8; border: 1px solid var(--flight-divider); border-radius: 5px; background: #1b1f22; }
.video-source-picker { display: flex; flex-wrap: wrap; gap: 5px; }
.video-source-picker button { padding: 5px 8px; background: #1b1f23; color: inherit; border: 1px solid var(--flight-divider); border-radius: 4px; cursor: pointer; font: inherit; font-size: 12px; }
.video-source-picker button[aria-pressed='true'], .live-devices button[aria-pressed='true'] { color: #f2cd78; border-color: #f2cd78; background: #453d2c; }
.command-log { position: relative; }
.command-log .text-action { position: absolute; top: 9px; right: 10px; }
.command-log summary { display: flex; gap: 6px; align-items: center; width: fit-content; max-width: calc(100% - 75px); min-height: 30px; font-size: 13px; font-weight: 600; list-style: none; cursor: pointer; }
.command-log summary::-webkit-details-marker { display: none; }
.command-log summary span { font-size: 11px; padding: 2px 5px; border-radius: 4px; color: var(--flight-muted); background: #1b1f23; font-weight: 500; }
.command-log summary::after { content: ''; width: 6px; height: 6px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); }
.command-log details[open] summary::after { transform: rotate(45deg); }
.command-log details:not([open]) ~ .empty-history { display: none; }
.command-log details[open] summary, .command-log summary:hover { color: var(--flight-accent); }
.command-log a:hover { border-color: var(--flight-accent); color: var(--flight-accent); }
.record-list { display: grid; gap: 0; margin: 8px 0 0; padding: 0; list-style: none; color: var(--flight-text); font-size: 12px; }
.record-list li { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px; padding: 7px 0; border-bottom: 1px solid var(--flight-divider); overflow-wrap: anywhere; }
.record-list li:last-child { border-bottom: 0; }
.record-list time, .record-list small { color: var(--flight-muted); }
.record-list strong { margin-left: 5px; color: var(--flight-accent); font-size: 11px; font-weight: 600; }
.record-list small { display: block; margin-top: 3px; font-size: 11px; }
.device-field select { min-width: 0; }
@container (max-width: 266px) {
  .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .flight-status > section { padding-inline: 7px; }
  .text-action { padding-inline: 5px; }
  .command-log summary { flex-wrap: wrap; }
}

</style>
