<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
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

onMounted(() => { void refresh(); interval = setInterval(refresh, 2000) })
onBeforeUnmount(() => { stopped = true; clearInterval(interval) })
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
    <div class="usv-controls">
      <button type="button" :disabled="requestBusy || !canMoveStraight" @click="send('forward')">前进</button>
      <button type="button" :disabled="requestBusy || !canMoveStraight" @click="send('reverse')">后退</button>
      <button type="button" :disabled="requestBusy || !canTurn" @click="send('left')">左转</button>
      <button type="button" :disabled="requestBusy || !canTurn" @click="send('right')">右转</button>
      <button type="button" :disabled="requestBusy || !status.reachable" @click="send('stop')">停止网页操船</button>
    </div>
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
.arm-confirmation button:first-of-type:enabled, .usv-controls:last-of-type button:last-of-type:enabled { color: #ff989e; background: #44252a; border-color: #7f424d; }
</style>
