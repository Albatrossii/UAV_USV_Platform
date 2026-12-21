<script setup lang="ts">
import { Maximize2, Minimize2 } from '@lucide/vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { San60State } from '@/types/san60'
import { localEdition } from '@/portable/edition'
import { createView, loadPlotly, plotConfig, scenePlot, spectrumPlot, type Layers, type PlotlyApi } from './plot'

const props = defineProps<{ state: San60State | null; layers: Layers; label: string; stale: boolean }>()
const simulated = computed(() => props.state?.mode === 'demo' || props.state?.latest?.source === 'simulation')
const scene = ref<HTMLElement>(), spectrum = ref<HTMLElement>()
const error = ref(''), ready = ref(false)
const view = createView()
let plotly: PlotlyApi | undefined, observer: ResizeObserver | undefined
let disposed = false, drawing = false, pending = false, interactionUntil = 0, pointerActive = false, bound = false
let timer: ReturnType<typeof setTimeout> | undefined
let lastScene = '', lastSpectrum = ''
let initialFit = false
async function draw() {
  pending = true
  if (drawing || !plotly || !props.state || disposed) return
  if (pointerActive || performance.now() < interactionUntil) {
    clearTimeout(timer); timer = setTimeout(draw, 100); return
  }
  drawing = true; pending = false
  const state = props.state
  try {
    if (!initialFit && state.spatial?.track.length) {
      // RTK positioning is visualized at centimetre scale until a larger route is observed.
      view.fit(state.spatial.track.map(sample => sample.p), 1, .5); initialFit = true
    }
    const sceneKey = JSON.stringify([state.spatial, props.layers, view.scene()])
    const spectrumKey = JSON.stringify([state.latest?.time, state.latest?.sequence, state.band, !!state.latest])
    if (sceneKey !== lastScene && scene.value) {
      const plot = scenePlot(state, props.layers, view)
      await plotly.react(scene.value, plot.traces, plot.layout, plotConfig)
      lastScene = sceneKey
      if (!bound && !disposed) {
        const graph = scene.value as HTMLElement & { on: (event: string, listener: (value: Record<string, unknown>) => void) => void }
        graph.on('plotly_relayout', view.capture); graph.on('plotly_relayouting', view.capture); bound = true
      }
    }
    if (spectrumKey !== lastSpectrum && spectrum.value && !disposed) {
      const plot = spectrumPlot(state)
      await plotly.react(spectrum.value, plot.traces, plot.layout, plotConfig)
      lastSpectrum = spectrumKey
    }
  } catch (reason) { if (!disposed) error.value = reason instanceof Error ? reason.message : '绘图失败' }
  finally {
    drawing = false
    if (disposed) { if (scene.value) plotly.purge(scene.value); if (spectrum.value) plotly.purge(spectrum.value) }
    else if (pending) void draw()
  }
}
function fit() {
  const space = props.state?.spatial
  const points = [...(space?.track || []).map(sample => sample.p), ...(space?.cells || []), ...(space?.field || [])]
  if (space?.source) points.push(space.source.p)
  view.fit(points, Math.max(.5, (space?.voxel_size || .1) * 2), Math.max(.25, space?.voxel_size || .1))
  lastScene = ''
}
function resetView() { fit(); void draw() }
async function saveImage(width = 1920) {
  if (!plotly || !scene.value || !ready.value) throw new Error('三维图尚未就绪')
  await plotly.downloadImage(scene.value, { format: 'png', filename: `SAN60_${props.label}空间态势`, width, height: Math.round(width * 9 / 16) })
}
function resize() {
  if (!plotly || !ready.value) return
  for (const node of [scene.value, spectrum.value]) {
    if (node?.clientWidth && node.clientHeight && node.classList.contains('js-plotly-plot')) {
      plotly.Plots.resize(node)
    }
  }
}
const enlarged = ref<'scene' | 'spectrum' | null>(null)
function closeEnlarged(event: KeyboardEvent) {
  if (event.key === 'Escape') enlarged.value = null
}
function release() { pointerActive = false; interactionUntil = performance.now() + 250; if (pending) void draw() }
function beginInteraction() { pointerActive = true }
function wheelInteraction() { interactionUntil = performance.now() + 300 }
async function initialize() {
  error.value = ''
  try { plotly = await loadPlotly(); if (!disposed) { ready.value = true; await draw() } }
  catch (reason) { if (!disposed) error.value = reason instanceof Error ? reason.message : '绘图库加载失败' }
}
watch(() => [props.state, props.layers], () => { void draw() }, { deep: true })
watch(() => props.state, state => { if (state && !plotly) void initialize() })
onMounted(() => {
  window.addEventListener('keydown', closeEnlarged)
  if (!localEdition) void initialize()
  observer = new ResizeObserver(resize)
  if (scene.value) observer.observe(scene.value)
  if (spectrum.value) observer.observe(spectrum.value)
  window.addEventListener('pointerup', release); window.addEventListener('pointercancel', release); window.addEventListener('blur', release)
  window.addEventListener('uav-usv:viewport-transition-end', resize)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', closeEnlarged)
  disposed = true; clearTimeout(timer); observer?.disconnect()
  window.removeEventListener('pointerup', release); window.removeEventListener('pointercancel', release); window.removeEventListener('blur', release)
  window.removeEventListener('uav-usv:viewport-transition-end', resize)
  if (plotly && !drawing) { if (scene.value) plotly.purge(scene.value); if (spectrum.value) plotly.purge(spectrum.value) }
})
defineExpose({ resetView, saveImage })
</script>

