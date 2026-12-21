<script setup lang="ts">
import ContextHelp from '@/components/common/ContextHelp.vue'
import { computed, ref } from 'vue'
import { Play, RotateCcw, Square, Upload } from '@lucide/vue'

import { useWaypointRehearsalStore } from '@/stores/waypointRehearsal'
import type { MapCoordinate } from '@/types/groundStationMap'
import type { GroundPlan } from '@/utils/groundStationPlan'
import { prepareWaypointRehearsal } from '@/utils/waypointRehearsal'
import { hasCustomMissionParameters } from '@/utils/groundStationMission'

const props = defineProps<{ plan: GroundPlan; selectedId: string | null }>()
const emit = defineEmits<{ center: [value: MapCoordinate] }>()
const rehearsal = useWaypointRehearsalStore()
const operationError = ref('')

// Both local start paths rehearse the same route. Real upload checks belong to the transfer panel.
const preparation = computed(() => {
  try {
    const route = prepareWaypointRehearsal(props.plan)
    return { count: route.legs.filter(leg => !leg.returning).length, error: '' }
  } catch (error) {
    return { count: 0, error: error instanceof Error ? error.message : '无法验证航点草稿。' }
  }
})
const routeOnly = computed(() => props.plan.fence.length || props.plan.rally.length
  || props.plan.items.some(item => item.kind === 'roi') || hasCustomMissionParameters(props.plan))
const running = computed(() => rehearsal.session?.phase === 'RUNNING')
const canStart = computed(() => rehearsal.session?.phase === 'UPLOADED' && !rehearsal.draftOutdated)
const canUpload = computed(() => !preparation.value.error && !running.value && !canStart.value)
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

function startAutoTest() {
  if (running.value || preparation.value.error) return
  perform(() => {
    // Browser-only rehearsal: these store actions never call a flight-control API.
    rehearsal.upload()
    rehearsal.start()
    if (rehearsal.session) emit('center', rehearsal.session.route.takeoff)
  })
}
</script>

<template>
  <section class="rehearsal" aria-labelledby="waypoint-rehearsal-title">
    <div class="rehearsal-options">
    <header>
      <h2 id="waypoint-rehearsal-title">本地航点演练</h2>
      <ContextHelp title="本地演练说明">
        <p><strong>快速预演</strong>设置起飞点和航点后，点击“开始本地演练”。开启任务后返航时，演练会模拟返回规划起点。</p>
        <p><strong>分步预演</strong>先点“上传到演练”，再点“模拟起飞”。选中航点可演练到该点。修改草稿后需重新上传到演练。</p>
        <p><strong>演练范围</strong>预演会忽略围栏、集结点、兴趣点和自定义参数，不向设备发指令，也无法验证飞控和避障能力。实机状态请查看“飞行监控”。</p>
      </ContextHelp>
    </header>
    <div class="auto-test" data-testid="auto-route-test">
      <p v-if="preparation.error" role="alert">{{ preparation.error }}</p>
      <p v-else-if="routeOnly">仅演练航线，其他设置不参与。</p>
      <button type="button" title="启动本地航点演练（不发指令）" :disabled="running || !!preparation.error" @click="startAutoTest">开始本地演练</button>
      <p>{{ preparation.error ? '仅本地模拟' : `草稿 ${preparation.count} 个航点` }} · 不发指令</p>
    </div>
    </div>
    <p role="status" class="rehearsal-feedback rehearsal-status">{{ statusText }}</p>
    <p v-if="rehearsal.session" class="rehearsal-task">
      <span>任务编号</span>
      <code :title="rehearsal.session.id">{{ rehearsal.session.id }}</code>
    </p>
    <p v-if="rehearsal.draftOutdated" class="rehearsal-feedback">
      草稿已修改，下次起飞前请重新上传。黄色虚线为上次上传的演练航线。
    </p>
    <p v-if="rehearsal.storageIssue" role="alert" class="rehearsal-feedback">{{ rehearsal.storageIssue }}</p>
    <p v-if="operationError" role="alert" class="rehearsal-feedback">{{ operationError }}</p>
    <div class="rehearsal-actions">
      <button type="button" class="step-button" :disabled="!canUpload" @click="perform(rehearsal.upload)">
        <Upload :size="14" aria-hidden="true" />上传到演练
      </button>
      <button type="button" class="step-button" :disabled="!canStart" @click="start()">
        <Play :size="14" aria-hidden="true" />模拟起飞
      </button>
      <button v-if="selectedWaypointId" type="button" class="step-button" :disabled="!canStart" @click="start(selectedWaypointId)">
        演练至所选航点
      </button>
      <button v-if="running" type="button" class="stop-rehearsal" @click="perform(rehearsal.abort)">
        <Square :size="14" aria-hidden="true" />中止演练
      </button>
      <button v-else-if="rehearsal.session" type="button" class="step-button" @click="perform(rehearsal.clear)">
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
.rehearsal, .rehearsal-options { display: grid; min-width: 0; gap: 7px; }
.rehearsal { border-radius: 8px; border: 1px solid #41474d; background: #1b1f23; padding: 10px; }
.task-collapsed .rehearsal-options, .task-collapsed .step-button, .task-collapsed .rehearsal-task,
.task-collapsed .rehearsal-actions:not(:has(.stop-rehearsal)), .task-collapsed:not(:has(.rehearsal-task, > p[role="alert"])) { display: none; }
.task-collapsed .rehearsal-status::before { content: "本地演练 · "; }
.rehearsal .stop-rehearsal { color: #ff989e; background: #44252a; border-color: #7f424d; }
.rehearsal header, .rehearsal-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.rehearsal header { justify-content: space-between; }
.rehearsal h2 { margin: 0; font-size: 14px; }
.rehearsal header span, .rehearsal-feedback { color: #f2cd78; font-size: 12px; }
.rehearsal p { margin: 0; font-size: 12px; line-height: 1.5; }
.rehearsal p:not(.rehearsal-feedback), .rehearsal dt { color: #b0b8bf; }
.rehearsal-task { display: flex; gap: 8px; min-width: 0; }
.rehearsal-task span { flex: none; }
.rehearsal-task code { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rehearsal button { display: inline-flex; align-items: center; gap: 5px; padding: 6px 8px; border: 1px solid #41474d; border-radius: 5px; background: #453d2c; color: #f2cd78; font: inherit; font-size: 12px; }
.rehearsal button:not(:disabled) { cursor: pointer; }
.rehearsal button:enabled:hover, .rehearsal button:focus-visible { border-color: #f2cd78; }
.rehearsal-metrics { display: flex; flex-wrap: wrap; gap: 12px; margin: 0; font-size: 12px; }
.rehearsal-metrics dd { margin: 2px 0 0; font-variant-numeric: tabular-nums; }
.auto-test { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; padding: 8px 0; border-block: 1px solid #41474d; }
.auto-test button:enabled { color: #102027; background: #f2cd78; }
.auto-test p:not([role='status']) { flex-basis: 100%; }
.auto-test p[role='status'] { font-size: 11px; }

.rehearsal p[role='alert'] { color: #ff989e; }
</style>
