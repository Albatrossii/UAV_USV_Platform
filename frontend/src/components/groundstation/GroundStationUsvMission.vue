<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { fetchCsrfToken } from '@/api/auth'
import type { GroundDevice } from '@/api/groundStation'
import { http } from '@/api/http'
import { useAuthStore } from '@/stores/auth'
import type { ApiResponse } from '@/types/api'
import type { GroundPlan } from '@/utils/groundStationPlan'

const props = defineProps<{ plan: GroundPlan; device?: GroundDevice }>()
interface MissionStatus {
  online: boolean
  mode: string | null
  canUpload: boolean
  canVerify?: boolean
  armed?: boolean
  canArm?: boolean
  armBlocked?: string | null
  canStart?: boolean
  startBlocked?: string | null
  navigationIssue?: string | null
  current: number | null
  reached: number | null
  storedItems: number | null
}

const auth = useAuthStore()
const endpoint = '/ground-station/usv-pilot/mission'
const status = ref<MissionStatus>()
const statusError = ref('')
const notice = ref('')
const pending = ref(false)
const confirmation = ref<string>()
const verified = ref<{ fingerprint: string; count: number; missionId?: string }>()
const armConfirming = ref(false)
const armChecklist = ref(false)
const startConfirming = ref(false)
const startChecklist = ref(false)
let timer: ReturnType<typeof setInterval> | undefined
let refreshing = false
let disposed = false

const points = computed(() => props.plan.items.filter(item => item.kind === 'waypoint')
  .map(({ lat, lon }) => ({ lat, lon })))
const fingerprint = computed(() => JSON.stringify(points.value))
const planError = computed(() => {
  if (props.plan.returnToLaunch || props.plan.fence.length || props.plan.rally.length || props.plan.items.some(item => item.kind !== 'waypoint')) {
    return '无人船只下发经纬度航点。请移除起飞点、兴趣点、围栏、集结点和返航选项。'
  }
  if (points.value.length < 1 || points.value.length > 80) return '请添加 1 到 80 个航点。'
  if (points.value.some(({ lat, lon }) => !Number.isFinite(lat) || !Number.isFinite(lon)
    || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0))) return '航点经纬度无效。'
  return ''
})
const heartbeat = computed(() => props.device?.online === true
  && props.device.heartbeatAgeMs != null && props.device.heartbeatAgeMs <= 3000)
const located = computed(() => heartbeat.value && props.device?.positionValid === true
  && props.device.positionAgeMs != null && props.device.positionAgeMs <= 3000)
const currentDraftVerified = computed(() => !planError.value && verified.value?.fingerprint === fingerprint.value)
const canUpload = computed(() => heartbeat.value && status.value?.online === true && status.value.canUpload
  && !planError.value && !pending.value)
const routeReady = computed(() => currentDraftVerified.value && located.value && status.value?.online === true
  && status.value.storedItems === (verified.value?.count ?? 0) + 1)
const armed = computed(() => status.value?.armed ?? props.device?.armed)
const canVerify = computed(() => heartbeat.value && status.value?.canVerify === true && !planError.value && !pending.value)
const canArm = computed(() => routeReady.value && status.value?.canArm === true && status.value.mode === 'HOLD'
  && armed.value === false && Boolean(verified.value?.missionId) && !pending.value)
const canStart = computed(() => routeReady.value && status.value?.canStart === true
  && armed.value === true && Boolean(verified.value?.missionId) && !pending.value)
watch([fingerprint, planError], () => {
  confirmation.value = undefined
  armConfirming.value = false
  armChecklist.value = false
  startConfirming.value = false
  startChecklist.value = false
})
watch(canStart, available => {
  if (!available && !pending.value) {
    startConfirming.value = false
    startChecklist.value = false
  }
})
watch(canUpload, available => { if (!available && !pending.value) confirmation.value = undefined })

async function refresh() {
  if (auth.user?.role !== 'ADMIN' || refreshing || pending.value || disposed) return
  refreshing = true
  try {
    const response = await http.get<ApiResponse<MissionStatus | null>>(endpoint, {
      validateStatus: code => code >= 200 && code < 600,
      timeout: 4500,
    })
    if (disposed || pending.value) return
    status.value = response.status === 200 ? response.data.data ?? undefined : undefined
    statusError.value = status.value ? '' : response.data.message || '未收到船端航点状态。'
  } catch (error) {
    if (!disposed && !pending.value) {
      status.value = undefined
      statusError.value = error instanceof Error ? error.message : '未收到船端航点状态。'
    }
  } finally {
    refreshing = false
  }
}

