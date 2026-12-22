<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ChevronsDown, ChevronsUp, CornerUpLeft, CornerUpRight, LocateFixed, LockKeyhole, Mouse } from '@lucide/vue'
import { http } from '@/api/http'
import { fetchCsrfToken } from '@/api/auth'
import type { ApiResponse } from '@/types/api'

type Action = 'forward' | 'reverse' | 'left' | 'right' | 'stop'
type Mode = 'HOLD' | 'MANUAL' | 'GUIDED'
const modes: Mode[] = ['HOLD', 'MANUAL', 'GUIDED']
const modeNames: Record<Mode, string> = { HOLD: '保持停止', MANUAL: '遥控手动', GUIDED: '引导' }
type ManualBench = { detail: string | null, pulseMs: number, throttleChannel: number, steeringChannel?: number, maxOffsetUs: number }
type Status = { reachable: boolean, ready: boolean, detail: string, roundTripMs?: number, mode?: string | null, armed?: boolean | null, availableModes?: Mode[], guidedModeDetail?: string | null, canArm?: boolean, canDisarm?: boolean, armingDetail?: string | null, motionLimitsVerified?: boolean, motionLimits?: { linearMps: number, yawRadPerSecond: number }, manualBench?: ManualBench }
const status = ref<Status>({ reachable: false, ready: false, detail: '正在检查船端控制链路…' })
const notice = ref('')
const busy = ref(false)
const modeBusy = ref(false)
const armingBusy = ref(false)
const confirmArm = ref(false)
const benchEnabled = ref(false)
const requestBusy = computed(() => busy.value || modeBusy.value || armingBusy.value)
const inManual = computed(() => status.value.mode === 'MANUAL')
const canMove = computed(() => !inManual.value && status.value.ready && status.value.motionLimitsVerified === true)
const canMoveStraight = computed(() => inManual.value
  ? benchEnabled.value && status.value.manualBench?.detail === null
  : canMove.value)
const canTurn = computed(() => inManual.value
  ? canMoveStraight.value && status.value.manualBench?.steeringChannel === 1
  : canMove.value)
const requestedMode = ref<Mode | ''>('')
let stopped = false
let reading = false
let interval: ReturnType<typeof setInterval>

async function refresh() {
  if (reading || stopped) return
  reading = true
  try {
    const response = await http.get<ApiResponse<Status>>('/ground-station/usv-pilot/status', { timeout: 3100 })
    if (!stopped) {
      status.value = response.data.data
      if (!status.value.canArm) confirmArm.value = false
      if (!inManual.value || !status.value.armed) benchEnabled.value = false
    }
  } catch (error) {
    if (!stopped) {
      status.value = { reachable: false, ready: false, detail: error instanceof Error ? error.message : '控制链路不可达' }
      confirmArm.value = false
      benchEnabled.value = false
    }
  } finally { reading = false }
}

async function send(action: Action) {
  const straight = action === 'forward' || action === 'reverse'
  if (requestBusy.value || !status.value.reachable || (action !== 'stop' && !(straight ? canMoveStraight.value : canTurn.value))) return
  const path = inManual.value && action !== 'stop' ? '/ground-station/usv-pilot/manual-motion' : '/ground-station/usv-pilot/motion'
  busy.value = true
  notice.value = ''
  try {
    const csrf = await fetchCsrfToken()
    const response = await http.post<ApiResponse<{detail: string}>>(path, { action }, {
      timeout: 1500, headers: { [csrf.headerName]: csrf.token },
    })
    notice.value = response.data.data.detail
  } catch (error) {
    notice.value = error instanceof Error ? error.message : '未收到船端确认'
  } finally {
    busy.value = false
    void refresh()
  }
}

async function changeMode() {
  const target = requestedMode.value
  if (!target || requestBusy.value || target === status.value.mode || !status.value.availableModes?.includes(target)) return
  confirmArm.value = false
  modeBusy.value = true
  notice.value = '等待飞控确认模式…'
  try {
    const csrf = await fetchCsrfToken()
    const response = await http.post<ApiResponse<{detail: string}>>('/ground-station/usv-pilot/mode', { mode: target }, {
      timeout: 5000, headers: { [csrf.headerName]: csrf.token },
    })
    notice.value = response.data.data.detail
    requestedMode.value = ''
  } catch (error) {
    notice.value = error instanceof Error ? error.message : '未收到飞控模式确认'
  } finally {
    modeBusy.value = false
    void refresh()
  }
}

