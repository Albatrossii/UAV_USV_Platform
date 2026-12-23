<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from 'vue'
import type { AlgorithmRuntimeFrame } from '@/types/mission'
import type { Labels } from '@/api/trajectory'
import {
  appendEnemyTracks, emptyEnemyTracks, projectUnityTarget, showsEnemyTracks, stagedIntentResponseLabel,
  intentClassName, intentDisplay, intentResponseLabel, intentSourceLabel, intentStageName,
  type EnemyTrackHistory, type UnityTargetView,
} from '@/utils/enemyIntentPresentation'

const props = defineProps<{
  frame: AlgorithmRuntimeFrame | null
  missionState: string
  trackHistory?: EnemyTrackHistory
  renderedTrackHistory?: EnemyTrackHistory
  targetView?: UnityTargetView | null
  docked?: boolean
  topDown?: boolean
  labels?: Labels
}>()
const history = shallowRef(emptyEnemyTracks())
const gridId = `enemy-track-grid-${useId()}`
const viewportId = `enemy-track-viewport-${useId()}`
const renderedHistory = shallowRef(emptyEnemyTracks())
const result = computed(() => props.frame?.metrics.enemyIntent as Record<string, unknown> | undefined)
const reviewAvailable = computed(() => result.value?.rangeReplay === true
  && result.value.stageIndex === 3 && result.value.responseActive === true
  && result.value.operatorOverride !== true)
const reviewSelected = ref(false)
watch([reviewAvailable, () => props.frame?.runId], ([available]) => {
  reviewSelected.value = available
}, { immediate: true })
const formationReview = computed(() => reviewAvailable.value && reviewSelected.value)
const targetView = computed(() => props.targetView?.runId === props.frame?.runId ? props.targetView : null)
const cameraView = computed(() => props.docked || props.topDown || formationReview.value ? null : targetView.value)
watch(targetView, view => {
  if (!view) return
  const sequence = renderedHistory.value.runId === view.runId ? renderedHistory.value.sequence + 1 : 1
  renderedHistory.value = appendEnemyTracks(renderedHistory.value, { ...view, sequence })
}, { immediate: true, flush: 'sync' })
const frameHistory = computed(() => props.trackHistory && props.trackHistory.runId === props.frame?.runId
  ? props.trackHistory : history.value)
const displayedHistory = computed(() => {
  if (!targetView.value) return frameHistory.value
  const shared = props.renderedTrackHistory
  return shared?.runId === targetView.value.runId ? shared : renderedHistory.value
})
const showTracks = ref(true)
const dockedCollapsed = ref(false)
const floatingCollapsed = ref(false)
const collapsed = computed(() => props.docked ? dockedCollapsed.value : floatingCollapsed.value)

function toggleCollapsed() {
  const current = props.docked ? dockedCollapsed : floatingCollapsed
  current.value = !current.value
}

watch(() => props.docked, docked => {
  if (!docked) floatingCollapsed.value = false
})
const panel = ref<HTMLElement | null>(null)
const position = ref<{ x: number; y: number } | null>(null)
const panelStyle = computed(() => !props.docked && position.value
  ? { left: `${position.value.x}px`, top: `${position.value.y}px`, right: 'auto' } : undefined)
let drag: { id: number; x: number; y: number; left: number; top: number } | null = null
let resizeObserver: ResizeObserver | undefined

