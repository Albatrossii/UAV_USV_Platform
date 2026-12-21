<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { Database, RefreshCw, X } from '@lucide/vue'
import { inspectTileCache, tileCapacity } from '@/services/mapTileCache'
import { coverageAt, mapScale, type TileLayer, type Viewport } from './mapCoverage'

const props = defineProps<{
  layer: TileLayer
  view: Viewport
  latitude: number
  bundled?: ReadonlySet<string>
  failed: ReadonlySet<string>
}>()
const emit = defineEmits<{ zoom: [zoom: number] }>()
const dialog = ref<HTMLDialogElement>()
const opened = ref(false)
const loading = ref(false)
const unavailable = ref(false)
const snapshot = shallowRef({ entries: new Set<string>(), bytes: 0 })
const layerName = computed(() => ({ gaode: '高德卫星图', sentinel: 'Sentinel-2', street: '街道底图' })[props.layer])
const size = computed(() => snapshot.value.bytes >= 1048576
  ? (snapshot.value.bytes / 1048576).toFixed(1) + ' MiB' : Math.ceil(snapshot.value.bytes / 1024) + ' KiB')
function coverage(zoom: number) {
  return coverageAt(props.layer, { ...props.view, zoom }, snapshot.value.entries, props.bundled, props.failed)
}
const current = computed(() => coverage(props.view.zoom))
const levels = computed(() => {
  const max = props.layer === 'gaode' ? 18 : 19
  return Array.from({ length: max + 1 }, (_, z) => coverage(z)).filter(row =>
    row.available > 0 || row.zoom === props.view.zoom)
    .reverse()
})
async function refresh() {
  if (loading.value) return
  loading.value = true
  unavailable.value = false
  try { snapshot.value = await inspectTileCache() }
  catch {
    unavailable.value = true
    snapshot.value = { entries: new Set(), bytes: 0 }
  } finally { loading.value = false }
}
function open() {
  opened.value = true
  dialog.value?.showModal()
  void refresh()
}
function selectLevel(zoom: number) {
  dialog.value?.close()
  if (zoom !== props.view.zoom) emit('zoom', zoom)
}
</script>

<template>
  <button class="cache-trigger" type="button" title="地图缓存" aria-label="地图缓存" aria-haspopup="dialog" @click="open">
    <Database :size="15" /><span>缓存</span>
  </button>
  <Teleport to="body">
    <dialog ref="dialog" aria-label="地图缓存" class="cache-sheet" @close="opened = false" @click.self="dialog?.close()">
      <header>
        <Database :size="18" /><strong>地图缓存</strong>
        <button type="button" :disabled="loading" aria-label="刷新缓存统计" title="刷新缓存统计" @click="refresh"><RefreshCw :size="16" /></button>
        <button type="button" aria-label="关闭地图缓存" @click="dialog?.close()"><X :size="19" /></button>
      </header>
      <section v-if="loading" role="status">正在检查本机图块…</section>
      <section v-else-if="opened">
        <div v-if="unavailable" class="warn" role="alert">浏览器存储不可用，仅统计随包底图。</div>
        <div v-else class="usage">
          <div><span>浏览器图块</span><b>{{ snapshot.entries.size }} / {{ tileCapacity }}</b></div>
          <div><span>图像占用</span><b>{{ size }}</b></div>
          <div><span>随包高德图块</span><b>{{ bundled?.size ?? 0 }}</b></div>
        </div>
        <div class="coverage-card">
          <div class="grid-map" aria-hidden="true" :style="{ gridTemplateColumns: 'repeat(' + current.columns + ',1fr)' }">
            <i v-for="(cell,i) in current.cells" :key="i" :class="cell" />
          </div>
          <div>
            <span>{{ layerName }} · Z{{ current.nativeZoom }}</span>
            <strong class="coverage-text" role="status">{{ current.total && current.available === current.total ? '当前视野已覆盖' : '当前视野有缺口' }}</strong>
            <span>{{ current.available }} / {{ current.total }} 张 · 按原始分辨率统计</span>
          </div>
        </div>
        <div class="legend"><span><i class="package" />随包</span><span><i class="browser" />浏览器</span><span><i class="missing" />缺失</span></div>
        <div class="subhead"><strong>同一中心点的覆盖情况</strong><span>点击切换比例尺</span></div>
        <div class="levels">
          <button v-for="row in levels" :key="row.zoom" type="button" :aria-pressed="row.zoom === view.zoom" @click="selectLevel(row.zoom)">
            <span>Z{{ row.zoom }}</span>
            <span>{{ mapScale(latitude, row.zoom).label }}</span>
            <progress :value="row.available" :max="row.total || 1" />
            <span>{{ row.available }} / {{ row.total }}</span>
          </button>
        </div>
        <p v-if="layer === 'sentinel'">Sentinel-2 最高为 Z14，继续放大使用同一层影像。</p>
        <p>浏览时自动缓存。超过上限后分批淘汰最早保存的图块，断网前请刷新核对。</p>
      </section>
    </dialog>
  </Teleport>
