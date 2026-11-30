<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { Play, RotateCcw, Upload } from '@lucide/vue'

import type { MapCoordinate, MapFeature } from '@/types/groundStationMap'
import type { GroundPlan } from '@/utils/groundStationPlan'
import { interpolateRehearsalLeg, prepareWaypointRehearsal, type WaypointRehearsalRoute } from '@/utils/waypointRehearsal'

const props = defineProps<{ plan: GroundPlan; selectedId: string | null }>()
const emit = defineEmits<{ marker: [value: MapFeature | null]; center: [value: MapCoordinate] }>()

const uploaded = shallowRef<WaypointRehearsalRoute>()
const status = ref<'draft' | 'uploaded' | 'running' | 'completed'>('draft')
const heightM = ref(0)
const distanceM = ref(0)
const targetLabel = ref('')
let timer: ReturnType<typeof setInterval> | undefined

const validation = computed(() => {
  try {
    return { route: prepareWaypointRehearsal(props.plan), message: '' }
  } catch (error) {
    return { route: undefined, message: error instanceof Error ? error.message : '无法验证航点草稿。' }
  }
})
const matchingWaypoint = computed(() => uploaded.value?.legs.findIndex(leg =>
  leg.to.id === props.selectedId && !leg.returning,
) ?? -1)
const canFly = computed(() => !!uploaded.value && status.value !== 'running')
const statusText = computed(() => ({
  draft: '等待上传演练任务',
  uploaded: '已上传至本机演练，等待模拟起飞',
  running: targetLabel.value,
  completed: '演练完成',
})[status.value])

function showAircraft(coordinate: MapCoordinate) {
  emit('marker', { id: 'waypoint-rehearsal-aircraft', kind: 'rehearsal', coordinates: [coordinate], label: '演练无人机' })
}

function reset() {
  clearInterval(timer)
  timer = undefined
  status.value = 'draft'
  uploaded.value = undefined
  heightM.value = 0
  distanceM.value = 0
  emit('marker', null)
}

watch(() => props.plan, reset, { deep: true })
onBeforeUnmount(reset)

function upload() {
  if (!validation.value.route || status.value === 'running') return
  reset()
  uploaded.value = validation.value.route
  status.value = 'uploaded'
  showAircraft(uploaded.value.takeoff)
}

function run(stopAtSelected = false) {
  const route = uploaded.value
  if (!canFly.value || !route) return
  if (stopAtSelected && matchingWaypoint.value < 0) return
  const legs = stopAtSelected ? route.legs.slice(0, matchingWaypoint.value + 1) : route.legs
  const takeoff = route.takeoff

  heightM.value = 0
  distanceM.value = 0
  targetLabel.value = '模拟起飞中'
  status.value = 'running'
  showAircraft(takeoff)
  emit('center', takeoff)

  // Animate the map at review speed. Long legs stay short enough to inspect in the UI.
  const ascentMs = Math.max(750, Math.min(2_500, takeoff.altitudeM * 22))
  const durations = legs.map(leg => Math.min(6_000, Math.max(700, 100 * leg.distanceM / route.speedMps)))
  const startedAt = Date.now()

  function tick() {
    let elapsed = Math.max(0, Date.now() - startedAt)
    if (elapsed < ascentMs) {
      heightM.value = takeoff.altitudeM * elapsed / ascentMs
      return
    }

    elapsed -= ascentMs
    let traveled = 0
    for (const [index, leg] of legs.entries()) {
      const duration = durations[index]!
      if (elapsed < duration) {
        const fraction = elapsed / duration
        const point = interpolateRehearsalLeg(leg.from, leg.to, fraction)
        targetLabel.value = leg.returning ? '模拟返回航线起点' : '模拟飞向航点 ' + (index + 1)
        heightM.value = point.altitudeM
        distanceM.value = traveled + leg.distanceM * fraction
        showAircraft(point)
        return
      }
      elapsed -= duration
      traveled += leg.distanceM
    }

    clearInterval(timer)
    timer = undefined
    const endPoint = legs[legs.length - 1]?.to ?? takeoff
    heightM.value = endPoint.altitudeM
    distanceM.value = traveled
    status.value = 'completed'
    showAircraft(endPoint)
  }

  timer = setInterval(tick, 40)
}
</script>

<template>
  <section class="rehearsal" aria-labelledby="waypoint-rehearsal-title">
    <header>
      <h2 id="waypoint-rehearsal-title">航点演练</h2>
      <span>本机模拟</span>
    </header>
    <p>设置起飞点和航点后，先上传到本机演练，再模拟起飞。地图以快放速度显示。</p>
    <p v-if="validation.message" class="rehearsal-feedback">{{ validation.message }}</p>
    <p v-else role="status" class="rehearsal-feedback">{{ statusText }}</p>
    <div class="rehearsal-actions">
      <button type="button" :disabled="!validation.route || status === 'running'" @click="upload">
        <Upload :size="14" aria-hidden="true" />上传到演练
      </button>
      <button type="button" :disabled="!canFly" @click="run()">
        <Play :size="14" aria-hidden="true" />模拟起飞
      </button>
      <button v-if="matchingWaypoint >= 0" type="button" :disabled="!canFly" @click="run(true)">
        演练至所选航点
      </button>
      <button v-if="uploaded" type="button" aria-label="重置航点演练" @click="reset">
        <RotateCcw :size="14" aria-hidden="true" />重置
      </button>
    </div>
    <dl v-if="status === 'running' || status === 'completed'" class="rehearsal-metrics">
      <div><dt>演练高度</dt><dd>{{ heightM.toFixed(1) }} m</dd></div>
      <div><dt>已飞水平距离</dt><dd>{{ distanceM.toFixed(1) }} m</dd></div>
    </dl>
  </section>
</template>

<style scoped>
.rehearsal { display: grid; gap: 8px; margin-top: 14px; padding-top: 14px; border-top: 1px solid #424b50; }
.rehearsal header, .rehearsal-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.rehearsal header { justify-content: space-between; }
.rehearsal h2 { margin: 0; font-size: 14px; }
.rehearsal header span, .rehearsal-feedback { color: #f1c16e; font-size: 12px; }
.rehearsal p { margin: 0; font-size: 12px; line-height: 1.5; }
.rehearsal p:not(.rehearsal-feedback), .rehearsal dt { color: #b6bec5; }
.rehearsal button { display: inline-flex; align-items: center; gap: 5px; padding: 6px 8px; border: 1px solid #635438; border-radius: 5px; background: #302a22; color: #ffdc9a; font: inherit; font-size: 12px; }
.rehearsal button:not(:disabled) { cursor: pointer; }
.rehearsal button:disabled { opacity: .5; }
.rehearsal button:enabled:hover, .rehearsal button:focus-visible { border-color: #f1c16e; }
.rehearsal-metrics { display: flex; gap: 14px; margin: 0; font-size: 12px; }
.rehearsal-metrics dd { margin: 2px 0 0; font-variant-numeric: tabular-nums; }
</style>
