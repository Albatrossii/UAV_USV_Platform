<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { fetchGimbalCameraFrame, fetchGimbalCameraStatus, sendGimbalCameraCommand } from '@/api/gimbalCamera'
import { createSerialRequestQueue } from '@/composables/createSerialRequestQueue'
import { useGimbalMoveStopGuard } from '@/composables/useGimbalMoveStopGuard'
import { useAuthStore } from '@/stores/auth'
import type { GimbalCameraStatus } from '@/types/gimbalCamera'

const directions = [
  { key: 'UP', name: '上转', icon: '↑' }, { key: 'LEFT', name: '左转', icon: '←' },
  { key: 'RIGHT', name: '右转', icon: '→' }, { key: 'DOWN', name: '下转', icon: '↓' },
] as const
type Direction = (typeof directions)[number]['key']
const auth = useAuthStore()
const status = ref<GimbalCameraStatus | null>(null)
const statusError = ref('')
const commandMessage = ref('')
const commandError = ref(false)
const frameUrl = ref('')
const busy = ref(false)
const direction = ref<Direction | null>(null)
const queue = createSerialRequestQueue()
let mounted = false
let checkingStatus = false
let checkingFrame = false
let seenFrame = false
let frameSince = 0
let lastFrameAt = 0
let statusAt = 0
let motionTimer: number | undefined
let frameTimer: number | undefined
let statusTimer: number | undefined

const guard = useGimbalMoveStopGuard(() => {
  window.clearInterval(motionTimer)
  motionTimer = undefined
  direction.value = null
  void queue.run(async () => {
    try {
      await sendGimbalCameraCommand({ command: 'PTZ_STOP' })
    } catch {
      if (mounted) {
        commandError.value = true
        commandMessage.value = '停止请求未确认，请现场核对云台。'
      }
    }
  })
})

const controlAvailable = computed(() => Boolean(auth.user?.role === 'ADMIN' && status.value?.configured
  && status.value.connected && status.value.controlEnabled && !status.value.safetyFault && !statusError.value))
const canMove = computed(() => controlAvailable.value && ['PTZ_MOVE', 'PTZ_STOP'].every(command => status.value?.supportedCommands.includes(command)))
const canHome = computed(() => controlAvailable.value && status.value?.supportedCommands.includes('PTZ_HOME'))

async function refreshStatus() {
  if (!mounted || checkingStatus) return
  checkingStatus = true
  try {
    const next = await fetchGimbalCameraStatus()
    if (!mounted) return
    status.value = next
    statusAt = Date.now()
    statusError.value = ''
    if (!canMove.value) guard.stop()
  } catch (error) {
    if (mounted) {
      statusTimeOut()
      statusError.value = error instanceof Error ? error.message : '云台状态读取失败。'
    }
  } finally {
    checkingStatus = false
  }
}

function statusTimeOut() {
  statusAt = 0
  status.value = null
  guard.stop()
}

function removeFrame() {
  if (frameUrl.value) URL.revokeObjectURL(frameUrl.value)
  frameUrl.value = ''
}

async function refreshFrame() {
  if (!mounted) return
  if (lastFrameAt && Date.now() - lastFrameAt > 2500) removeFrame()
  if (statusAt && Date.now() - statusAt > 6500) statusTimeOut()
  if (checkingFrame) return
  checkingFrame = true
  try {
    const frame = await fetchGimbalCameraFrame(frameSince)
    if (!mounted || !frame || frame.timestamp <= frameSince) return
    frameSince = frame.timestamp
    // The first response can be the provider's cached last frame. Wait for an advancing frame.
    if (!seenFrame) { seenFrame = true; return }
    const url = URL.createObjectURL(frame.blob)
    removeFrame()
    frameUrl.value = url
    lastFrameAt = Date.now()
  } catch {
    // The previous image expires on the regular timer, including during gateway errors.
  } finally {
    checkingFrame = false
  }
}