async function changeArming(armed: boolean) {
  if (requestBusy.value || (armed ? !confirmArm.value || !status.value.canArm : !status.value.canDisarm)) return
  confirmArm.value = false
  armingBusy.value = true
  notice.value = '等待飞控确认…'
  try {
    const csrf = await fetchCsrfToken()
    const response = await http.post<ApiResponse<{detail: string}>>('/ground-station/usv-pilot/arming', { armed }, {
      timeout: 5000, headers: { [csrf.headerName]: csrf.token },
    })
    notice.value = response.data.data.detail
  } catch (error) {
    notice.value = error instanceof Error ? error.message : '未收到飞控确认，请查看当前状态'
  } finally {
    armingBusy.value = false
    void refresh()
  }
}

// 顺时针排列，正上方为 0°。握柄跟随实际角度，只有指令按 90° 扇区取整。
const directions = [
  { action: 'forward', label: '前进', icon: ChevronsUp },
  { action: 'right', label: '右转', icon: CornerUpRight },
  { action: 'reverse', label: '后退', icon: ChevronsDown },
  { action: 'left', label: '左转', icon: CornerUpLeft },
] as const
type Direction = typeof directions[number]['action']
const pad = ref<HTMLDivElement>()
const drag = ref<{ id: number, cx: number, cy: number, size: number, grabRadius: number }>()
const tilt = ref<{ x: number, y: number, angle: number }>()
const selected = computed(() => tilt.value && directions[Math.floor((tilt.value.angle + 45) / 90) % 4])
const stickEnabled = computed(() => !requestBusy.value && status.value.reachable && (canMoveStraight.value || canTurn.value))
const stickHint = computed(() => {
  if (!status.value.reachable) return '船端未连接，摇杆不可用'
  if (requestBusy.value) return '正在等待船端响应'
  if (!stickEnabled.value) return '当前状态不允许操船'
  if (!canTurn.value) return '仅可前进或后退，松开发送一次'
  return '拖动选向，松开发送一次'
})

function directionEnabled(action: Direction) {
  return stickEnabled.value && (action === 'left' || action === 'right' ? canTurn.value : canMoveStraight.value)
}

function startDrag(event: PointerEvent) {
  if (!pad.value || drag.value || !stickEnabled.value || !event.isPrimary || event.button !== 0) return
  const rect = pad.value.getBoundingClientRect()
  const size = Math.min(rect.width, rect.height)
  if (!size) return
  event.preventDefault()
  pad.value.setPointerCapture(event.pointerId)
  const cx = rect.left + rect.width / 2
  const cy = rect.top + rect.height / 2
  // 从握柄边缘起拖只补偿径向距离。角度和回中始终以盘心为准。
  const radius = Math.hypot(event.clientX - cx, event.clientY - cy)
  drag.value = { id: event.pointerId, size, cx, cy, grabRadius: radius <= size * 0.18 ? radius : 0 }
  moveStick(event)
}

function moveStick(event: PointerEvent) {
  const origin = drag.value
  if (!origin || origin.id !== event.pointerId) return
  const x = event.clientX - origin.cx
  const y = event.clientY - origin.cy
  const distance = Math.hypot(x, y)
  const deadZone = origin.size * 0.045
  const reach = origin.size * 0.231
  const travel = distance - origin.grabRadius - deadZone
  if (travel <= 0) {
    tilt.value = undefined
    return
  }
  const scale = Math.min(1, travel / (reach - deadZone)) * reach / distance
  const angle = (Math.atan2(x, -y) * 180 / Math.PI + 360) % 360
  tilt.value = { x: x * scale, y: y * scale, angle }
}

function resetStick() {
  const id = drag.value?.id
  drag.value = undefined
  tilt.value = undefined
  if (id != null && pad.value?.hasPointerCapture(id)) pad.value.releasePointerCapture(id)
}

