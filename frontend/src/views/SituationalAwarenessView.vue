<script setup lang="ts">
import { localEdition, offlineMessage } from '@/portable/edition'
import ContextHelp from '@/components/common/ContextHelp.vue'
import { computed, onActivated, onDeactivated, onBeforeUnmount, onMounted, reactive, ref, shallowRef } from 'vue'
import { Radio, Download, ImageDown, Play, Square, FlaskConical, RefreshCw } from '@lucide/vue'
import ConsoleLayout from '@/components/layout/ConsoleLayout.vue'
import San60Plots from '@/components/san60/San60Plots.vue'
import { controlSan60 as controlExternal, fetchSan60State as fetchExternal, controlLiveSan60, fetchLiveSan60State, ingestSan60 } from '@/api/san60'
import type { San60Status } from '@/types/san60'
import { useSan60Status } from '@/utils/san60Status'

const props = defineProps<{ embedded?: boolean; liveSource?: boolean }>()
const fetchSan60State = props.liveSource ? fetchLiveSan60State : fetchExternal
const controlSan60 = props.liveSource ? controlLiveSan60 : controlExternal
let inactive = false
const status = shallowRef<San60Status | null>(null)
const { snapshot, serviceAvailable, live: streaming, stale, kind, label, update } = useSan60Status()
const settingsOpen = ref(true)
const exportWidth = ref(1920)
const plot = ref<InstanceType<typeof San60Plots>>()
const busy = ref(false), notice = ref(''), failure = ref(''), streamMessage = ref('')
const bagPath = ref(''), speed = ref(1), bandLow = ref(2460), bandHigh = ref(2464), voxelCm = ref(10)
const wsUrl = ref('ws://127.0.0.1:9090'), rosbridge = ref(true), jsonInput = ref('')
const layers = reactive({ measured: true, field: true, track: true, opacity: .2 })
let timer: ReturnType<typeof setTimeout> | undefined, disposed = false, fetching = false, initialized = false
let external: WebSocket | null = null, generation = 0, lastIngest = 0, ingesting = false
let externalPending: Promise<unknown> | null = null
let fetchAbort: AbortController | undefined
const semanticLive = computed(() => snapshot.value?.capabilities?.live === true)
const gnssLabel = computed(() => ({ NO_GPS: '未发现接收机', NO_FIX: '未定位', '2D': '二维定位', '3D': '三维定位', DGPS: '差分定位', RTK_FLOAT: 'RTK 浮点解', RTK_FIXED: 'RTK 固定解', STATIC: '静态定位', PPP: '精密单点定位', STALE: '定位数据超时', NO_TELEMETRY: '等待定位遥测' }[gnss.value?.status || ''] || '等待定位'))
const description = computed(() => {
  if (localEdition) return offlineMessage
  if (!serviceAvailable.value) return status.value?.message || '正在连接 SAN60 服务…'
  if (snapshot.value?.mode === 'idle') return '采集已停止'
  if (snapshot.value?.mode === 'error') return '采集异常'
  if (kind.value === 'demo') return '模拟演示 · 合成数据'
  if (kind.value === 'bag') return 'BAG 回放'
  if (kind.value === 'external') return stale.value ? '外部输入已中断' : '外部输入'
  return streaming.value ? '实时接收中' : stale.value ? '频谱未更新' : '等待频谱数据'
})
const live = computed(() => snapshot.value?.latest)
const space = computed(() => snapshot.value?.spatial)
const gnss = computed(() => snapshot.value?.gnss)
const positioned = computed(() => gnss.value?.valid === true && gnss.value.position_valid !== false && gnss.value.status !== 'STALE')
const rtkFixed = computed(() => positioned.value && (gnss.value?.fix_type === 6 || gnss.value?.status === 'RTK_FIXED'))
const fixLabel = computed(() => {
  if (localEdition) return '未接入'
  if (gnss.value && stale.value) return '历史定位'
  if (!streaming.value && label.value) return label.value
  return semanticLive.value ? gnssLabel.value.replace(/^RTK /, '') : positioned.value ? '已定位' : '等待定位'
})
const accuracyCm = (value: number | null | undefined) => typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(1)} cm` : '—'
const fmt = (value: number | null | undefined, decimals = 1) => typeof value === 'number' && Number.isFinite(value) ? value.toFixed(decimals) : '—'
const cmPoint = (point?: number[]) => point ? point.slice(0, 3).map(value => fmt(value * 100, 0)).join(' / ') + ' cm' : '—'

async function refresh() {
  if (localEdition || disposed || inactive || fetching) return
  fetching = true; clearTimeout(timer); fetchAbort = new AbortController()
  const startedAt = performance.now()
  try {
    const result = await fetchSan60State(fetchAbort.signal)
    if (disposed || inactive) return
    status.value = result
    update(result, performance.now() - startedAt)
    if (serviceAvailable.value && result.state) {
      if (!initialized) {
        bagPath.value = result.state.capabilities.default_bag || ''
        bandLow.value = result.state.band[0] ?? 2460; bandHigh.value = result.state.band[1] ?? 2464
        voxelCm.value = Math.round((result.state.spatial?.voxel_size || .1) * 100)
        initialized = true
      }
    } else closeExternal()
  } catch (reason) {
    if (!disposed && !inactive) {
      update(null)
      status.value = { connected: false, state: null, serviceUrl: status.value?.serviceUrl || '', message: reason instanceof Error ? reason.message : '平台连接失败' }
      closeExternal()
    }
  } finally { fetching = false; if (!disposed && !inactive) timer = setTimeout(refresh, serviceAvailable.value ? 750 : 2500) }
}
async function operate(action: () => Promise<unknown>, message: string) {
  if (busy.value) return
  busy.value = true; notice.value = ''; failure.value = ''
  try { await action(); if (!disposed) { notice.value = message; await refresh() } }
  catch (reason) { if (!disposed) failure.value = reason instanceof Error ? reason.message : '操作失败' }
  finally { if (!disposed) busy.value = false }
}
function closeExternal() {
  generation++; if (external) { external.onclose = null; external.close(); external = null }
  streamMessage.value = ''; ingesting = false
}
function command(action: string) {
  if (!serviceAvailable.value) return
  closeExternal()
  return operate(async () => {
    await externalPending?.catch(() => {})
    if (!disposed) return controlSan60({ action, ...(action === 'bag' ? { path: bagPath.value.trim(), speed: speed.value } : {}) })
  },
    action === 'live' ? '已恢复语义链路实时接收' : action === 'bag' ? '已启动 BAG 实测回放' : action === 'demo' ? '已启动模拟演示，当前使用合成数据' : action === 'clear' ? '测量已清空' : '地面接收已暂停，历史测量已保留')
}
function applySettings() {
  if (!serviceAvailable.value) return
  if (!Number.isFinite(bandLow.value) || !Number.isFinite(bandHigh.value) || bandLow.value <= 0 || bandLow.value >= bandHigh.value) {
    failure.value = '请填写有效频段，上限须大于下限'; return
  }
  if (!Number.isInteger(voxelCm.value) || voxelCm.value < 1 || voxelCm.value > 2000) { failure.value = '体素边长须为 1–2000 cm 的整数'; return }
  return operate(() => controlSan60({ action: 'settings', band: [bandLow.value, bandHigh.value], voxel: voxelCm.value / 100 }),
    '设置已应用；切换频段会清空原频段测量，体素设置不代表定位精度')
}
function preset(event: Event) {
  const value = (event.target as HTMLSelectElement).value
  if (value !== 'custom') { const center = Number(value); bandLow.value = center - 2; bandHigh.value = center + 2 }
}
function exportJson() {
  if (!snapshot.value) return
  const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot.value, null, 2)], { type: 'application/json' }))
  const anchor = document.createElement('a'); anchor.href = url
  anchor.download = `SAN60_态势_${new Date().toISOString().replace(/[:.]/g, '-')}.json`; anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
function sendJson() {
  if (!serviceAvailable.value) return
  return operate(async () => {
    const raw = jsonInput.value.trim(); if (!raw) throw new Error('请先填写 JSON 数据')
    let frames: unknown
    try { frames = JSON.parse(raw) } catch { frames = raw.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)) }
    closeExternal(); await externalPending?.catch(() => {}); if (disposed) return
    await controlSan60({ action: 'stop' }); if (!disposed) await ingestSan60(frames)
  }, 'JSON 已接收，已切换到外部输入模式')
}
function connectExternal() {
  if (!serviceAvailable.value) return
  return operate(async () => {
    const url = new URL(wsUrl.value)
    if (!['ws:', 'wss:'].includes(url.protocol)) throw new Error('外部地址须以 ws:// 或 wss:// 开头')
    closeExternal(); await externalPending?.catch(() => {}); if (disposed) return
    await controlSan60({ action: 'stop' }); if (disposed) return
    const socket = new WebSocket(url.toString()), current = generation
    external = socket; streamMessage.value = '正在连接外部 WebSocket…'
    socket.onopen = () => {
      if (disposed || current !== generation) return
      streamMessage.value = '外部 WebSocket 已连接'
      if (rosbridge.value) for (const topic of ['/san60/spectrum', '/san60/gnss/status']) socket.send(JSON.stringify({ op: 'subscribe', topic, type: 'std_msgs/String', throttle_rate: 50, queue_length: 1 }))
    }
    socket.onmessage = async event => {
      if (disposed || current !== generation) return
      try {
        const data = JSON.parse(event.data), isGnss = data.topic?.includes('/gnss/') || data.type === 'gnss'
        if (!isGnss && (performance.now() - lastIngest < 100 || ingesting)) return
        if (!isGnss) { lastIngest = performance.now(); ingesting = true }
        const previous = externalPending
        const request = (async () => { await previous?.catch(() => {}); if (!disposed && current === generation) await ingestSan60(data) })()
        externalPending = request
        try { await request } finally { if (externalPending === request) externalPending = null; if (!isGnss && current === generation) ingesting = false }
      } catch (reason) { if (current === generation) streamMessage.value = '外部输入异常：' + (reason instanceof Error ? reason.message : '数据格式错误') }
    }
    socket.onerror = () => { if (current === generation) streamMessage.value = '外部 WebSocket 连接失败，请检查地址与服务' }
    socket.onclose = () => { if (current === generation) { external = null; streamMessage.value = '外部 WebSocket 已断开' } }
  }, '已停止回放，正在连接外部输入')
}
onMounted(() => { void refresh() })
onActivated(() => { if (inactive) { inactive = false; void refresh() } })
onDeactivated(() => { inactive = true; clearTimeout(timer); fetchAbort?.abort(); update(null); closeExternal() })
onBeforeUnmount(() => { disposed = true; clearTimeout(timer); fetchAbort?.abort(); closeExternal() })
</script>

<template>
  <component :is="embedded ? 'div' : ConsoleLayout" title="态势感知" eyebrow="ELECTROMAGNETIC SITUATIONAL AWARENESS" :show-refresh="false">
    <div class="san60-workspace">
      <header class="situation-heading">
        <div class="identity">
          <span class="sensor-icon"><Radio :size="19" /></span>
          <h2>SAN60 电磁态势</h2>
        </div>
        <div class="signal-status" role="status">
          <template v-if="!localEdition && !serviceAvailable && status?.message?.startsWith('SAN60 服务未连接，请运行 scripts/start-san60.ps1')">
            <span class="connection">未连接 · 自动重连</span>
            <ContextHelp title="SAN60 连接说明" label="说明">
              <p>{{ status.message }}</p>
              <p>服务恢复后页面将自动重连，也可以点击“重新连接”。</p>
            </ContextHelp>
          </template>
          <span v-else class="connection" :class="{ online: streaming }">{{ description }}</span>
          <span v-if="!serviceAvailable && snapshot" class="stale">当前保留上次测量画面</span>
          <span v-else-if="stale && snapshot?.latest" class="stale">已暂停或画面过期</span>
          <button v-if="!localEdition && (!serviceAvailable || (semanticLive && !streaming))" @click="refresh"><RefreshCw :size="14" />重新连接</button>
        </div>
        <div class="heading-actions">
          <ContextHelp title="信号采集与读图">
            <p v-if="localEdition"><strong>本地浏览</strong>采集、BAG 回放和数据处理需要连接平台。卫星信号热力图支持本地示例和导入采集记录。</p>
            <p v-else-if="semanticLive"><strong>实时接收</strong>暂停只影响页面接收。图中仅显示定位有效的实测轨迹和功率体素。</p>
            <p v-else><strong>信号输入</strong>BAG 回放会重新累计频谱与 GNSS 测量。也可在“外部输入”中连接 WebSocket 或导入 JSON。</p>
            <p><strong>空间分布</strong>以首个有效定位点为原点。颜色表示各采样位置的接收功率，热点不能直接确定辐射源位置。</p>
            <p v-if="!semanticLive"><strong>定位模型</strong>覆盖和稳定性达标后才会给出辐射源估计。模拟演示使用合成数据。</p>
            <p><strong>导出</strong>用“导出 JSON”保存数据。需要三维图时，在“查看与保存”中选择分辨率并保存图片。</p>
          </ContextHelp>
          <button aria-controls="san-settings" :aria-expanded="settingsOpen" @click="settingsOpen = !settingsOpen">
            {{ settingsOpen ? '收起设置' : '展开设置' }}
          </button>
          <button :disabled="!snapshot" @click="exportJson"><Download :size="14" />导出 JSON</button>
        </div>
      </header>
      <div v-if="failure || notice" :class="failure ? 'feedback failure' : 'feedback'" :role="failure ? 'alert' : 'status'">{{ failure || notice }}</div>
      <div class="situation-grid" :class="{ expanded: !settingsOpen }">
        <aside v-show="settingsOpen" id="san-settings" class="controls" aria-label="采集与显示设置">
          <details name="san-controls" open>
            <summary>信号输入 <span>{{ semanticLive ? '实时' : 'BAG' }}</span></summary>
            <div v-if="semanticLive" class="control-body live-input">
              <p v-if="snapshot?.capabilities.usb_reason" class="hint">{{ snapshot.capabilities.usb_reason }}</p>
              <div class="button-row">
                <button class="primary" :disabled="!serviceAvailable || busy" @click="command('live')"><Play :size="13" />实时接收</button>
                <button :disabled="!serviceAvailable || busy" @click="command('stop')"><Square :size="12" />暂停接收</button>
              </div>
              <p class="hint">暂停仅影响页面接收。</p>
            </div>
            <div v-else class="control-body bag-input">
              <label class="bag-file" for="san-bag">
                BAG 路径（可选）
                <input id="san-bag" v-model="bagPath" placeholder="使用随包 BAG 文件" :disabled="busy" title="BAG 完整路径（可选）" />
              </label>
              <label for="san-speed">回放倍速
                <select id="san-speed" v-model.number="speed" :disabled="busy">
                  <option :value="1">1×</option><option :value="10">10×</option>
                  <option :value="50">50×</option><option :value="100">100×</option>
                </select>
              </label>
              <div class="button-row">
                <button class="primary" :disabled="!serviceAvailable || busy" @click="command('bag')"><Play :size="13" />开始回放</button>
                <button :disabled="!serviceAvailable || busy" @click="command('stop')"><Square :size="12" />停止采集</button>
              </div>
              <p class="hint">{{ localEdition ? '连接平台后可采集与回放' : '重播将重新累计测量' }}</p>
            </div>
          </details>
          <details v-if="!semanticLive" name="san-controls">
            <summary>外部输入 <span>JSON / WebSocket</span></summary>
            <div class="control-body external-input">
              <div class="field-group">
                <label for="san-ws">WebSocket / rosbridge 地址</label>
                <input id="san-ws" v-model="wsUrl" />
                <label class="check"><input v-model="rosbridge" type="checkbox" />订阅 SAN60 频谱与 GNSS 话题</label>
                <button :disabled="!serviceAvailable || busy" @click="connectExternal">连接外部输入</button>
              </div>
              <div class="field-group">
                <label for="san-json">JSON 对象、数组或逐行 JSON</label>
                <textarea id="san-json" v-model="jsonInput" rows="3" placeholder='{"type":"spectrum", ...}' />
                <button :disabled="!serviceAvailable || busy" @click="sendJson">发送 JSON</button>
              </div>
              <p class="hint warning">{{ localEdition ? '接收外部输入需要连接平台。' : '连接或发送前将自动停止回放。' }}</p>
            </div>
          </details>
          <details name="san-controls" class="rtk-panel">
            <summary>RTK 定位
              <span class="rtk-state" :class="{ valid: streaming && positioned }">{{ fixLabel }}</span>
            </summary>
            <div class="control-body">
              <dl>
                <div><dt>定位源</dt><dd>{{ gnss?.source || '—' }}</dd></div>
                <div><dt>纬度</dt><dd>{{ gnss?.valid ? fmt(gnss?.latitude, 8) : '—' }}</dd></div>
                <div><dt>经度</dt><dd>{{ gnss?.valid ? fmt(gnss?.longitude, 8) : '—' }}</dd></div>
                <div><dt>海拔</dt><dd>{{ gnss?.valid ? fmt(gnss?.altitude_m) + ' m' : '—' }}</dd></div>
                <div><dt>水平 / 垂直精度</dt><dd>{{ accuracyCm(gnss?.horizontal_accuracy_m) }} / {{ accuracyCm(gnss?.vertical_accuracy_m) }}</dd></div>
                <div><dt>卫星数</dt><dd>{{ gnss?.satellites_used ?? '—' }}</dd></div>
                <div><dt>数据时效</dt><dd>{{ gnss?.age_s !== undefined ? fmt(gnss.age_s, 2) + ' s' : '—' }}</dd></div>
                <div><dt>RTK 固定解</dt><dd :class="{ valid: streaming && rtkFixed }">{{ stale ? '—' : rtkFixed ? '已固定' : positioned ? gnssLabel + ' · 待固定' : '—' }}</dd></div>
              </dl>
            </div>
          </details>
          <details name="san-controls">
            <summary>频段与体素 <span>{{ snapshot?.band?.length ? snapshot.band.join('–') + ' MHz' : '未获取频段' }}</span></summary>
            <div class="control-body band-controls">
              <label for="san-preset">目标频段
                <select id="san-preset" @change="preset">
                  <option value="2462">2462 ± 2 MHz</option><option value="2412">2412 ± 2 MHz</option>
                  <option value="2437">2437 ± 2 MHz</option><option value="2480">2480 ± 2 MHz</option>
                  <option value="custom">自定义</option>
                </select>
              </label>
              <div class="input-row">
                <label for="san-low">下限 MHz<input id="san-low" v-model.number="bandLow" type="number" step="any" /></label>
                <label for="san-high">上限 MHz<input id="san-high" v-model.number="bandHigh" type="number" step="any" /></label>
              </div>
              <label for="san-voxel">体素边长 cm · 1–2000
                <input id="san-voxel" v-model.number="voxelCm" type="number" min="1" max="2000" step="1" />
              </label>
              <button :disabled="!serviceAvailable || busy" @click="applySettings">应用设置</button>
              <p v-if="snapshot" class="hint">当前应用 {{ snapshot.band?.join('–') || '—' }} MHz · {{ fmt((space?.voxel_size || 2) * 100, 0) }} cm</p>
              <p class="hint warning">{{ localEdition ? '连接平台后可应用设置。' : '切换频段会清空原频段测量。' }}</p>
            </div>
          </details>
          <details name="san-controls">
            <summary>图层显示 <span>{{ [layers.measured, !semanticLive && layers.field, layers.track].filter(Boolean).length }} 个图层</span></summary>
            <div class="control-body layer-controls">
              <label class="check"><input v-model="layers.measured" type="checkbox" />实测强度体素</label>
              <label v-if="!semanticLive" class="check"><input v-model="layers.field" type="checkbox" />近邻插值体素</label>
              <label class="check"><input v-model="layers.track" type="checkbox" />GNSS 轨迹与测量点</label>
              <label v-if="!semanticLive" for="san-opacity">插值透明度 {{ layers.opacity.toFixed(2) }}
                <input id="san-opacity" v-model.number="layers.opacity" type="range" min="0.05" max="0.65" step="0.05" />
              </label>
            </div>
          </details>
          <details name="san-controls">
            <summary>查看与保存 <span>{{ exportWidth }} × {{ Math.round(exportWidth * 9 / 16) }}</span></summary>
            <div class="control-body export-controls">
              <label for="san-resolution">三维图导出分辨率
                <select id="san-resolution" v-model.number="exportWidth">
                  <option :value="1280">1280 × 720</option>
                  <option :value="1920">1920 × 1080</option>
                  <option :value="2560">2560 × 1440</option>
                  <option :value="3840">3840 × 2160</option>
                </select>
              </label>
              <div class="button-row">
                <button :disabled="!snapshot" @click="plot?.resetView()">重置视角</button>
                <button :disabled="!snapshot || busy" @click="operate(async () => { await plot?.saveImage(exportWidth) }, '图片已保存')"><ImageDown :size="13" />保存图片</button>
                <button :disabled="!serviceAvailable || busy" @click="command('clear')">清空测量</button>
                <button v-if="!semanticLive" class="demo-button" :disabled="!serviceAvailable || busy" @click="command('demo')"><FlaskConical :size="13" />模拟演示</button>
              </div>
              <p v-if="!semanticLive" class="hint">{{ localEdition ? '模拟演示需要平台服务' : '模拟演示使用合成数据' }}</p>
            </div>
          </details>
          <p v-if="streamMessage" class="hint stream-message" role="status">{{ streamMessage }}</p>
        </aside>
        <main class="measurements">
          <div class="metrics" :aria-label="label + '测量摘要'">
            <article>
              <span>峰值频率</span>
              <strong>{{ fmt(live?.peak_mhz, 3) }}<small>MHz</small></strong>
            </article>
            <article>
              <span>峰值功率</span>
              <strong>{{ fmt(live?.peak_dbm) }}<small>dBm</small></strong>
            </article>
            <article>
              <span>目标频段功率</span>
              <strong>{{ fmt(live?.band_dbm) }}<small>dBm</small></strong>
            </article>
            <article>
              <span>采集速率</span>
              <strong>{{ fmt(stale ? undefined : snapshot?.rate_hz) }}<small>Hz</small></strong>
            </article>
          </div>
          <San60Plots ref="plot" :state="snapshot" :layers="layers" :label="label" :stale="stale" />
          <div class="reading-footer">
            <details class="diagnostics" name="san-readings">
              <summary>采集详情 <span>{{ snapshot?.frames?.toLocaleString() ?? '—' }} 帧 · {{ space?.track.length ?? 0 }} 点 · {{ space?.cells.length ?? 0 }} 体素</span></summary>
              <div class="diagnostic-data">
                <div>
                  <span>采集状态</span>
                  <b>{{ stale ? description : snapshot?.message || description }}</b>
                  <small>{{ live ? new Date(live.time * 1000).toLocaleString('zh-CN', { hour12: false }) : '暂无测量时间' }}</small>
                </div>
                <div>
                  <span>空间覆盖 E / N / U</span>
                  <b>{{ cmPoint(space?.span) }}</b>
                  <small>当前热区 {{ cmPoint(space?.hotspot?.p) }}</small>
                </div>
                <div>
                  <span>{{ semanticLive ? '实测空间分布' : '定位模型' }}</span>
                  <b>{{ semanticLive ? '实测功率 · 未反演辐射源' : space?.source ? `RMSE ${fmt(space.source.rmse_db)} dB · 稳定性 ${fmt(space.source.stability_m * 100, 0)} cm` : '等待覆盖与稳定性达标' }}</b>
                  <small>温度 {{ fmt(live?.temperature_c) }} °C · 未配对 {{ snapshot?.unpaired || 0 }} · 跳变 {{ snapshot?.rejected_jumps || 0 }} · 无效帧 {{ snapshot?.invalid_frames || 0 }}</small>
                </div>
              </div>
            </details>
            <details class="logs" name="san-readings">
              <summary>采集日志</summary>
              <p v-if="!snapshot?.logs?.length">暂无采集日志</p>
              <p v-for="(entry, index) in snapshot?.logs.slice(-10)" :key="index">{{ new Date(entry.time * 1000).toLocaleTimeString() }} {{ entry.text }}</p>
            </details>
            <span class="measurement-note">热点仅表示高功率区</span>
          </div>
        </main>
      </div>
    </div>
  </component>
</template>

<style scoped>
.san60-workspace {
  container: workspace / inline-size;
  max-width: 2560px;
  margin: auto;
  color: #c8e0e2;
  font-size: 12px;
  line-height: 1.5;
}
.situation-heading, .identity, .heading-actions, .signal-status, button, summary, .check {
  display: flex;
  align-items: center;
  gap: 8px;
}
.situation-heading { flex-wrap: wrap; gap: 8px 16px; margin-bottom: 10px; }
.sensor-icon {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border: 1px solid #294953;
  border-radius: 9px;
  color: #61dfd1;
  background: #183e46;
}
h2 { margin: 0; color: #e8f7f6; font-size: 16px; }
.signal-status { flex-wrap: wrap; overflow-wrap: anywhere; }
.heading-actions { margin-left: auto; }
.mode, .connection, .rtk-state {
  padding: 3px 7px;
  background: #183e46;
  border-radius: 5px;
  color: #61dfd1;
}
.connection, .mode.demo { background: #493720; color: #f4c374; }
.connection.online, .rtk-state.valid { color: #66e6ac; background: #153b33; }
.stale { color: #f4c374; }
.feedback {
  width: fit-content;
  max-width: 100%;
  overflow-wrap: anywhere;
  padding: 6px 10px;
  margin: 0 0 10px;
  background: #14392f;
  border: 1px solid #2f6153;
  border-radius: 6px;
  color: #66e6ac;
}
.failure { border-color: #7f424d; background: #44252a; color: #ff989e; }
button, input:not([type="checkbox"], [type="range"]), textarea, select {
  min-width: 0;
  min-height: 30px;
  padding: 5px 8px;
  color: #e8f7f6;
  background: #0e2a31;
  border: 1px solid #294953;
  border-radius: 6px;
  font: inherit;
}
button {
  justify-content: center;
  gap: 5px;
  white-space: nowrap;
  color: #c8e0e2;
  cursor: pointer;
}
button:hover:not(:disabled), button[aria-expanded="true"] { color: #61dfd1; background: #183e46; border-color: #294953; }
button:disabled { opacity: .6; cursor: not-allowed; }
button.primary { border-color: #61dfd1; background: #61dfd1; color: #102027; }
button.primary:hover:not(:disabled) { background: #195766; color: white; }
:is(button, select, input, textarea, summary):focus-visible { outline: 2px solid #61dfd1; outline-offset: 2px; }
.situation-grid { display: grid; grid-template-columns: clamp(258px, 22cqi, 300px) minmax(0, 1fr); gap: 12px; align-items: start; }
.situation-grid.expanded { grid-template-columns: minmax(0, 1fr); }
.controls, .measurements { display: grid; min-width: 0; gap: 8px; }
.controls details, .metrics, .reading-footer {
  min-width: 0;
  background: #0b2026;
  border: 1px solid #294953;
  border-radius: 9px;
  box-shadow: 0 4px 16px #02131640;
}
summary {
  min-height: 42px;
  padding: 7px 12px;
  border-radius: 8px;
  color: #e8f7f6;
  font-size: 13px;
  font-weight: 600;
  list-style: none;
  cursor: pointer;
}
summary::-webkit-details-marker { display: none; }
summary::after {
  content: "";
  flex: 0 0 6px;
  height: 6px;
  border: solid currentColor;
  border-width: 0 1.5px 1.5px 0;
  transform: rotate(-45deg);
  margin: 0 2px 0 auto;
  color: #90b2b8;
}
summary span { color: #90b2b8; font-size: 12px; font-weight: 400; margin-left: auto; overflow-wrap: anywhere; }
summary:has(span)::after { margin-left: 2px; }
summary:hover, details[open] > summary { color: #61dfd1; background: #183e46; }
details[open] > summary { border-radius: 8px 8px 0 0; }
details[open] > summary::after { transform: rotate(45deg); color: #61dfd1; }
.rtk-state { color: #90b2b8; background: #0e2a31; }
.control-body, .field-group, .input-row, .button-row { display: grid; min-width: 0; gap: 8px; }
.control-body { padding: 12px; }
.input-row, .button-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.bag-input { grid-template-columns: minmax(0, 1fr) 74px; }
.bag-input :is(.button-row, p) { grid-column: 1 / -1; }
label { min-width: 0; }
input:not([type="checkbox"]), select, textarea { display: block; width: 100%; margin-top: 4px; }
input[type="checkbox"], input[type="range"] { margin-inline: 0; accent-color: #61dfd1; }
textarea { resize: vertical; }
.field-group :is(input, textarea) { margin-top: 0; }
.hint { margin: 0; color: #90b2b8; overflow-wrap: anywhere; }
.hint + .hint { margin-top: -5px; }
.warning, .demo-button { color: #f4c374; }
.valid { color: #66e6ac; }
.stream-message { padding: 6px 10px; }
dl { display: grid; gap: 6px 10px; margin: 0; }
dl div { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px; }
dt { color: #90b2b8; }
dd { margin: 0; text-align: right; color: #e8f7f6; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.measurements { container: readings / inline-size; gap: 10px; }
.metrics { display: grid; grid-template-columns: 1.15fr 1fr 1fr .85fr; margin: 0; padding: 0; gap: 0; }
.metrics article { min-width: 0; padding: 8px clamp(10px, 1.6cqi, 20px); }
.metrics article + article { border-left: 1px solid #294953; }
.metrics span { color: #90b2b8; }
.metrics strong {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 2px;
  color: #e8f7f6;
  font: 600 clamp(17px, 2.3cqi, 24px)/1.2 Consolas, monospace;
  overflow-wrap: anywhere;
}
.metrics article:first-child strong { color: #61dfd1; }
.metrics small { color: #90b2b8; font: 12px Consolas, monospace; }
.reading-footer { display: flex; align-items: center; flex-wrap: wrap; padding: 5px 7px; gap: 5px 10px; }
.reading-footer details[open] { flex-basis: 100%; }
.reading-footer summary { min-height: 30px; padding: 4px 7px; font-size: 12px; }
.reading-footer p { margin: 6px; overflow-wrap: anywhere; }
.diagnostic-data { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; padding: 10px; overflow-wrap: anywhere; }
.diagnostic-data span, .diagnostic-data small, .measurement-note { color: #90b2b8; font-size: 12px; }
.diagnostic-data b { display: block; margin: 3px 0; font-weight: 500; }
.measurement-note { margin-left: auto; }
@container readings (max-width: 690px) {
  .measurement-note { font-size: 11px; }
  .metrics strong { font-size: 15px; }
  .metrics small { font-size: 11px; }
}
@container readings (max-width: 500px) {
  .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .metrics article:nth-child(3) { border-left: 0; }
  .metrics article:nth-child(n+3) { border-top: 1px solid #294953; }
  .diagnostic-data { grid-template-columns: minmax(0, 1fr); }
}
@media (max-height: 765px) {
  .controls summary { min-height: 36px; padding-block: 5px; }
  .field-group { gap: 6px; }
}
@container workspace (max-width: 960px) {
  .situation-grid { grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .situation-grid:not(.expanded) { --san-reserved-height: 430px; }
  .situation-grid:not(.expanded):not(:has(.controls details[open])) { --san-reserved-height: 330px; }
  .controls { grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; }
  .controls details[open] { grid-column: 1 / -1; }
  .control-body { padding: 8px 10px; }
  .bag-input { grid-template-columns: minmax(135px, 1fr) 88px minmax(185px, .8fr); align-items: end; }
  .bag-input .button-row { grid-column: auto; }
  .bag-input .hint { grid-column: 1 / 3; }
  .external-input, .export-controls, .live-input { grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; }
  .control-body:not(.bag-input) .hint:last-child { grid-column: 1 / -1; }
  .field-group { gap: 5px; }
  .band-controls { grid-template-columns: 1fr 1.3fr 1fr auto; align-items: end; }
  .band-controls p { grid-column: 1 / -1; }
  .layer-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 22px; }
  .rtk-panel dl { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .rtk-panel dl div { display: block; }
  .rtk-panel dd { text-align: left; font-weight: 500; }
}
@container workspace (560px < width <= 960px) {
  .external-input { gap: 4px 14px; }
  .external-input .field-group { display: contents; }
  .external-input label[for] { grid-row: 1; }
  .external-input #san-ws, .external-input textarea { grid-row: 2; }
  .external-input textarea { height: 34px; }
  .external-input .check { grid-row: 3; }
  .external-input button { grid-row: 4; }
  .control-body.external-input .hint:last-child { grid-area: 3 / 2; }
  .situation-grid:not(.expanded):has(details[open] .external-input) { --san-plot-min-height: 278px; --san-reserved-height: 454px; }
}
@container workspace (max-width: 560px) {
  .controls { grid-template-columns: minmax(0, 1fr); }
}
/* Keep the same controls mounted when the side panel becomes a row of tabs. */
@supports selector(details::details-content) {
  @container workspace (max-width: 960px) {
    .controls {
      grid-template-columns: repeat(6, minmax(0, 1fr));
      gap: 4px;
      padding: 4px;
      align-items: stretch;
      border: 1px solid #294953;
      border-radius: 9px;
      background: #0b2026;
    }
    .controls:not(:has(details:nth-child(6))) { grid-template-columns: repeat(5, minmax(0, 1fr)); }
    .controls details { display: contents; }
    .controls details::details-content, .controls .stream-message { grid-column: 1 / -1; }
    .controls details:not([open])::details-content { display: none; }
    .controls summary { grid-row: 1; justify-content: center; gap: 6px; min-height: 32px; padding: 4px; font-size: 12px; }
    .controls details[open] > summary { border-radius: 6px; }
    .controls summary span:not(.rtk-state) { display: none; }
    .controls summary::after { margin: 0; }
    .controls summary .rtk-state { margin: 0; font-size: 11px; padding: 1px 3px; }
    .rtk-panel summary::after { display: none; }
    .control-body { border-top: 1px solid #294953; padding: 6px; }
  }
  @container workspace (560px < width <= 720px) {
    .controls:has(details:nth-child(6)) { grid-template-columns: 1fr 1fr 1.32fr 1fr 1fr 1fr; }
    .controls:not(:has(details:nth-child(6))) { grid-template-columns: 1fr 1.45fr repeat(3, 1fr); }
  }
  @container workspace (max-width: 560px) {
    .controls, .controls:not(:has(details:nth-child(6))) { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .controls details:nth-child(n + 4) summary { grid-row: 2; }
  }
}
@container workspace (max-width: 720px) {
  .situation-heading, .heading-actions, .signal-status { gap: 5px; }
  .situation-heading button { padding-inline: 6px; }
  .sensor-icon { display: none; }
  h2 { font-size: 14px; }
  .bag-input { grid-template-columns: minmax(0, 1fr) 78px minmax(200px, .9fr); }
  .bag-input .hint { font-size: 11px; }
  .controls summary { gap: 3px; }
}
@container workspace (max-width: 560px) {
  .situation-heading { gap: 6px 10px; }
  .signal-status { order: 1; width: 100%; }
  .layer-controls { display: grid; }
  .bag-input :is(.button-row, .hint) { grid-column: 1 / -1; }
  .control-body:not(.bag-input) { grid-template-columns: minmax(0, 1fr); }
  .rtk-panel dl { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .bag-input { grid-template-columns: minmax(0, 1fr) 75px; }
  .heading-actions { margin-left: 0; }
  .controls summary { flex-wrap: wrap; }
  .controls summary::after { display: none; }
}
</style>