async function sendMotion() {
  if (!guard.active.value || busy.value || !direction.value) return
  if (!canMove.value || Date.now() - statusAt > 6500) { guard.stop(); return }
  const expected = direction.value
  busy.value = true
  try {
    await queue.run(async () => {
      if (!mounted || !guard.active.value || expected !== direction.value) return
      await sendGimbalCameraCommand({ command: 'PTZ_MOVE', parameters: { direction: expected, speed: 3 } })
    })
  } catch (error) {
    if (mounted) {
      commandError.value = true
      commandMessage.value = error instanceof Error ? error.message : '云台移动请求失败。'
      guard.stop()
    }
  } finally {
    busy.value = false
  }
}

function startMove(key: Direction) {
  if (!canMove.value || busy.value || !guard.start()) return
  commandMessage.value = ''
  commandError.value = false
  direction.value = key
  void sendMotion()
  motionTimer = window.setInterval(sendMotion, 300)
}

function startPointerMove(event: PointerEvent, key: Direction) {
  if (event.button === 0 && event.isPrimary) startMove(key)
}

function startKeyboardMove(event: KeyboardEvent, key: Direction) {
  if ((event.key === ' ' || event.key === 'Enter') && !event.repeat) {
    event.preventDefault()
    startMove(key)
  }
}

async function home() {
  if (!canHome.value || guard.active.value || busy.value || Date.now() - statusAt > 6500) return
  busy.value = true
  commandError.value = false
  try {
    const result = await queue.run(() => sendGimbalCameraCommand({ command: 'PTZ_HOME' }))
    commandMessage.value = result.detail || '回中请求已提交，请以设备状态为准。'
  } catch (error) {
    commandError.value = true
    commandMessage.value = error instanceof Error ? error.message : '回中请求失败。'
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  mounted = true
  guard.attach()
  void refreshStatus()
  void refreshFrame()
  statusTimer = window.setInterval(refreshStatus, 2500)
  frameTimer = window.setInterval(refreshFrame, 160)
})

onBeforeUnmount(() => {
  mounted = false
  guard.dispose()
  window.clearInterval(statusTimer)
  window.clearInterval(frameTimer)
  removeFrame()
})
</script>

<template>
  <div class="camera-content">
    <div class="camera-frame">
      <img v-if="frameUrl" :src="frameUrl" alt="平台云台实时画面" />
      <span v-else>等待平台云台的新视频帧</span>
    </div>
    <p class="camera-note">使用平台配置的独立光电源。</p>
    <p class="camera-note" :class="{ 'camera-error': statusError }" role="status">{{ statusError || status?.detail || '正在读取云台状态…' }}</p>
    <div v-if="status?.supportedCommands.some(command => ['PTZ_HOME', 'PTZ_MOVE'].includes(command))" class="camera-actions">
      <button v-for="entry in directions" :key="entry.key" type="button" :disabled="!canMove || (busy && !guard.active.value)"
        :aria-label="entry.name" :aria-pressed="direction === entry.key"
        @pointerdown="startPointerMove($event, entry.key)" @pointerup="guard.stop" @pointerleave="guard.stop" @pointercancel="guard.stop"
        @keydown="startKeyboardMove($event, entry.key)" @keyup="guard.stop" @blur="guard.stop">{{ entry.icon }}</button>
      <button type="button" :disabled="!canHome || busy || guard.active.value" @click="home">回中</button>
    </div>
    <p v-if="commandMessage" class="camera-note" :class="{ 'camera-error': commandError }" role="status">{{ commandMessage }}</p>
  </div>
</template>

<style scoped>
.camera-frame { display: grid; place-items: center; aspect-ratio: 16 / 9; color: #b5bec5; font-size: 12px; border: 1px solid #454c53; border-radius: 5px; overflow: hidden; background: #191c20; }
.camera-frame img { width: 100%; height: 100%; object-fit: contain; }
.camera-note { color: #b2bcc4; font-size: 12px; margin: 8px 0 0; line-height: 1.55; }
.camera-error { color: #ffae9e; }
.camera-actions { margin-top: 9px; display: flex; flex-wrap: wrap; gap: 5px; }
.camera-actions button { min-width: 36px; padding: 5px 7px; font: inherit; font-size: 12px; color: #e9edf0; background: #202429; border: 1px solid #545c63; border-radius: 4px; }
.camera-actions button[aria-pressed='true'] { color: #f2cd78; border-color: #a88c50; }
.camera-actions button:disabled { opacity: .45; }
</style>
