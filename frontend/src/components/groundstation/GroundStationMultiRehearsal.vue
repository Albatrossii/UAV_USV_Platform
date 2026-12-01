<script setup lang="ts">
import { computed, ref } from 'vue'
import { Play, Square, Upload } from '@lucide/vue'

import {
  multiSlots,
  multiWaypointSlots,
  useMultiWaypointRehearsalStore,
  type MultiWaypointSlot,
} from '@/stores/multiWaypointRehearsal'

defineProps<{ selectedSlot: MultiWaypointSlot }>()
const emit = defineEmits<{ selectSlot: [slot: MultiWaypointSlot]; started: [] }>()
const rehearsal = useMultiWaypointRehearsalStore()
const error = ref('')

const running = computed(() => rehearsal.session?.phase === 'RUNNING')
const ready = computed(() => rehearsal.session?.phase === 'UPLOADED' && !rehearsal.draftOutdated)
const canUpload = computed(() => !running.value && !ready.value
  && multiSlots.every(slot => !rehearsal.validationErrors[slot]))
const groupStatus = computed(() => {
  switch (rehearsal.session?.phase) {
    case 'UPLOADED': return ready.value ? '两份任务已确认，等待开始' : '草稿已修改，请重新确认两份任务'
    case 'RUNNING': return '双机演练进行中'
    case 'COMPLETED': return '两台设备均已完成'
    case 'ABORTED': return '双机演练已中止'
    default: return '为两台设备分别设置起飞点和航点'
  }
})

function slotStatus(slot: MultiWaypointSlot) {
  const progress = rehearsal.progress[slot]
  if (!progress) return rehearsal.validationErrors[slot] ? '待规划' : '待确认'
  switch (progress.phase) {
    case 'ASCENT': return '模拟起飞中'
    case 'WAYPOINT': return `飞向航点 ${progress.activeWaypoint}`
    case 'RETURN': return '返回起点'
    case 'FINISHED': return '已完成'
    case 'ABORTED': return '已中止'
    default: return '已确认'
  }
}

function perform(action: () => void) {
  error.value = ''
  try {
    action()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '演练操作失败。'
  }
}

function start() {
  perform(() => {
    rehearsal.startGroup()
    emit('started')
  })
}
</script>

<template>
  <section class="multi-rehearsal" aria-labelledby="multi-rehearsal-title">
    <header>
      <h2 id="multi-rehearsal-title">双机任务管理</h2>
      <span>本机仿真</span>
    </header>
    <div class="multi-device-list" role="group" aria-label="选择要编辑的演练设备">
      <button
        v-for="slot in multiSlots" :key="slot" type="button" class="multi-device"
        :data-lane="slot" :aria-pressed="selectedSlot === slot" @click="emit('selectSlot', slot)"
      >
        <span class="multi-device-name">{{ multiWaypointSlots[slot].label }}</span>
        <span class="multi-device-task">{{ rehearsal.drafts[slot].name || '未命名任务' }}</span>
        <small>{{ slotStatus(slot) }}</small>
        <small v-if="rehearsal.progress[slot]">
          航点 {{ rehearsal.progress[slot]?.reachedWaypoints }}/{{ rehearsal.progress[slot]?.totalWaypoints }}
        </small>
        <small v-else>{{ rehearsal.drafts[slot].items.filter(item => item.kind === 'waypoint').length }} 个航点</small>
      </button>
    </div>
    <p class="multi-status" role="status">{{ groupStatus }}</p>
    <p v-if="rehearsal.draftOutdated && rehearsal.session?.phase !== 'UPLOADED'" class="multi-note">
      草稿已修改，地图虚线为本次确认的航线。下一次演练需重新确认。
    </p>
    <p v-if="!running && rehearsal.validationErrors[selectedSlot]" class="multi-note">
      {{ multiWaypointSlots[selectedSlot].label }}：{{ rehearsal.validationErrors[selectedSlot] }}
    </p>
    <p v-if="error || rehearsal.storageIssue" role="alert" class="multi-note">{{ error || rehearsal.storageIssue }}</p>
    <div class="multi-actions">
      <button type="button" :disabled="!canUpload" @click="perform(rehearsal.uploadGroup)">
        <Upload :size="14" aria-hidden="true" />确认两份任务
      </button>
      <button type="button" :disabled="!ready" @click="start">
        <Play :size="14" aria-hidden="true" />同时开始演练
      </button>
      <button v-if="running" type="button" @click="perform(rehearsal.abortGroup)">
        <Square :size="14" aria-hidden="true" />中止演练
      </button>
      <button v-else-if="rehearsal.session" type="button" @click="perform(rehearsal.resetGroup)">清除演练记录</button>
    </div>
  </section>
</template>

<style scoped>
.multi-rehearsal { display: grid; gap: 9px; padding-bottom: 13px; margin-bottom: 13px; border-bottom: 1px solid #41474e; }
.multi-rehearsal header, .multi-actions { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.multi-rehearsal header { justify-content: space-between; }
.multi-rehearsal h2 { margin: 0; font-size: 14px; }
.multi-rehearsal header span, .multi-status { font-size: 12px; color: #f1c16e; }
.multi-rehearsal p { margin: 0; line-height: 1.5; }
.multi-device-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; }
.multi-device {
  display: grid;
  min-width: 0;
  gap: 3px;
  text-align: left;
  padding: 7px 8px;
  border: 1px solid #4d535c;
  border-radius: 5px;
  background: #1b1f23;
  color: #d7e1e8;
  cursor: pointer;
  font: inherit;
  font-size: 12px;
}
.multi-device[data-lane='one'] { --lane: #63e2dc; }
.multi-device[data-lane='two'] { --lane: #d2a4ff; }
.multi-device[aria-pressed='true'] { border-color: var(--lane); }
.multi-device-name { color: var(--lane); font-weight: 650; }
.multi-device-task { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.multi-device small { color: #b9c4ce; }
.multi-note { font-size: 12px; color: #bfcad4; }
.multi-actions button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid #635438;
  border-radius: 5px;
  padding: 5px 7px;
  background: #302a22;
  color: #ffdc9a;
  font: inherit;
  font-size: 12px;
}
.multi-actions button:disabled { opacity: .48; }
.multi-actions button:not(:disabled) { cursor: pointer; }
.multi-device:focus-visible, .multi-actions button:focus-visible { outline: 2px solid #f1c16e; outline-offset: 2px; }
</style>