function endDrag(event: PointerEvent) {
  if (drag.value?.id !== event.pointerId) return
  const released = event.type === 'pointerup'
  if (released) moveStick(event)
  const action = selected.value?.action
  resetStick()
  // 一次有效松手等同一次原方向按钮点击，取消、回中和丢失捕获都不发送。
  if (released && action && directionEnabled(action)) void send(action)
}

watch([stickEnabled, canTurn, () => status.value.mode, () => status.value.armed], resetStick)
onMounted(() => {
  void refresh()
  interval = setInterval(refresh, 2000)
  window.addEventListener('blur', resetStick)
  document.addEventListener('visibilitychange', resetStick)
})
onBeforeUnmount(() => {
  stopped = true
  clearInterval(interval)
  resetStick()
  window.removeEventListener('blur', resetStick)
  document.removeEventListener('visibilitychange', resetStick)
})
</script>

<template>
  <section class="usv-pilot" aria-labelledby="usv-pilot-title">
    <h2 id="usv-pilot-title">无人船 1 · 手动操船</h2>
    <p role="status">{{ status.reachable ? '船端链路可达 · ' + (status.roundTripMs == null ? '' : '往返 ' + status.roundTripMs + ' ms · ') : '' }}{{ inManual && status.manualBench ? status.manualBench.detail || '台架操控就绪' : status.detail }}</p>
    <p>当前飞控模式：{{ status.mode || '未知' }}{{ status.armed === true ? ' · 已解锁' : status.armed === false ? ' · 未解锁' : '' }}</p>
    <div class="usv-controls">
      <label for="usv-pilot-mode" class="mode-label">目标模式</label>
      <select id="usv-pilot-mode" v-model="requestedMode" :disabled="requestBusy || !status.availableModes?.length">
        <option value="">选择模式</option>
        <option v-for="mode in modes" :key="mode" :value="mode" :disabled="!status.availableModes?.includes(mode)">{{ mode }} · {{ modeNames[mode] }}</option>
      </select>
      <button type="button" :disabled="!requestedMode || requestBusy || status.mode === requestedMode || !status.availableModes?.includes(requestedMode)" @click="changeMode">切换模式</button>
    </div>
    <p v-if="status.armed && status.guidedModeDetail">{{ status.guidedModeDetail }}</p>
    <div class="usv-controls">
      <button v-if="!status.armed" type="button" :disabled="requestBusy || !status.canArm" @click="confirmArm = true">飞控解锁</button>
      <button v-else type="button" :disabled="requestBusy || !status.canDisarm" @click="changeArming(false)">飞控上锁</button>
    </div>
    <p v-if="status.armed === false && !status.canArm && status.armingDetail">{{ status.armingDetail }}</p>
    <p v-if="status.armed === true && !status.canDisarm">切回 HOLD 后可以上锁。</p>
    <div v-if="confirmArm" class="arm-confirmation">
      <p>请确认船已处于安全位置、推进器周围无人。</p>
      <div class="usv-controls">
        <button type="button" :disabled="requestBusy || !status.canArm" @click="changeArming(true)">确认解锁</button>
        <button type="button" @click="confirmArm = false">取消</button>
      </div>
    </div>
    <label v-if="inManual && status.manualBench" class="mode-label">
      <input v-model="benchEnabled" type="checkbox" :disabled="!status.armed || requestBusy"> 启用台架操控
    </label>
    <div class="stick-controls">
      <div
        ref="pad" class="stick-pad" :class="{ dragging: drag }" role="group" aria-label="操船方向"
        :aria-disabled="!stickEnabled" aria-describedby="usv-stick-hint"
        @pointerdown="startDrag" @pointermove="moveStick" @pointerup="endDrag"
        @pointercancel="endDrag" @lostpointercapture="endDrag" @contextmenu.prevent
      >
        <svg class="stick-face" viewBox="0 0 100 100" aria-hidden="true">
          <circle cx="50" cy="50" r="46" fill="#202529" stroke="#434c50" stroke-width=".6" />
          <circle cx="50" cy="50" r="25.5" fill="#252c31" stroke="#aab3bb44" stroke-width=".6" />
          <circle cx="50" cy="50" r="22" stroke="#aab3bb2a" stroke-width=".6" />
          <path d="M50 2v3 M50 95v3 M2 50h3 M95 50h3" stroke="currentColor" />
          <path d="M16 16l1.6 1.6 M84 16l-1.6 1.6 M16 84l1.6-1.6 M84 84l-1.6-1.6" stroke="#65737c" stroke-width=".6" />
        </svg>
        <!-- 指针统一由盘面处理，保留原按钮的键盘及辅助技术激活方式。 -->
        <button
          v-for="direction in directions" :key="direction.action" type="button"
          class="stick-direction" :data-direction="direction.action" :class="{ chosen: selected === direction }"
          :disabled="!directionEnabled(direction.action)" @click="$event.detail === 0 && !drag && send(direction.action)"
        >
          <component :is="direction.icon" :size="15" aria-hidden="true" />{{ direction.label }}
        </button>
        <span class="stick-grip" aria-hidden="true" :style="{ transform: tilt ? `translate3d(${tilt.x}px, ${tilt.y}px, 0)` : undefined }">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <path d="M6 7h12M4 12h16M6 17h12" />
          </svg>
        </span>
      </div>
      <div class="stick-actions">
        <div class="stick-readout">
          <span>四向映射</span>
          <output :class="{ chosen: selected && directionEnabled(selected.action) }">
            <component :is="selected?.icon ?? LocateFixed" :size="17" aria-hidden="true" />
            {{ selected?.label ?? (requestBusy ? '处理中' : stickEnabled ? '已回中' : '未启用') }}
          </output>
        </div>
        <button type="button" class="stick-stop" :disabled="requestBusy || !status.reachable" @pointerdown="resetStick" @click="send('stop')">
          停止网页操船
        </button>
      </div>
    </div>
    <p id="usv-stick-hint" class="stick-hint">
      <template v-if="tilt && selected">
        <b>{{ Math.floor(tilt.angle) }}°</b>
        {{ directionEnabled(selected.action) ? '松开发送一次，回中取消' : '该方向不可用' }}
      </template>
      <template v-else><component :is="stickEnabled ? Mouse : LockKeyhole" :size="14" aria-hidden="true" />{{ stickHint }}</template>
    </p>
    <p v-if="inManual && status.manualBench">每次最多 {{ status.manualBench.pulseMs / 1000 }} 秒，{{ status.manualBench.steeringChannel ? '油门或转向' : '油门' }}偏离中位最多 {{ status.manualBench.maxOffsetUs }} 微秒，到期交还遥控。</p>
    <p v-else-if="status.motionLimits && status.motionLimitsVerified">速度上限 · 前后 {{ status.motionLimits.linearMps.toFixed(2) }} m/s · 转向 {{ (status.motionLimits.yawRadPerSecond * 180 / Math.PI).toFixed(1) }}°/s</p>
    <p v-else>低速上限待确认，运动已禁用。</p>
    <p v-if="!inManual">到期自动回中，回中时暂停新动作。</p>
    <p v-if="notice" role="status">{{ notice }}</p>
  </section>