</template>

<style scoped>
.cache-trigger, .cache-sheet button { display:flex; align-items:center; justify-content:center; border:0; border-radius:6px; color:#8de4ec; background:#453d2c; cursor:pointer; font:inherit; }
.cache-trigger { gap:4px; padding:5px 6px; white-space:nowrap; }
.cache-trigger:hover, .cache-sheet button:hover { background:#453d2c; }
.cache-sheet { width:min(432px,94vw); max-height:90dvh; padding:0; border:none; border-radius:15px; color:#d4eff2; background: #1b1f23; box-shadow:0 14px 65px #0b255844; overflow:auto; font-size:13px; }
.cache-sheet::backdrop { background:#10284d65; }
.cache-sheet header, .subhead, .legend, .legend span { display:flex; align-items:center; gap:7px; }
.cache-sheet header { position:sticky; top:0; padding:12px 16px; border-bottom:1px solid #41474d; background: #1b1f23; color:#2353c7; }
.cache-sheet header strong { flex:1; font-size:16px; color:#112b49; }
.cache-sheet header button { width:30px; height:30px; }
.cache-sheet section { display:grid; gap:12px; padding:16px; }
.usage { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:6px; }
.usage div { display:grid; gap:4px; }
.usage b { font-size:15px; }
.cache-sheet span, .cache-sheet p { font-size:12px; color:#4c6483; }
.coverage-card { display:flex; align-items:center; gap:14px; padding:12px; border-radius:10px; background:#f3f7fe; }
.grid-map { width:35%; height:78px; display:grid; gap:2px; flex:none; }
.cache-sheet i { display:block; border-radius:2px; }
.package { background:#3166dc; }
.browser { background:#13958e; }
.missing { background:#e1e6ee; box-shadow:inset 0 0 0 1px #c0ccdb; }
.coverage-text { display:block; margin:4px 0; font-size:15px; }
.legend { justify-content:center; gap:20px; }
.legend i { width:11px; height:11px; }
.subhead { justify-content:space-between; margin-top:3px; }
.levels { display:grid; gap:3px; max-height:min(200px,34dvh); overflow:auto; }
.levels button { display:grid; grid-template-columns:36px 70px 1fr 60px; min-height:32px; gap:5px; background: #1b1f23; text-align:left; padding:4px 8px; }
.levels button[aria-pressed=true] { background:#eaf1ff; font-weight:bold; }
.levels button span:last-child { text-align:right; }
.levels progress { width:100%; height:9px; min-width:0; accent-color:#2761d8; }
.cache-sheet p { margin:0; line-height:1.55; }
.warn { color:#984001; }
@container (max-width: 490px) { .cache-trigger span { display:none; } }
@media (max-height: 640px) {
  .cache-sheet header { padding:8px 16px; }
  .cache-sheet section { gap:8px; padding:12px 16px; }
  .coverage-card { padding:9px 12px; }
  .grid-map { height:64px; }
  .levels { max-height:min(166px,29dvh); }
}
@media (max-width: 360px) { .coverage-card { gap:7px; padding:7px; } .usage b { font-size:13px; } }
</style>