async function upload() {
  const expected = confirmation.value
  if (!canUpload.value || expected !== fingerprint.value) return
  const missionPoints = points.value
  confirmation.value = undefined
  pending.value = true
  verified.value = undefined
  notice.value = '正在上传并回读飞控航线…'
  try {
    const csrf = await fetchCsrfToken()
    if (disposed) return
    if (fingerprint.value !== expected || planError.value || !heartbeat.value || !status.value?.canUpload) {
      notice.value = '航线或设备状态已变化，请重新确认。'
      return
    }
    const { data } = await http.post<ApiResponse<{ count: number; missionId?: string }>>(endpoint, {
      points: missionPoints, confirmReplace: true,
    }, { headers: { [csrf.headerName]: csrf.token }, timeout: 36000 })
    if (disposed) return
    if (data.data?.count !== missionPoints.length) {
      notice.value = '回读数量与提交数量不符，请核对飞控任务。'
      return
    }
    verified.value = { fingerprint: expected, count: missionPoints.length, missionId: data.data.missionId }
    notice.value = fingerprint.value === expected
      ? '飞控已回读确认 ' + missionPoints.length + ' 个航点。'
      : '飞控已回读上一版航线，当前草稿需要重新下发。'
  } catch (error) {
    if (!disposed) {
      notice.value = (error instanceof Error ? error.message : '未收到飞控任务回执。')
        + ' 请先核对飞控任务，再决定是否重新下发。'
    }
  } finally {
    pending.value = false
    void refresh()
  }
}

async function verifyExisting() {
  if (!canVerify.value) return
  const expected = fingerprint.value
  const missionPoints = points.value
  pending.value = true
  verified.value = undefined
  notice.value = '正在读取飞控已有航线…'
  try {
    const csrf = await fetchCsrfToken()
    if (disposed) return
    if (fingerprint.value !== expected || planError.value || !heartbeat.value || !status.value?.canVerify) {
      notice.value = '航线或设备状态已变化，请重新核对。'
      return
    }
    const { data } = await http.post<ApiResponse<{ count: number; missionId: string }>>(
      endpoint + '/verify', { points: missionPoints },
      { headers: { [csrf.headerName]: csrf.token }, timeout: 15000 },
    )
    if (disposed) return
    if (data.data?.count !== missionPoints.length || !data.data.missionId) {
      notice.value = '飞控回读结果不完整，请核对当前航线。'
      return
    }
    verified.value = { fingerprint: expected, count: missionPoints.length, missionId: data.data.missionId }
    notice.value = fingerprint.value === expected ? '飞控已有航线与当前草稿一致。' : '当前草稿已变化，请重新核对。'
  } catch (error) {
    if (!disposed) notice.value = error instanceof Error ? error.message : '未收到飞控航线回读。'
  } finally {
    pending.value = false
    void refresh()
  }
}

async function armFromMission() {
  const proof = verified.value
  if (!canArm.value || !armConfirming.value || !armChecklist.value || !proof?.missionId) return
  pending.value = true
  notice.value = '已请求正常解锁，等待飞控回报…'
  try {
    const csrf = await fetchCsrfToken()
    if (disposed) return
    if (proof !== verified.value || !routeReady.value || status.value?.canArm !== true
      || status.value.mode !== 'HOLD' || armed.value !== false || !armConfirming.value || !armChecklist.value) {
      notice.value = '航线或飞控状态已变化，请重新确认。'
      return
    }
    await http.post<ApiResponse<{ detail: string }>>('/ground-station/usv-pilot/arming', { armed: true },
      { headers: { [csrf.headerName]: csrf.token }, timeout: 6000 })
    if (!disposed) notice.value = '飞控已回报解锁。核对现场条件后可单独确认启动 AUTO。'
  } catch (error) {
    if (!disposed) notice.value = (error instanceof Error ? error.message : '未收到解锁回执。') + ' 请核对飞控实际解锁状态。'
  } finally {
    pending.value = false
    armConfirming.value = false
    armChecklist.value = false
    void refresh()
  }
}

async function startAuto() {
  const proof = verified.value
  if (!canStart.value || !startConfirming.value || !startChecklist.value || !proof?.missionId) return
  pending.value = true
  notice.value = '正在复核飞控航线并等待 AUTO 模式回报…'
  try {
    const csrf = await fetchCsrfToken()
    if (disposed) return
    if (proof !== verified.value || !routeReady.value || status.value?.canStart !== true
      || armed.value !== true || !startConfirming.value || !startChecklist.value) {
      notice.value = '定位、航线或船端状态已变化，请重新确认。'
      return
    }
    verified.value = { ...proof, missionId: undefined }
    const response = await http.post<ApiResponse<{ mode: string; detail: string }>>(
      endpoint + '/start', { missionId: proof.missionId, confirmStart: true },
      { headers: { [csrf.headerName]: csrf.token }, timeout: 15000 },
    )
    if (disposed) return
    if (response.data.data?.mode === 'AUTO') {
      status.value = status.value && { ...status.value, mode: 'AUTO', canStart: false }
      notice.value = '飞控已回报 AUTO，正在执行的航点请查看任务进度。'
    } else {
      notice.value = '未确认进入 AUTO，请查看飞控实际模式。'
    }
  } catch (error) {
    if (!disposed) {
      notice.value = (error instanceof Error ? error.message : '未收到 AUTO 回执。')
        + ' 请核对实际飞控模式。'
    }
  } finally {
    pending.value = false
    startConfirming.value = false
    startChecklist.value = false
    void refresh()
  }
}

