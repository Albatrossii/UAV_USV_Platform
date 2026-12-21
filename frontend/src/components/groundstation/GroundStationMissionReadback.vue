<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { readGroundMission, type GroundMissionItem, type GroundMissionReadback, type GroundMissionType } from '@/api/groundStation'
import type { MapCoordinate, MapFeature } from '@/types/groundStationMap'

const props = defineProps<{ deviceCode: string; enabled: boolean; unavailable: string }>()
const emit = defineEmits<{ preview: [features: MapFeature[]]; center: [point: MapCoordinate] }>()

const kinds = { MISSION: '航线', FENCE: '围栏', RALLY: '集结点' } as const
const globalFrames = new Set([0, 3, 5, 6, 10, 11])
const commandNames: Partial<Record<number, string>> = {
  16: '航点', 17: '无限盘旋', 18: '盘旋圈数', 19: '定时盘旋', 20: '返航', 21: '降落', 22: '起飞',
  31: '定高盘旋', 195: '兴趣点', 5000: '围栏返航点', 5001: '包含区顶点', 5002: '排除区顶点',
  5003: '包含圆中心', 5004: '排除圆中心', 5100: '集结点',
}
const mappedCommands: Record<GroundMissionType, ReadonlySet<number>> = {
  MISSION: new Set([16, 17, 18, 19, 21, 22, 31, 195]), FENCE: new Set([5000, 5001, 5002, 5003, 5004]), RALLY: new Set([5100]),
}
const type = ref<GroundMissionType>('MISSION')
const result = ref<GroundMissionReadback | null>(null)
const error = ref('')
const busy = ref(false)
let pending: AbortController | undefined

function pointOf(item: GroundMissionItem, kind: GroundMissionType): MapCoordinate | null {
  if (!globalFrames.has(item.frame) || !mappedCommands[kind].has(item.command)) return null
  const lat = item.x / 1e7
  const lon = item.y / 1e7
  if (!Number.isInteger(item.x) || !Number.isInteger(item.y) || Math.abs(lat) > 85.05112878 || Math.abs(lon) > 180) return null
  return { lat, lon }
}

const rows = computed(() => {
  if (!result.value) return []
  const kind = result.value.type
  return result.value.items.map(item => ({ item, point: pointOf(item, kind) }))
})

function preview(readback: GroundMissionReadback): MapFeature[] {
  // Plot geographic points only. A partial renderer must not infer fence geometry or executed legs.
  return readback.items.flatMap(item => {
    const point = pointOf(item, readback.type)
    if (!point) return []
    const kind = readback.type === 'FENCE' ? 'fence' : readback.type === 'RALLY' ? 'rally' : item.command === 195 ? 'roi' : 'route'
    return [{ id: `readback-${readback.type}-${item.seq}`, kind, coordinates: [point], label: `#${item.seq + 1}` }]
  })
}

function clear() {
  pending?.abort()
  pending = undefined
  busy.value = false
  result.value = null
  error.value = ''
  emit('preview', [])
}

watch(() => [props.deviceCode, props.enabled, type.value], clear)
onBeforeUnmount(clear)

async function read() {
  if (!props.enabled || !props.deviceCode || busy.value) return
  clear()
  const controller = new AbortController()
  const deviceCode = props.deviceCode
  const requestedType = type.value
  pending = controller
  busy.value = true
  try {
    const readback = await readGroundMission(deviceCode, requestedType, controller.signal)
    if (controller.signal.aborted || !props.enabled || deviceCode !== props.deviceCode || requestedType !== type.value) return
    if (readback.deviceCode !== deviceCode || readback.type !== requestedType || !Array.isArray(readback.items)) {
      throw new Error('设备回读结果与所选设备或类型不符。')
    }
    result.value = readback
    emit('preview', preview(readback))
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : '飞控回读失败。'
  } finally {
    if (pending === controller) {
      pending = undefined
      busy.value = false
    }
  }
}

function saveReadback() {
  const readback = result.value
  if (!readback) return
  const blob = new Blob([JSON.stringify(readback, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `${readback.deviceCode.replace(/[^A-Za-z0-9_-]/g, '_')}-${readback.type.toLowerCase()}.mavlink-readback.json`
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
</script>

<template>
  <section class="readback" aria-labelledby="flight-readback-title">
    <header>
      <h2 id="flight-readback-title">飞控任务回读</h2>
      <div class="readback-actions">
        <select v-model="type" aria-label="回读类型" :disabled="busy || !enabled || !deviceCode" :title="enabled ? undefined : unavailable || '请先选择已接入的设备'">
          <option v-for="(name, kind) in kinds" :key="kind" :value="kind">{{ name }}</option>
        </select>
        <button type="button" :disabled="!enabled || !deviceCode || busy" :title="enabled ? undefined : unavailable || '请先选择已接入的设备'" @click="read">{{ busy ? '正在读取…' : '读取飞控' }}</button>
      </div>
    </header>
    <p v-if="!enabled && unavailable" class="hint">{{ unavailable }}</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <template v-if="result">
      <div class="result-heading">
        <p role="status">已读取 {{ result.items.length }} 项{{ kinds[result.type] }}</p>
        <button type="button" title="导出回读记录" @click="saveReadback">导出记录</button>
      </div>
      <details v-if="rows.length" open>
        <summary>回读明细 <span>地图仅预览可定位点</span></summary>
        <ul class="readback-list">
          <li v-for="{ item, point } in rows" :key="item.seq">
            <button v-if="point" type="button" @click="emit('center', point)">#{{ item.seq + 1 }} {{ commandNames[item.command] || item.command }} <small>{{ point.lat.toFixed(5) }}°, {{ point.lon.toFixed(5) }}°</small></button>
            <span v-else>#{{ item.seq + 1 }} {{ commandNames[item.command] || `命令 ${item.command}` }} · 帧 {{ item.frame }}</span>
          </li>
        </ul>
      </details>
    </template>
  </section>
</template>

<style scoped>
.readback { font-size: 12px; overflow-wrap: anywhere; }
.readback header, .result-heading { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px; }
.readback h2 { font-size: 14px; margin: 0; }
.readback-actions { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.readback select, .readback button, .readback summary { border: 1px solid #41474d; border-radius: 5px; min-height: 30px; background: #1b1f23; color: #edf0f2; padding: 5px 7px; font: inherit; }
.readback-actions button:enabled { background: #f2cd78; border-color: #f2cd78; color: #102027; }
.readback-actions button:enabled:hover { background: #195766; }
.readback-actions :disabled { color: #b0b8bf; cursor: not-allowed; }
.readback button:not(:disabled) { cursor: pointer; }
.result-heading { margin: 6px 0; }
.result-heading p { margin: 0; }
.readback summary { cursor: pointer; color: #f2cd78; }
.readback summary span { color: #b0b8bf; font-size: 11px; margin-left: 5px; }
.readback summary:focus-visible { outline: 2px solid #f2cd78; outline-offset: 1px; }
.hint, .error { margin: 5px 0 0; color: #b0b8bf; font-size: 12px; line-height: 1.45; }
.error { color: #ff989e; }
.readback-list { max-height: 154px; overflow-y: auto; list-style: none; display: grid; gap: 4px; padding: 0; margin: 8px 0; }
.readback-list button, .readback-list span { width: 100%; box-sizing: border-box; display: block; text-align: left; padding: 5px 7px; font-size: 12px; }
.readback-list small { display: block; margin-top: 3px; color: #b0b8bf; }
</style>
