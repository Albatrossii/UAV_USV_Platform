<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import ConsoleLayout from '@/components/layout/ConsoleLayout.vue'
import WorkspaceHeader from '@/components/layout/WorkspaceHeader.vue'
import { useAuthStore } from '@/stores/auth'
import {
  fetchGroundStation,
  groundCommand,
  groundLease,
  type GroundSnapshot,
  type GroundDevice,
} from '@/api/groundStation'

const auth = useAuthStore()
const snapshot = ref<GroundSnapshot | null>(null)
const selectedCode = ref(''),
  filter = ref('ALL'),
  error = ref(''),
  busy = ref(false)
const lastGoodAt = ref(0),
  clock = ref(Date.now()),
  linkDialog = ref<HTMLDialogElement>(),
  actionDialog = ref<HTMLDialogElement>()
const showTracks = ref(true),
  zoom = ref(1),
  videoError = ref(false),
  action = ref(''),
  altitude = ref(20)
const actionTarget = ref('')
const events = ref<Array<{ time: string; detail: string }>>([]),
  logTab = ref('commands')
let stopped = false,
  pollTimer: ReturnType<typeof setTimeout> | undefined,
  tick: ReturnType<typeof setInterval> | undefined
let renewing = false,
  renewAt = 0
const fresh = computed(
  () => lastGoodAt.value > 0 && clock.value - lastGoodAt.value < 5000,
)
const connected = computed(() => fresh.value && !!snapshot.value?.adapterOnline)
const devices = computed(() => snapshot.value?.devices ?? [])
const visible = computed(() =>
  devices.value.filter(
    (d) => filter.value === 'ALL' || d.type === filter.value,
  ),
)
const selected = computed(() =>
  devices.value.find((d) => d.deviceCode === selectedCode.value),
)
const online = computed(() => connected.value && !!selected.value?.online)
const isAdmin = computed(() => auth.user?.role === 'ADMIN')
const owned = computed(
  () =>
    online.value &&
    !!selected.value?.leaseOwned &&
    !!snapshot.value?.controlEnabled,
)
const labels: Record<string, string> = {
  UAV_TAKEOFF: '起飞',
  UAV_HOVER: '悬停',
  UAV_RETURN: '返航',
  UAV_LAND: '降落',
  USV_HOLD: '定点保持',
  USV_GOTO: '前往目标',
  USV_RETURN: '返航',
  USV_STOP: '停止推进',
}
const buttons = computed(() =>
  selected.value?.type === 'USV'
    ? ['USV_HOLD', 'USV_GOTO', 'USV_RETURN', 'USV_STOP']
    : ['UAV_TAKEOFF', 'UAV_HOVER', 'UAV_RETURN', 'UAV_LAND'],
)
const statusLabels: Record<string, string> = {
  PENDING: '等待响应',
  SENT: '已发送',
  ACK_ACCEPTED: '设备已接受',
  IN_PROGRESS: '设备执行中',
  REJECTED: '设备拒绝',
  UNKNOWN: '结果未知',
}
const headerState = computed(() => ({
  deviceCode: selectedCode.value.toUpperCase(),
  deviceContext: '地面站 · 真实设备接入',
  statuses: [
    {
      label: connected.value ? '适配器在线' : '适配器离线',
      tone: connected.value ? ('online' as const) : ('offline' as const),
    },
  ],
}))
const videoUrl = computed(() =>
  selected.value?.videoUrl && /^https?:\/\//i.test(selected.value.videoUrl)
    ? selected.value.videoUrl
    : '',
)
const fmt = (value: number | null | undefined, decimals = 1) =>
  typeof value === 'number' && Number.isFinite(value)
    ? value.toFixed(decimals)
    : '—'