onMounted(() => { void refresh(); timer = setInterval(() => void refresh(), 2300) })
onBeforeUnmount(() => { disposed = true; clearInterval(timer) })
</script>

<template>
  <section v-if="auth.user?.role === 'ADMIN'" class="usv-mission" aria-label="无人船航点下发"
    :class="{ 'action-in-progress': pending || confirmation !== undefined || armConfirming || startConfirming }">
    <h2>无人船航点下发</h2>
    <ul class="preflight" aria-label="下水前检查">
      <li>飞控心跳 · {{ heartbeat ? '在线' : '离线或超时' }}</li>
      <li>导航定位 · {{ located ? '有效' : '等待有效定位' }}</li>
      <li>船端任务接口 · {{ status?.online ? '在线' : statusError || '正在检查' }}</li>
      <li>当前航线 · {{ currentDraftVerified ? '已回读确认' : '未回读确认' }}</li>
    </ul>
    <p v-if="status?.online" class="usv-live">
      飞控 {{ status.mode }} · {{ armed ? "已解锁" : "已上锁" }} · 已存 {{ status.storedItems == null ? '—' : Math.max(0, status.storedItems - 1) }} 个任务项
      <span v-if="status.mode === 'AUTO'"> · 当前航点 {{ status.current ?? '—' }} · 最近到达 {{ status.reached ?? '—' }}</span>
    </p>
    <p v-if="status?.online && !status.canUpload">替换航线前请在 HOLD 或 MANUAL 下上锁。若飞控已保存这条航线，可以先核对已有航线。</p>
    <p v-if="planError">{{ planError }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="status?.navigationIssue && status.mode !== 'AUTO'">{{ status.navigationIssue }}</p>
    <p v-if="routeReady && !canStart && status?.mode !== 'AUTO' && (armed ? status?.startBlocked !== status?.navigationIssue : status?.armBlocked)">
      {{ armed ? status?.startBlocked : status?.armBlocked }}
    </p>
    <button type="button" :disabled="!canVerify || confirmation !== undefined || armConfirming || startConfirming"
      @click="verifyExisting">核对飞控已有航线</button>
    <button v-if="confirmation === undefined" type="button" :disabled="!canUpload" @click="confirmation = fingerprint">下发并回读</button>
    <div v-else>
      <p>将替换无人船现有任务，共 {{ points.length }} 个航点。</p>
      <button type="button" :disabled="!canUpload" @click="upload">确认替换</button>
      <button type="button" @click="confirmation = undefined">取消</button>
    </div>
    <button v-if="!armed && !armConfirming" type="button" :disabled="!canArm || confirmation !== undefined || startConfirming"
      @click="armConfirming = true; armChecklist = false">解锁</button>
    <div v-if="armConfirming" class="arm-confirmation">
      <label><input v-model="armChecklist" type="checkbox" :disabled="pending" />
        我已确认船体周围安全，遥控器可接管，允许正常解锁。
      </label>
      <button type="button" :disabled="!canArm || !armChecklist" @click="armFromMission">确认解锁</button>
      <button type="button" :disabled="pending" @click="armConfirming = false; armChecklist = false">取消解锁</button>
    </div>
    <button v-if="!startConfirming" type="button" :disabled="!canStart || confirmation !== undefined || armConfirming"
      @click="startConfirming = true; startChecklist = false">启动 AUTO</button>
    <div v-else class="start-confirmation">
      <label><input v-model="startChecklist" type="checkbox" :disabled="pending" />
        我已现场核对实际船头航向、巡航速度和任务结束动作，确认水域安全并可随时遥控接管。
      </label>
      <button type="button" :disabled="!canStart || !startChecklist" @click="startAuto">确认启动航点任务</button>
      <button type="button" :disabled="pending" @click="startConfirming = false; startChecklist = false">取消启动</button>
    </div>
  </section>
</template>

<style scoped>
.usv-mission { font-size: 12px; padding: 10px; border-radius: 8px; border: 1px solid #41474d; background: #1b1f23; overflow-wrap: anywhere; }
.task-collapsed:not(.action-in-progress) > :not(.usv-live, [role=status]),
.task-collapsed:not(.action-in-progress):not(:has(.usv-live, [role=status])) { display: none; }
.usv-mission p { margin: 4px 0; }
.usv-mission button { margin-block: 3px; }
.usv-mission h2 { margin: 0 0 8px; font-size: 14px; }
.usv-mission p, .preflight { line-height: 1.6; color: #b0b8bf; }
.preflight { list-style: none; margin: 0 0 6px; padding: 6px 8px; background: #252a2f; border-radius: 5px; }
.usv-mission button { margin-right: 6px; padding: 7px 10px; border-radius: 5px; border: 1px solid #41474d; color: #f2cd78; background: #453d2c; }

.usv-mission :is(.arm-confirmation, .start-confirmation) { color: #f4c374; }
.usv-mission div > button:first-of-type:enabled { color: #ff989e; background: #44252a; border-color: #7f424d; }
</style>