function movePanel(x: number, y: number) {
  const element = panel.value
  const parent = element?.offsetParent as HTMLElement | null
  if (!element || !parent) return
  const next = {
    x: Math.max(0, Math.min(x, parent.clientWidth - element.offsetWidth)),
    y: Math.max(0, Math.min(y, parent.clientHeight - element.offsetHeight)),
  }
  if (position.value?.x !== next.x || position.value?.y !== next.y) position.value = next
}
function startDrag(event: PointerEvent) {
  if (props.docked || event.button !== 0 || (event.target as HTMLElement).closest('button')) return
  const element = panel.value
  if (!element) return
  drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: element.offsetLeft, top: element.offsetTop }
  const header = event.currentTarget as HTMLElement
  header.setPointerCapture(event.pointerId)
  event.preventDefault()
  event.stopPropagation()
}
function dragPanel(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.id) return
  movePanel(drag.left + event.clientX - drag.x, drag.top + event.clientY - drag.y)
  event.preventDefault()
  event.stopPropagation()
}
function stopDrag(event: PointerEvent) {
  if (event.pointerId !== drag?.id) return
  drag = null
  const header = event.currentTarget as HTMLElement
  if (header.hasPointerCapture(event.pointerId)) header.releasePointerCapture(event.pointerId)
}
function moveWithKeyboard(event: KeyboardEvent) {
  if (props.docked || event.target !== event.currentTarget || !panel.value) return
  if (event.key === 'Home') {
    position.value = null
    event.preventDefault()
    return
  }
  const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key]
  if (!delta) return
  const step = event.shiftKey ? 40 : 10
  movePanel(panel.value.offsetLeft + delta[0]! * step, panel.value.offsetTop + delta[1]! * step)
  event.preventDefault()
}
watch([panel, () => props.docked], ([element, docked]) => {
  resizeObserver?.disconnect()
  if (docked || !element || typeof ResizeObserver === 'undefined') return
  resizeObserver = new ResizeObserver(() => {
    if (position.value) movePanel(position.value.x, position.value.y)
  })
  resizeObserver.observe(element)
  if (element.offsetParent) resizeObserver.observe(element.offsetParent)
}, { flush: 'post' })
const receivedAt = ref(0)
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | undefined
watch(() => props.frame, frame => {
  if (!frame || (renderedHistory.value.runId && renderedHistory.value.runId !== frame.runId)) {
    renderedHistory.value = emptyEnemyTracks()
  }
  if (!frame) { history.value = emptyEnemyTracks(); receivedAt.value = 0; return }
  if (frame.runId === history.value.runId && frame.sequence <= history.value.sequence) return
  history.value = appendEnemyTracks(history.value, frame)
  receivedAt.value = Date.now()
}, { immediate: true, flush: 'sync' })
onMounted(() => { timer = setInterval(() => { now.value = Date.now() }, 500) })
onBeforeUnmount(() => { clearInterval(timer); resizeObserver?.disconnect(); drag = null })
const intentEnabled = computed(() => result.value?.enabled === true)
const visible = computed(() => showsEnemyTracks(props.frame))
const paused = computed(() => props.missionState !== 'RUNNING')
const stale = computed(() => receivedAt.value > 0 && now.value - receivedAt.value > 2500)
const captureComplete = computed(() => Number(props.frame?.metrics.threatCount) > 0
  && Number(props.frame?.metrics.capturedThreatCount) >= Number(props.frame?.metrics.threatCount))
const live = computed(() => !paused.value && !stale.value && !captureComplete.value
  && result.value?.responseComplete !== true)
const status = computed(() => {
  if (props.missionState === 'COMPLETED' || captureComplete.value) return '演示完成'
  if (reviewAvailable.value && result.value?.responseComplete === true) return '队形演示已结束'
  if (props.missionState === 'PAUSED') return '演示已暂停'
  if (stale.value && !paused.value) return '等待新轨迹数据'
  if (result.value?.continuousDisplay === true) return '持续队形演示'
  if (reviewAvailable.value && result.value?.finalFormationReady === false) return '等待设备就位'
  if (!intentEnabled.value) return '意图识别未启用'
  if (result.value?.status === 'WAITING' && props.missionState !== 'RUNNING')
    return props.docked ? '场景预览 · 待观测' : '场景预览 · 点击“编队护航（H）”启动观测'
  return ({ WAITING: props.frame?.metrics.startupState === 'forming' ? '编队中 · 完成后观测' : '等待护航编队启动',
    OBSERVING: '轨迹观测中', CLASSIFYING: intentDisplay(props.labels, 'ui_zh', 'classifying'), RECOGNIZED: '意图已识别',
    ERROR: '识别未完成', CANCELLED: '观测已取消' } as Record<string, string>)[String(result.value?.status)] ?? '等待识别数据'
})
const action = computed(() => {
  if (result.value?.class_id) {
    const name = intentStageName(result.value, props.labels)
    return name && result.value.responseActive ? `${result.value.stageIndex}/3 · ${name}`
      : intentResponseLabel(result.value, props.labels)
  }
  if (result.value?.operatorOverride) return '人工接管'
  const stagedResponse = stagedIntentResponseLabel(result.value)
  if (stagedResponse) return stagedResponse
  if (result.value?.pendingAction) return '等待目标进入感知范围'
  return ({ capture: '协同围捕', guard: '守卫拦阻', escort: '护航监视', manual: '等待人工指令' } as Record<string, string>)[String(result.value?.responseAction)] ?? '等待模型判别'
})
const progress = computed(() => Math.min(100, Math.max(0, Number(result.value?.progress) || 0)))
const protectedTarget = computed(() => ((formationReview.value ? props.frame?.targets : targetView.value?.targets)
  ?? props.frame?.targets)
  ?.find(t => t.type === 'ESCORT_TARGET' && t.visible !== false && Number.isFinite(t.x) && Number.isFinite(t.y)))