const metrics = computed(() => {
  const d = online.value ? selected.value : undefined
  return [
    [fmt(d?.relativeAltitudeM), 'm', '相对起飞点高度'],
    [fmt(d?.speedMps), 'm/s', '地速'],
    [fmt(d?.headingDeg, 0), '°', '航向'],
    [fmt(d?.batteryPercent, 0), '%', '剩余电量'],
    [fmt(d?.satellites, 0), '', '卫星数'],
    [fmt(d?.batteryVoltage), 'V', '电池电压'],
  ]
})

// A local metric projection of actual WGS84 samples, not an invented geographic basemap.
const points = computed(() =>
  devices.value.filter(
    (d) => d.positionValid && d.latitude != null && d.longitude != null,
  ),
)
const projection = computed(() => {
  const first = points.value[0]
  const lat = first?.latitude ?? 0,
    lon = first?.longitude ?? 0
  const cos = Math.max(0.01, Math.cos((lat * Math.PI) / 180))
  const local = (longitude: number, latitude: number) => [
    (longitude - lon) * 111320 * cos,
    (latitude - lat) * 111320,
  ]
  const all = points.value
    .flatMap((d) => [
      [d.longitude!, d.latitude!],
      ...(showTracks.value ? d.trajectory : []),
    ])
    .map((p) => local(p[0]!, p[1]!))
  const xs = all.map((p) => p[0]!),
    ys = all.map((p) => p[1]!)
  const minX = Math.min(0, ...xs),
    maxX = Math.max(0, ...xs),
    minY = Math.min(0, ...ys),
    maxY = Math.max(0, ...ys)
  const scale = Math.min(
    620 / Math.max(200, maxX - minX),
    390 / Math.max(200, maxY - minY),
  )
  const project = (longitude: number, latitude: number) => {
    const p = local(longitude, latitude)
    return [
      410 + (p[0]! - (minX + maxX) / 2) * scale,
      300 - (p[1]! - (minY + maxY) / 2) * scale,
    ]
  }
  return { project, scale }
})
function position(d: GroundDevice) {
  return projection.value.project(d.longitude!, d.latitude!)
}
function track(d: GroundDevice) {
  return d.trajectory
    .map((p) => projection.value.project(p[0], p[1]).join(','))
    .join(' ')
}
function event(detail: string) {
  events.value.unshift({ time: new Date().toLocaleTimeString(), detail })
  events.value.splice(100)
}
function message(e: unknown) {
  return e instanceof Error ? e.message : '请求失败'
}
async function select(code: string) {
  const old = selected.value
  selectedCode.value = code
  videoError.value = false
  if (old?.leaseOwned && old.deviceCode !== code) {
    try {
      await groundLease(old.deviceCode, true)
    } catch {
      /* Server lease expires independently. */
    }
  }
}
async function refresh() {
  try {
    const next = await fetchGroundStation()
    if (stopped) return
    if (next.adapterOnline !== snapshot.value?.adapterOnline)
      event(next.adapterOnline ? '适配器连接已建立' : '适配器不可达或未启用')
    snapshot.value = next
    lastGoodAt.value = Date.now()
    error.value = ''
    if (!devices.value.some((d) => d.deviceCode === selectedCode.value))
      selectedCode.value = devices.value[0]?.deviceCode ?? ''
  } catch (e) {
    if (!stopped) {
      error.value = message(e)
      lastGoodAt.value = 0
    }
  }
}
async function poll() {
  await refresh()
  if (!stopped) pollTimer = setTimeout(poll, 1000)
}
async function permission() {
  if (!selected.value || busy.value) return
  busy.value = true
  try {
    await groundLease(selectedCode.value, owned.value)
    renewAt = Date.now()
    event(owned.value ? '控制权限已释放' : '已申请当前设备控制权限')
    await refresh()
  } catch (e) {
    error.value = message(e)
  } finally {
    busy.value = false
  }
}
function confirm(command: string) {
  action.value = command
  actionTarget.value = selectedCode.value
  actionDialog.value?.showModal()
}
async function execute() {
  if (actionTarget.value !== selectedCode.value) {
    error.value = '控制对象已变化，请重新核对操作'
    actionDialog.value?.close()
    return
  }
  if (!owned.value || !selected.value || busy.value) return
  busy.value = true
  actionDialog.value?.close()
  try {
    await groundCommand({
      clientRequestId: crypto.randomUUID(),
      deviceCode: actionTarget.value,
      command: action.value,
      altitudeM: action.value === 'UAV_TAKEOFF' ? altitude.value : null,
    })
    event('操作已提交，请以指令记录与设备遥测确认执行结果')
    await refresh()
  } catch (e) {
    error.value = message(e) + '；请先核对指令记录，勿重复提交'
  } finally {
    busy.value = false
  }
}
onMounted(() => {
  void poll()
  tick = setInterval(() => {
    clock.value = Date.now()
    if (owned.value && !renewing && Date.now() - renewAt > 10000) {
      renewing = true
      renewAt = Date.now()
      void groundLease(selectedCode.value)
        .catch((e) => {
          error.value = message(e)
          lastGoodAt.value = 0
        })
        .finally(() => {
          renewing = false
        })
    }
  }, 1000)
})
onBeforeUnmount(() => {
  stopped = true
  clearTimeout(pollTimer)
  clearInterval(tick)
  if (selected.value?.leaseOwned)
    void groundLease(selectedCode.value, true).catch(() => {})
})
</script>