<template>
  <div class="plots">
    <section class="spectrum-card" :class="{ enlarged: enlarged === 'spectrum' }">
      <header>
        <h2>{{ label }}二维频谱</h2>
        <button :aria-label="enlarged === 'spectrum' ? '还原频谱' : '放大频谱'"
                @click="enlarged = enlarged === 'spectrum' ? null : 'spectrum'">
          <Minimize2 v-if="enlarged === 'spectrum'" :size="16" /><Maximize2 v-else :size="16" />
        </button>
      </header>
      <div ref="spectrum" class="spectrum" aria-label="二维频谱图" />
      <div v-if="!state?.latest" class="empty">{{ localEdition ? '连接平台后可查看频谱' : '暂无频谱数据' }}</div>
      <footer>
        <span>{{ state?.latest?.bins?.toLocaleString() ?? '—' }} 个频点</span>
        <span class="band">目标频段 {{ state?.band?.join('–') ?? '—' }} MHz</span>
      </footer>
    </section>
    <section class="scene-card" :class="{ enlarged: enlarged === 'scene' }">
      <header>
        <h2>{{ label }}三维空间分布</h2>
        <button @click="resetView">重置视角</button>
        <button :aria-label="enlarged === 'scene' ? '还原三维图' : '放大三维图'"
                @click="enlarged = enlarged === 'scene' ? null : 'scene'">
          <Minimize2 v-if="enlarged === 'scene'" :size="16" /><Maximize2 v-else :size="16" />
        </button>
      </header>
      <div ref="scene" class="scene" aria-label="三维电磁态势图" @pointerdown="beginInteraction" @wheel.passive="wheelInteraction" />
      <div v-if="!state?.spatial?.track.length && !state?.spatial?.cells.length" class="empty">
        {{ localEdition ? '暂无空间数据' : state?.gnss?.valid && !stale ? '等待定位与频谱时间同步' : '暂无有效定位' }}
      </div>
      <footer>
        <span>{{ stale && state?.latest ? '历史数据' : simulated ? '模拟数据' : state?.spatial?.reason || '轨迹与功率' }}</span>
        <span>ENU · cm</span>
      </footer>
    </section>
    <div v-if="error" class="plot-error" role="alert">{{ error }} <button @click="initialize">重试绘图</button></div>
  </div>
</template>

<style scoped>
.plots {
  display: grid;
  grid-template-columns: minmax(0, 1.04fr) minmax(0, 1fr);
  grid-template-rows: clamp(var(--san-plot-min-height, 306px), calc(100dvh - var(--san-reserved-height, 280px)), 800px);
  gap: 10px;
  min-width: 0;
}
.plots section {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  position: relative;
  min-width: 0;
  overflow: hidden;
  box-shadow: 0 4px 16px #02131640;
  border: 1px solid #294953;
  border-radius: 10px;
  background: #0b2026;
}
.plots .enlarged {
  position: fixed;
  inset: 2vh 2vw;
  z-index: 1200;
  box-shadow: 0 0 0 100vmax #101931b3;
}
header, footer { display: flex; align-items: center; gap: 8px; padding: 7px 12px; }
header { border-bottom: 1px solid #294953; }
h2 { margin: 0 auto 0 0; color: #e8f7f6; font-size: 15px; font-weight: 600; }
button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 30px;
  border: 1px solid #294953;
  border-radius: 6px;
  background: #0e2a31;
  color: #c8e0e2;
  font-size: 12px;
  cursor: pointer;
  padding: 5px 8px;
}
button:hover, button:focus-visible { color: #61dfd1; border-color: #61dfd1; }
.scene, .spectrum { background: #0b2026; min-height: 0; min-width: 0; width: 100%; height: 100%; }
footer {
  justify-content: space-between;
  flex-wrap: wrap;
  border-top: 1px solid #294953;
  color: #90b2b8;
  font-size: 12px;
  line-height: 1.5;
}
.band { color: #61dfd1; }
.empty {
  position: absolute;
  inset: 50% auto auto 50%;
  transform: translate(-50%, -50%);
  background: #0b2026f5;
  padding: 10px 14px;
  border-radius: 6px;
  text-align: center;
  color: #c8e0e2;
  font-size: 13px;
  pointer-events: none;
}
.plot-error { grid-column: 1 / -1; align-self: start; color: #ff989e; }
@container readings (max-width: 690px) {
  header, footer { padding-inline: 8px; gap: 5px; }
  h2 { font-size: 13px; }
  button { padding-inline: 6px; }
  footer { font-size: 11px; }
}
@container readings (max-width: 560px) {
  .plots { grid-template-columns: minmax(0, 1fr); grid-template-rows: repeat(2, clamp(300px, 44dvh, 460px)); }
}
/* Plotly paints transparent graphs with light axes on a dark canvas. */
.plots :is(.scene, .spectrum):empty {
  background: linear-gradient(#224ed609 1px, transparent 1px),
              linear-gradient(90deg, #224ed609 1px, transparent 1px), #0e2a31;
  background-size: 32px 32px;
}
.empty { border: 1px solid #294953; }
</style>