const reviewAgents = computed(() => formationReview.value
  ? (props.frame?.agents ?? []).filter(agent => Number.isFinite(agent.x) && Number.isFinite(agent.y)) : [])
const mapTracks = computed(() => formationReview.value
  ? (props.frame?.targets ?? []).filter(t => t.type === 'THREAT_TARGET' && t.visible !== false
      && Number.isFinite(t.x) && Number.isFinite(t.y)).map(target => ({ code: target.code, target, points: [] }))
  : displayedHistory.value.tracks)

const mapWidth = 276
const mapHeight = 196
const mapCenter = { x: 160, y: 112 }
const mapView = computed(() => {
  const points: Array<{ x: number; y: number }> = mapTracks.value.flatMap(track => [...track.points, track.target])
  points.push(...reviewAgents.value)
  const own = protectedTarget.value
  if (own) points.push({ x: own.x, y: own.y })
  if (!points.length) return { x: 0, y: 0, scale: mapHeight / 200 }
  const minX = Math.min(...points.map(p => p.x)), maxX = Math.max(...points.map(p => p.x))
  const minY = Math.min(...points.map(p => p.y)), maxY = Math.max(...points.map(p => p.y))
  const width = Math.max(80, maxX - minX) * 1.25
  const height = Math.max(80, maxY - minY) * 1.25
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2, scale: Math.min(mapWidth / width, mapHeight / height) }
})
const viewport = computed(() => {
  const aspect = cameraView.value?.aspect
  if (!aspect) return { x: 0, y: 0, width: 320, height: 230 }
  const width = Math.min(320, 230 * aspect)
  const height = width / aspect
  return { x: (320 - width) / 2, y: (230 - height) / 2, width, height }
})
function point(p: { x: number; y: number; z?: number }) {
  if (!cameraView.value) return {
    x: mapCenter.x + (p.x - mapView.value.x) * mapView.value.scale,
    y: mapCenter.y - (p.y - mapView.value.y) * mapView.value.scale,
  }
  const position = projectUnityTarget(cameraView.value.projection, p)
  const { x, y, width, height } = viewport.value
  return position && { x: x + position.x * width, y: y + position.y * height }
}
function path(points: Array<{ x: number; y: number }>, z: number) {
  return points.map(p => point({ ...p, z }))
    .map(q => q ? `${q.x.toFixed(1)},${q.y.toFixed(1)}` : '').filter(Boolean).join(' ')
}
function marker(p: { x: number; y: number; z?: number }) {
  const q = point(p)
  return q && q.x >= viewport.value.x && q.x <= viewport.value.x + viewport.value.width
    && q.y >= viewport.value.y && q.y <= viewport.value.y + viewport.value.height ? q : null
}
function markerAngle(target: { x: number; y: number; z: number; heading: number }) {
  if (!cameraView.value) return 90 - target.heading
  const radians = target.heading * Math.PI / 180
  const from = point(target)
  const to = point({ x: target.x + Math.cos(radians), y: target.y + Math.sin(radians), z: target.z })
  return from && to ? 90 + Math.atan2(to.y - from.y, to.x - from.x) * 180 / Math.PI : 0
}
const trackColor = (code: string) => code === 'THREAT-002' ? '#ffcb69' : '#ff716d'
const plottedTracks = computed(() => mapTracks.value.map(track => ({
  ...track,
  marker: marker(track.target),
  start: track.points[0] ? marker({ ...track.points[0], z: track.target.z }) : null,
  angle: markerAngle(track.target),
})))
const plottedAgents = computed(() => reviewAgents.value.flatMap(agent => {
  const position = marker(agent)
  return position ? [{ ...agent, marker: position }] : []
}))
const protectedMarker = computed(() => protectedTarget.value ? marker(protectedTarget.value) : null)
const distance = (points: Array<{ x: number; y: number }>) => points.reduce((sum, p, i) =>
  sum + (i ? Math.hypot(p.x - points[i - 1]!.x, p.y - points[i - 1]!.y) : 0), 0)