</template>

<style scoped>
.usv-pilot { display: grid; gap: .55rem; border-top: 1px solid #41474d; padding: 1rem 0; }
.usv-pilot h2, .usv-pilot p { margin: 0; }
.usv-pilot h2 { font-size: .95rem; }
.usv-pilot p { font-size: .82rem; color: #b0b8bf; }
.usv-controls { display: flex; flex-wrap: wrap; gap: .4rem; }
.mode-label { align-self: center; font-size: .82rem; color: #b0b8bf; }
.arm-confirmation { display: grid; gap: .45rem; border-left: 2px solid #f4c374; padding-left: .65rem; }
.usv-controls button, .usv-controls select { border: 1px solid #41474d; border-radius: .35rem; background: #1b1f23; color: #edf0f2; padding: .42rem .55rem; }

.arm-confirmation p { color: #f4c374; }
.arm-confirmation button:first-of-type:enabled, .stick-stop:enabled { color: #ff989e; background: #44252a; border-color: #7f424d; }

.stick-controls {
  --stick-gold: var(--flight-accent, #f2cd78);
  display: flex;
  align-items: center;
  gap: clamp(8px, 4cqi, 15px);
  width: 100%;
  max-width: 380px;
  justify-self: center;
  padding: 14px 0 9px;
  border-top: 1px solid var(--flight-divider, #41474d);
}
.stick-pad {
  position: relative;
  flex: 0 0 min(56%, 183px);
  aspect-ratio: 1;
  border: 1px solid #566067;
  border-radius: 50%;
  background: #1b2024;
  box-shadow: inset 0 0 0 3px #222a2e, 0 1px 3px #0e1013;
  color: var(--stick-gold);
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  cursor: grab;
}
.stick-pad.dragging { cursor: grabbing; }
.stick-pad[aria-disabled='true'] { cursor: default; filter: saturate(.5); opacity: .82; }
.stick-face { position: absolute; inset: 0; width: 100%; height: 100%; fill: none; pointer-events: none; }
.stick-pad .stick-direction {
  position: absolute;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-width: 32px;
  min-height: 32px;
  transform: translate(-50%, -50%);
  border: 0;
  border-radius: 6px;
  padding: 0;
  background: transparent;
  color: #dbe4e7;
  font-size: 11px;
  line-height: 1.3;
  cursor: pointer;
}
.stick-direction[data-direction='forward'] { top: 17%; left: 50%; }
.stick-direction[data-direction='right'] { top: 50%; left: 83.5%; }
.stick-direction[data-direction='reverse'] { top: 83%; left: 50%; flex-direction: column-reverse; }
.stick-direction[data-direction='left'] { top: 50%; left: 16.5%; }
.stick-pad .stick-direction:disabled { background: transparent; color: #929ca5; cursor: default; }
.stick-direction:enabled svg, .stick-direction:enabled:is(.chosen, :hover), .stick-readout .chosen { color: var(--stick-gold); }
.stick-grip {
  position: absolute;
  inset: 32.8%;
  display: grid;
  place-items: center;
  border-radius: 50%;
  border: 1px solid #d8b66d;
  background: linear-gradient(165deg, #56544b, #3d3931);
  box-shadow: 0 4px 8px #080b0d99, 0 0 0 3px #14191c, 0 0 0 4px #e8bd6d40;
  pointer-events: none;
  transition: transform .2s cubic-bezier(.32, 1.55, .56, 1);
}
.stick-grip::before {
  content: '';
  position: absolute;
  inset: 9%;
  border-radius: 50%;
  border: 1px solid #ffc96855;
  background: linear-gradient(150deg, #62583e, #403b31);
  box-shadow: inset 0 1px 4px #22170538;
}
.stick-grip svg { position: relative; width: 46%; height: 46%; }
.dragging .stick-grip { transition: none; box-shadow: 0 5px 10px #080b0d99, 0 0 0 2px #14191c, 0 0 0 3px var(--stick-gold); }
.stick-actions { display: grid; flex: 1; gap: 12px; min-width: 0; }
.stick-readout {
  display: grid;
  align-content: center;
  justify-items: center;
  gap: 5px;
  min-height: 65px;
  border: 1px solid #3a4249;
  border-radius: 6px;
  background: #1c2226;
  color: #acb8bf;
  font-size: 11px;
}
.stick-readout output, .stick-stop, .usv-pilot .stick-hint { display: flex; align-items: center; justify-content: center; gap: 5px; }
.stick-readout output { font-size: 15px; font-weight: 600; color: #e2e8ea; }
.stick-readout svg { color: var(--stick-gold); }
.stick-stop { min-height: 36px; padding: 4px 2px; font-size: 12px; font-weight: 600; border: 1px solid #514047; border-radius: 6px; }
.stick-stop::before { content: ''; width: 9px; height: 9px; flex: none; border-radius: 2px; background: currentColor; }
.stick-stop:enabled { cursor: pointer; }
.stick-stop:enabled:hover { background: #562d32; border-color: #ff989e; }
.usv-pilot .stick-hint { min-height: 18px; font-size: 12px; line-height: 1.45; }
.stick-hint b { color: var(--flight-accent, #f2cd78); font-variant-numeric: tabular-nums; }
@container (max-width: 291px) {
  .stick-controls, .stick-actions { gap: 8px; }
  .stick-readout { min-height: 57px; }
  .stick-stop { font-size: 11px; gap: 4px; }
  .stick-direction svg { width: 13px; height: 13px; }
}
@media (prefers-reduced-motion: reduce) {
  .stick-grip { transition: none; }
}
</style>