<template>
  <ConsoleLayout
    title="地面站"
    eyebrow="GROUND CONTROL"
    immersive
    workspace-navigation
    :show-refresh="false"
    :default-sidebar-collapsed="true"
  >
    <div class="ground-station">
      <WorkspaceHeader :show-workspace-switch="false" :state="headerState" />
      <div class="titlebar">
        <div>
          <h1>地面站</h1>
          <span class="subtitle">连接设备 · 掌握状态 · 执行控制</span>
        </div>
        <div class="titlebar-actions">
          <span :class="{ gold: !connected }"
            ><i
              class="dot"
              :style="{ background: connected ? '' : '#edc57b' }"
            ></i
            >{{ connected ? '适配器在线' : '尚未连接' }}</span
          ><button @click="linkDialog?.showModal()">连接配置</button>
        </div>
      </div>
      <div v-if="error" class="error-banner" role="alert">{{ error }}</div>
      <div class="layout">
        <section class="fleet panel">
          <div class="panel-title">
            <div>
              <div class="eyebrow">CONNECTED FLEET</div>
              <h2>设备列表</h2>
            </div>
            <span class="fleet-count"
              >{{ connected ? devices.filter((d) => d.online).length : 0 }} /
              {{ devices.length }}</span
            >
          </div>
          <div class="filters">
            <button
              v-for="f in [
                ['ALL', '全部'],
                ['UAV', '无人机'],
                ['USV', '无人艇'],
              ]"
              :key="f[0]"
              :class="{ active: filter === f[0] }"
              @click="filter = f[0] ?? 'ALL'"
            >
              {{ f[1] }}
            </button>
          </div>
          <div class="fleet-list">
            <button
              v-for="d in visible"
              :key="d.deviceCode"
              class="device"
              :class="{ selected: selectedCode === d.deviceCode }"
              :aria-pressed="selectedCode === d.deviceCode"
              @click="select(d.deviceCode)"
            >
              <div class="device-top">
                <span class="device-icon">{{
                  d.type === 'UAV' ? '✈' : '⌁'
                }}</span>
                <div>
                  <strong class="mono">{{ d.deviceCode.toUpperCase() }}</strong
                  ><small
                    >{{ d.type === 'UAV' ? '无人机' : '无人艇' }} · SYS
                    {{ d.systemId }}</small
                  >
                </div>
                <span class="state">{{
                  connected && d.online ? '在线' : '离线'
                }}</span>
              </div>
              <div class="device-bottom">
                <span
                  >电量
                  {{
                    connected && d.online ? fmt(d.batteryPercent, 0) : '—'
                  }}%</span
                ><span
                  >地速
                  {{ connected && d.online ? fmt(d.speedMps) : '—' }} m/s</span
                >
              </div>
            </button>
            <div v-if="!visible.length" class="empty">
              <b>等待设备接入</b>
              <p>启动 MAVLink 适配服务，并配置设备编号及转发规则。</p>
              <button @click="linkDialog?.showModal()">查看连接配置</button>
            </div>
          </div>
          <div class="fleet-foot">
            {{ snapshot?.detail || '正在读取连接状态…' }}<br />设备数据来自
            MAVLink，未使用演示数据。
          </div>
        </section>
        <section class="stage panel">
          <div class="stage-top">
            <div><strong>海空态势</strong><small>WGS84 局部投影</small></div>
            <div class="seg">
              <button
                :class="{ active: showTracks }"
                @click="showTracks = !showTracks"
              >
                轨迹</button
              ><button @click="zoom = 1">适应范围</button>
            </div>
          </div>
          <div class="map">
            <svg
              class="map-scene"
              viewBox="0 0 820 600"
              role="img"
              aria-label="真实设备位置与轨迹平面态势图"
            >
              <defs>
                <pattern
                  id="gs-grid"
                  width="55"
                  height="55"
                  patternUnits="userSpaceOnUse"
                >
                  <path
                    d="M55 0H0V55"
                    stroke="#26424d"
                    stroke-width=".6"
                    fill="none"
                  />
                </pattern>
              </defs>
              <rect width="820" height="600" fill="#0b2633" />
              <rect width="820" height="600" fill="url(#gs-grid)" />
              <g fill="none" stroke="#244b56">
                <circle cx="410" cy="300" r="100" />
                <circle cx="410" cy="300" r="200" />
                <path d="M410 60V540M80 300H740" />
              </g>
              <g
                :transform="`translate(410 300) scale(${zoom}) translate(-410 -300)`"
              >
                <template v-for="d in points" :key="d.deviceCode">
                  <polyline
                    v-if="showTracks"
                    :points="track(d)"
                    fill="none"
                    :stroke="d.type === 'UAV' ? '#70dfcf' : '#dfbe80'"
                    opacity=".65"
                  />
                  <g
                    :transform="`translate(${position(d)[0]},${position(d)[1]})`"
                    class="svg-marker"
                    tabindex="0"
                    role="button"
                    :aria-label="`选择 ${d.deviceCode}`"
                    @click="select(d.deviceCode)"
                    @keydown.enter="select(d.deviceCode)"
                  >
                    <circle
                      v-if="d.deviceCode === selectedCode"
                      r="28"
                      fill="#70dfcf15"
                      stroke="#70dfcf"
                      stroke-dasharray="3 4"
                    />
                    <circle
                      r="17"
                      fill="#0c272f"
                      :stroke="d.type === 'UAV' ? '#70dfcf' : '#dfbe80'"
                    />
                    <text text-anchor="middle" y="5">
                      {{ d.type === 'UAV' ? '✈' : '⌁' }}
                    </text>
                    <text y="38" text-anchor="middle">
                      {{ d.deviceCode.toUpperCase() }}
                    </text>
                  </g>
                </template>
              </g>
              <text x="755" y="50" fill="#9ab7bc">↑ N</text>
            </svg>
            <div class="map-top">
              {{ connected ? '实际遥测位置' : '连接不可用' }} · 非地理底图
            </div>
            <div v-if="!points.length" class="map-empty">
              <b>等待有效定位</b
              ><span>收到设备位置后，自动显示位置与轨迹。</span>
            </div>
            <div class="map-tools">
              <button aria-label="放大" @click="zoom = Math.min(3, zoom + 0.2)">
                +</button
              ><button
                aria-label="缩小"
                @click="zoom = Math.max(0.6, zoom - 0.2)"
              >
                −
              </button>
            </div>
            <div class="map-info">
              <div class="big">
                {{ selectedCode.toUpperCase() || '未选择设备' }}
              </div>
              <div class="coords mono">
                {{
                  online && selected?.positionValid
                    ? fmt(selected?.latitude, 6) + '° N'
                    : '纬度 —'
                }}<br />{{
                  online && selected?.positionValid
                    ? fmt(selected?.longitude, 6) + '° E'
                    : '经度 —'
                }}
              </div>
            </div>
            <div class="map-bottom">
              {{ connected ? '实际数据' : '数据过期 / 离线'
              }}<br />支持缩放与轨迹查看
            </div>
          </div>
        </section>
        <aside class="right-column">
          <section class="panel telemetry">
            <div class="panel-title">
              <h2>设备遥测</h2>
              <span class="tag">{{
                online ? 'MODE ' + selected?.customMode : 'OFFLINE'
              }}</span>
            </div>
            <div class="selected-head">
              <strong>{{ selectedCode.toUpperCase() || '—' }}</strong
              ><span class="status-tag">{{
                online ? (selected?.armed ? '已解锁' : '未解锁') : '离线'
              }}</span>
            </div>
            <div class="metric-grid">
              <div v-for="m in metrics" :key="m[2]" class="metric">
                <div class="value mono">
                  {{ m[0] }}<small>{{ m[1] }}</small>
                </div>
                <label>{{ m[2] }}</label>
              </div>
            </div>
            <div class="detail-line">
              <span>定位 {{ online ? (selected?.gpsFix ?? '未知') : '—' }}</span
              ><span
                >位置年龄
                {{ online ? fmt(selected?.positionAgeMs, 0) : '—' }} ms</span
              >
            </div>
          </section>
          <section class="panel video-panel">
            <div class="panel-title">
              <h2>设备视频</h2>
              <span class="tag">{{
                selectedCode.toUpperCase() || '未选择'
              }}</span>
            </div>
            <div class="video">
              <video
                v-if="videoUrl && online && !videoError"
                :key="selectedCode + videoUrl"
                :src="videoUrl"
                controls
                muted
                autoplay
                playsinline
                @error="videoError = true"
              ></video>
              <div v-else class="video-empty">
                {{
                  videoError
                    ? '视频源无法播放'
                    : !online
                      ? '设备离线'
                      : selected?.videoUrl
                        ? '该地址需经媒体网关转换'
                        : '尚未配置视频源'
                }}<small>视频源与设备数据分别接入</small>
              </div>
            </div>
          </section>
          <section class="panel control">
            <div class="panel-title">
              <h2>设备控制</h2>
              <span class="tag">{{ owned ? '当前会话控制' : '只读' }}</span>
            </div>
            <div class="control-mode">
              <span class="muted">{{
                snapshot?.controlEnabled
                  ? '权限有效期 30 秒，自动续租'
                  : '控制未启用'
              }}</span
              ><button
                :disabled="
                  !online || !snapshot?.controlEnabled || !isAdmin || busy
                "
                @click="permission"
              >
                {{ owned ? '释放控制' : '申请控制' }}
              </button>
            </div>
            <div class="control-grid">
              <button
                v-for="c in buttons"
                :key="c"
                :disabled="
                  !owned || busy || !selected?.supportedCommands.includes(c)
                "
                :title="
                  !selected?.supportedCommands.includes(c)
                    ? '尚未启用或未完成设备适配'
                    : ''
                "
                @click="confirm(c)"
              >
                {{ labels[c] }}
              </button>
            </div>
            <div class="control-foot">
              按已配置能力开放；设备接受不代表动作完成。
            </div>
          </section>
        </aside>
        <section class="panel bottom-panel">
          <div class="log-head">
            <nav class="log-tabs">
              <button
                :class="{ active: logTab === 'commands' }"
                @click="logTab = 'commands'"
              >
                指令记录</button
              ><button
                :class="{ active: logTab === 'events' }"
                @click="logTab = 'events'"
              >
                连接事件
              </button>
            </nav>
            <span class="muted">{{
              fresh ? '数据已更新' : '等待连接恢复'
            }}</span>
          </div>
          <div class="log-area">
            <table v-if="logTab === 'commands'" class="log-table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>设备</th>
                  <th>操作</th>
                  <th>状态</th>
                  <th>说明</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="c in snapshot?.commands ?? []" :key="c.commandId">
                  <td>{{ c.requestedAt }}</td>
                  <td>{{ c.deviceCode }}</td>
                  <td>{{ labels[c.command] ?? c.command }}</td>
                  <td>{{ statusLabels[c.status] ?? c.status }}</td>
                  <td>{{ c.detail }}</td>
                </tr>
                <tr v-if="!snapshot?.commands.length">
                  <td colspan="5">暂无指令记录</td>
                </tr>
              </tbody>
            </table>
            <table v-else class="log-table">
              <tbody>
                <tr v-for="(e, i) in events" :key="i">
                  <td>{{ e.time }}</td>
                  <td>{{ e.detail }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </div>
      <dialog ref="linkDialog">
        <div class="dialog-head">
          <h2>地面站连接配置</h2>
          <button class="close" aria-label="关闭" @click="linkDialog?.close()">
            ×
          </button>
        </div>
        <div class="dialog-body">
          <p>
            连接由适配服务配置文件与后端环境变量管理。此处显示实际读取的配置，凭据不下发浏览器。
          </p>
          <dl class="connection-details">
            <dt>适配服务</dt>
            <dd>{{ snapshot?.gatewayUrl || '未配置' }}</dd>
            <dt>UDP 监听</dt>
            <dd>{{ snapshot?.udpPort || '未读取' }}</dd>
            <dt>协议</dt>
            <dd>{{ snapshot?.protocol || 'MAVLink' }}</dd>
            <dt>控制模式</dt>
            <dd>
              {{
                snapshot?.controlEnabled
                  ? '已启用白名单控制'
                  : '只读 / 控制未启用'
              }}
            </dd>
          </dl>
          <div class="hint">
            HyperQGC 中选择 TCP/UDP 转发 → UDP。示例：目标端口 14555，本地监听
            14551；多设备需按配置分配反向端口。实际设置以硬件联调为准。
          </div>
          <p style="margin-top: 12px">
            启动与设备编号映射说明：docs/ground-station-integration.md
          </p>
        </div>
        <div class="dialog-actions">
          <button @click="refresh">重新检查连接</button
          ><button class="primary" @click="linkDialog?.close()">完成</button>
        </div>
      </dialog>
      <dialog ref="actionDialog">
        <div class="dialog-head">
          <h2>确认设备操作</h2>
          <button
            class="close"
            aria-label="取消"
            @click="actionDialog?.close()"
          >
            ×
          </button>
        </div>
        <div class="dialog-body">
          <dl class="connection-details">
            <dt>目标设备</dt>
            <dd>{{ actionTarget.toUpperCase() }}</dd>
            <dt>操作</dt>
            <dd>{{ labels[action] }}</dd>
          </dl>
          <label v-if="action === 'UAV_TAKEOFF'"
            >起飞高度（相对起飞点，米）<input
              v-model.number="altitude"
              type="number"
              min="1"
              max="120"
          /></label>
          <div class="hint">
            这是实际设备命令。请在现场操作员确认后执行。起飞不会自动解锁；设备回执只表示命令接受情况。
          </div>
        </div>
        <div class="dialog-actions">
          <button @click="actionDialog?.close()">取消</button
          ><button class="primary" :disabled="busy || !owned" @click="execute">
            确认下发
          </button>
        </div>
      </dialog>
    </div></ConsoleLayout
  >
</template>

<style scoped src="@/styles/ground-station.css"></style>