</script>

<template>
  <section v-if="visible" ref="panel" class="intent-telemetry" :style="panelStyle"
    :class="{ live, collapsed, docked }"
    :aria-label="docked ? '敌艇轨迹小图' : '敌艇轨迹与意图态势'">
    <header :tabindex="docked ? undefined : 0"
      :aria-label="docked ? undefined : '拖动轨迹窗口，方向键移动，Home 键复位'"
      :title="docked ? undefined : '拖动标题栏移动窗口，Home 键复位'"
      @pointerdown="startDrag" @pointermove="dragPanel" @pointerup="stopDrag" @pointercancel="stopDrag" @lostpointercapture="drag = null"
      @keydown="moveWithKeyboard"><div><span class="signal" /> <strong>{{ docked ? '敌艇轨迹小图' : '敌艇轨迹与意图' }}</strong></div>
      <button v-if="!docked && position" type="button" aria-label="复位轨迹窗口" @click="position = null">复位</button>
      <button type="button" :aria-expanded="!collapsed" @click="toggleCollapsed">{{ collapsed ? '展开' : '收起' }}</button>
    </header>
    <template v-if="!collapsed">
      <div class="intent-status"><b>{{ status }}</b><span>{{ frame?.metrics.simulationPlaybackRate ?? 1 }}× 演示</span></div>
      <div v-if="(!docked || formationReview) && intentEnabled && result?.status === 'RECOGNIZED'" class="intent-verdict" role="status">
        <strong>{{ intentClassName(result, labels) }} <small>{{ (Number(result.confidence) * 100).toFixed(result.class_id ? 2 : 1) }}%</small></strong><span>{{ action }}</span>
      </div>
      <div v-else-if="!docked && intentEnabled" class="intent-observation"><span>{{ result?.status === 'WAITING' && missionState !== 'RUNNING' ? '预览中 · 观测尚未开始' : `观测 ${result?.observedFrames ?? 0}/${result?.windowLength ?? 32} 帧` }}</span>
        <progress :value="progress" max="100" aria-label="主画面意图观测进度" />
      </div>
      <svg viewBox="0 0 320 230" role="img" :aria-label="formationReview ? '当前队形实际位置俯视图' : cameraView ? '与 Unity 主画面同视角的敌艇轨迹' : '正北朝上的敌艇轨迹平面图'">
        <defs>
          <pattern :id="gridId" width="28" height="28" patternUnits="userSpaceOnUse"><path d="M28 0H0V28" fill="none" stroke="#28505b" stroke-width=".5" /></pattern>
          <clipPath :id="viewportId"><rect v-bind="viewport" /></clipPath>
        </defs>
        <rect v-bind="viewport" :fill="`url(#${gridId})`" />
        <text x="10" y="18" class="north">{{ formationReview ? '队形俯视 · 实际位置' : cameraView ? 'Unity 主视角' : '北 ↑ · 俯视' }}</text>
        <text v-if="!cameraView" x="310" y="220" text-anchor="end" class="scale">横向视域 {{ (320 / mapView.scale).toFixed(0) }} m</text>
        <g v-for="track in plottedTracks" :key="track.code" :style="{ color: trackColor(track.code) }">
          <g v-if="showTracks && !formationReview" :clip-path="`url(#${viewportId})`">
            <polyline :points="path(track.points, track.target.z)" fill="none" stroke="currentColor" stroke-width="2" opacity=".7" :data-track="track.code" />
            <polyline v-if="cameraView" :points="path(track.points.slice(-20), track.target.z)" class="track-recent" fill="none" stroke="currentColor" stroke-width="3" />
            <circle v-if="track.start" :cx="track.start.x" :cy="track.start.y" r="2.5" fill="currentColor" opacity=".55" />
          </g>
          <g v-if="track.marker" :data-target-code="track.code" :transform="`translate(${track.marker.x},${track.marker.y})`">
            <circle class="track-pulse" r="11" fill="none" stroke="currentColor" opacity=".45" />
            <path d="M0 -7 L5 5 L0 3 L-5 5 Z" fill="currentColor" :transform="`rotate(${track.angle})`" />
            <text :x="track.marker.x > 235 ? -8 : 8" :y="track.marker.y < 27 ? 15 : -7"
              :text-anchor="track.marker.x > 235 ? 'end' : 'start'">{{ track.code }}</text>
          </g>
        </g>
        <g v-for="agent in plottedAgents" :key="agent.code" :data-formation-agent="agent.code"
          :transform="'translate(' + agent.marker.x + ',' + agent.marker.y + ')'" class="formation-agent"
          :class="agent.type.toLowerCase()">
          <path v-if="agent.type === 'UAV'" d="M-4 -4L4 4M-4 4L4 -4" fill="none" stroke="currentColor" stroke-width="2" />
          <rect v-else x="-4.5" y="-3" width="9" height="6" rx="2" fill="currentColor" />
          <text :x="agent.marker.x > 235 ? -7 : 7" y="12"
            :text-anchor="agent.marker.x > 235 ? 'end' : 'start'">{{ agent.code }}</text>
        </g>
        <g v-if="protectedMarker" class="escort-marker" :transform="`translate(${protectedMarker.x},${protectedMarker.y})`">
          <circle r="4" fill="#65e5dc" />
          <text :x="protectedMarker.x > 255 ? -8 : 8" y="4" :text-anchor="protectedMarker.x > 255 ? 'end' : 'start'">护航目标</text>
        </g>
        <text v-if="!mapTracks.length" x="160" y="120" text-anchor="middle" class="empty">等待已观测敌艇位置</text>
      </svg>
      <div v-if="result?.rangeReplay === true && result.stageIndex === 2 && result.guardFormationReady === false"
        class="formation-review-note" role="status">弧形守卫 · 设备尚未全部就位</div>
      <div v-if="formationReview && result?.finalFormationReady === false"
        class="formation-review-note" role="status">{{ result.responseComplete === true ? '演示已结束' : result.continuousDisplay === true ? '持续演示' : '等待设备就位' }} · 部分设备位置受安全间距限制</div>
      <div class="track-tools"><span>{{ formationReview ? '仿真实际位置' : targetView ? 'Unity 已接收' : live ? '轨迹更新中' : '轨迹保持' }} · #{{ formationReview ? frame?.sequence : targetView?.sequence ?? frame?.sequence ?? 0 }}</span>
        <button v-if="reviewAvailable" type="button" :aria-pressed="formationReview" @click="reviewSelected = !reviewSelected">
          {{ formationReview ? '查看轨迹' : '队形俯视' }}
        </button>
        <button v-if="!formationReview" type="button" :aria-pressed="showTracks" @click="showTracks = !showTracks">{{ showTracks ? '隐藏轨迹' : '显示轨迹' }}</button>
      </div>
      <div v-if="!formationReview" class="track-records"><div v-for="track in displayedHistory.tracks" :key="track.code">
        <b :style="{ color: trackColor(track.code) }">{{ track.code }}</b><span>航迹 {{ distance(track.points).toFixed(0) }} m</span>
      </div></div>
      <footer>{{ intentEnabled && result ? intentSourceLabel(result, labels) : '独立仿真 · 已显示船位' }}</footer>
    </template>
  </section>
