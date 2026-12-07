<script setup lang="ts">
import { computed, ref } from 'vue'
import { Play, RotateCcw, Square, Upload } from '@lucide/vue'

import { useWaypointRehearsalStore } from '@/stores/waypointRehearsal'
import type { MapCoordinate } from '@/types/groundStationMap'
import type { GroundPlan } from '@/utils/groundStationPlan'
import { prepareWaypointRehearsal } from '@/utils/waypointRehearsal'

const props = defineProps<{ plan: GroundPlan; selectedId: string | null }>()
const emit = defineEmits<{ center: [value: MapCoordinate] }>()
const rehearsal = useWaypointRehearsalStore()
const operationError = ref('')

const validationMessage = computed(() => {
  try {
    prepareWaypointRehearsal(props.plan)
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : '无法验证航点草稿。'
  }
})
const running = computed(() => rehearsal.session?.phase === 'RUNNING')
const canStart = computed(() => rehearsal.session?.phase === 'UPLOADED' && !rehearsal.draftOutdated)
const canUpload = computed(() => !validationMessage.value && !running.value && !canStart.value)
const selectedWaypointId = computed(() => {
  const point = props.plan.items.find(item => item.id === props.selectedId && item.kind === 'waypoint')
  return point?.id
})

const statusText = computed(() => {
  switch (rehearsal.session?.phase) {
    case 'UPLOADED': return '已上传至本机演练，等待模拟起飞'
    case 'COMPLETED': return '演练完成'
    case 'ABORTED': return '演练已中止'
    case 'RUNNING':
      if (rehearsal.progress?.phase === 'WAYPOINT') return '模拟飞向航点 ' + rehearsal.progress.activeWaypoint
      if (rehearsal.progress?.phase === 'RETURN') return '模拟返回航线起点'
      if (rehearsal.progress?.phase === 'FINISHED') return '模拟航线已飞完'
      return '模拟起飞中'
    default: return '等待上传演练任务'
  }
})

function perform(action: () => void) {
  operationError.value = ''
  try {
    action()
  } catch (error) {
    operationError.value = error instanceof Error ? error.message : '演练操作失败。'
  }
}

function start(selectedId?: string) {
  perform(() => {
    rehearsal.start(selectedId)
    if (rehearsal.session) emit('center', rehearsal.session.route.takeoff)
  })
}
</script>

<template>
  <section class="rehearsal" aria-labelledby="waypoint-rehearsal-title">
    <header>
      <h2 id="waypoint-rehearsal-title">航点演练</h2>
      <span>本机模拟</span>
    </header>
    <p v-if="!rehearsal.session">设置起飞点和航点后，先上传，再模拟起飞。地图以快放速度显示。</p>
    <p v-if="validationMessage" class="rehearsal-feedback">{{ validationMessage }}</p>
    <p v-if="rehearsal.session || !validationMessage" role="status" class="rehearsal-feedback">{{ statusText }}</p>
    <p v-if="rehearsal.session" class="rehearsal-task">
      <span>任务编号</span>
      <code :title="rehearsal.session.id">{{ rehearsal.session.id }}</code>
    </p>
    <p v-if="rehearsal.draftOutdated" class="rehearsal-feedback">
      草稿已修改，下次起飞前请重新上传。已上传的航线用黄色虚线显示。
    </p>
    <p v-if="rehearsal.storageIssue" role="alert" class="rehearsal-feedback">{{ rehearsal.storageIssue }}</p>
    <p v-if="operationError" role="alert" class="rehearsal-feedback">{{ operationError }}</p>
    <div class="rehearsal-actions">
      <button type="button" :disabled="!canUpload" @click="perform(rehearsal.upload)">
        <Upload :size="14" aria-hidden="true" />上传到演练
      </button>
      <button type="button" :disabled="!canStart" @click="start()">
        <Play :size="14" aria-hidden="true" />模拟起飞
      </button>
      <button v-if="selectedWaypointId" type="button" :disabled="!canStart" @click="start(selectedWaypointId)">
        演练至所选航点
      </button>
      <button v-if="running" type="button" @click="perform(rehearsal.abort)">
        <Square :size="14" aria-hidden="true" />中止演练
      </button>
      <button v-else-if="rehearsal.session" type="button" @click="perform(rehearsal.clear)">
        <RotateCcw :size="14" aria-hidden="true" />清除演练
      </button>
    </div>
    <dl v-if="rehearsal.progress && rehearsal.session?.phase !== 'UPLOADED'" class="rehearsal-metrics">
      <div><dt>已到达航点</dt><dd>{{ rehearsal.progress.reachedWaypoints }} / {{ rehearsal.progress.totalWaypoints }}</dd></div>
      <div><dt>演练高度</dt><dd>{{ rehearsal.progress.heightM.toFixed(1) }} m</dd></div>
      <div><dt>已飞水平距离</dt><dd>{{ rehearsal.progress.distanceM.toFixed(1) }} m</dd></div>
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
.rehearsal-task { display: flex; gap: 8px; min-width: 0; }
.rehearsal-task span { flex: none; }
.rehearsal-task code { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rehearsal button { display: inline-flex; align-items: center; gap: 5px; padding: 6px 8px; border: 1px solid #635438; border-radius: 5px; background: #302a22; color: #ffdc9a; font: inherit; font-size: 12px; }
.rehearsal button:not(:disabled) { cursor: pointer; }
.rehearsal button:disabled { opacity: .5; }
.rehearsal button:enabled:hover, .rehearsal button:focus-visible { border-color: #f1c16e; }
.rehearsal-metrics { display: flex; flex-wrap: wrap; gap: 12px; margin: 0; font-size: 12px; }
.rehearsal-metrics dd { margin: 2px 0 0; font-variant-numeric: tabular-nums; }
</style>