</template>

<style scoped>
.formation-agent.uav { color: #77d9f6; }
.formation-agent.usv { color: #8ce6cd; }
.formation-agent text { font-size: 9px; }
.formation-review-note { margin: 6px 10px 0; padding: 5px 7px; color: #fac28c; background: #392c20; border-radius: 4px; }
.intent-telemetry{position:absolute;z-index:35;top:14px;left:14px;width:min(320px,42%);max-height:calc(100% - 28px);overflow:auto;box-sizing:border-box;color:#deeeed;background:#071d26ed;border:1px solid #39636c;border-radius:9px;box-shadow:0 12px 30px #0005;backdrop-filter:blur(10px);font-size:11px}
header{display:flex;align-items:center;justify-content:space-between;padding:11px 12px;border-bottom:1px solid #28454f}header>div{display:flex;align-items:center;gap:7px}header strong{font-size:12px}.signal{width:6px;height:6px;border-radius:50%;background:#6f979a}.live .signal{background:#64e5d1;box-shadow:0 0 9px #64e5d1}
button{color:#a0d7d5;background:transparent;border:0;font:inherit;cursor:pointer;padding:4px}button:hover{color:white}.intent-status{display:flex;justify-content:space-between;gap:6px;padding:10px 12px 4px}.intent-status b{color:#8edcca;font-size:11px}.intent-status>span{color:#7ea1ac;white-space:nowrap}.intent-verdict{display:flex;align-items:center;justify-content:space-between;padding:7px 12px 10px}.intent-verdict strong{color:#ffcd84;font-size:20px}.intent-verdict small{font-size:11px;font-weight:400}.intent-verdict>span{font-size:10px;color:#bad9d7}.intent-observation{display:grid;gap:6px;padding:8px 12px 10px;color:#8cafb5}progress{width:100%;height:5px;accent-color:#71e9cf}svg{display:block;width:calc(100% - 20px);margin:0 10px;background:#061720;border:1px solid #22414d;border-radius:4px}svg text{fill:currentColor;font-size:10px;paint-order:stroke;stroke:#061720;stroke-width:2px}.north,.scale,.empty{color:#87a9b4}.track-tools{display:flex;justify-content:space-between;align-items:center;padding:6px 12px;color:#7498a2;font-size:10px}.track-records{padding:0 12px 8px;display:grid;gap:5px}.track-records>div{display:flex;justify-content:space-between;font-size:10px}.track-records span{color:#a2bfc0}footer{padding:8px 12px;border-top:1px solid #28454f;color:#7798a2;font-size:9px}.live .track-pulse{transform-origin:center;animation:track-pulse 1.8s ease-out infinite}.live .track-recent{stroke-dasharray:6 3;animation:track-flow 1.8s linear infinite}@keyframes track-pulse{from{r:5;opacity:.7}to{r:15;opacity:0}}@keyframes track-flow{to{stroke-dashoffset:-18}}
@media(max-width:700px){.intent-telemetry{left:8px;top:8px;width:240px;max-width:50%}header{padding:8px}header strong{font-size:10px}.track-records{display:none}}@media(prefers-reduced-motion:reduce){.live .track-pulse,.live .track-recent{animation:none}}
.intent-telemetry{scrollbar-width:thin;scrollbar-color:#3b6573 transparent}
header{cursor:grab;touch-action:none;user-select:none}header:active{cursor:grabbing}header:focus-visible{outline:2px solid #78e9ca;outline-offset:-2px}
@media(max-height:800px){
  .intent-telemetry{width:min(290px,38%)}
  header{padding:7px 10px}
  .intent-status{padding:6px 10px 2px}
  .intent-observation{padding:5px 10px 7px;gap:4px}
  .intent-verdict{padding:4px 10px 6px}
  svg{height:145px}
  .track-tools{padding:3px 10px}
  .track-records{display:none}
  footer{padding:5px 10px;font-size:8px}
}
.intent-telemetry.docked {
  position: static;
  width: 100%;
  min-width: 0;
  max-width: none;
  max-height: none;
  overflow: hidden;
  border-color: #1e444d;
  border-radius: 6px;
  background: #0b2026;
  box-shadow: none;
  backdrop-filter: none;
}
.docked header {
  min-height: 34px;
  padding: 5px 8px;
  border-color: #1e444d;
  background: #102930;
  cursor: default;
  touch-action: auto;
  user-select: auto;
}
.docked header strong { font-size: 11px; }
.docked header button { flex: 0 0 auto; }
.docked .intent-status { align-items: center; gap: 5px; padding: 6px 8px 4px; }
.docked svg { width: calc(100% - 16px); height: auto; max-height: 180px; margin: 0 8px; }
.docked svg text { font-size: 12px; }
.docked .track-tools { padding: 4px 8px; }
.docked .track-records { display: grid; padding: 0 8px 6px; }
.docked footer { padding: 5px 8px; border-color: #1e444d; font-size: 9px; }
</style>
