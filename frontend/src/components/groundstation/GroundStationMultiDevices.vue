<script setup lang="ts">
import ContextHelp from '@/components/common/ContextHelp.vue'
import type { GroundDevice } from '@/api/groundStation'
import { localEdition } from '@/portable/edition'
import { serializeGroundPlan, type GroundPlan } from '@/utils/groundStationPlan'
import { computed, ref } from 'vue'
const props = defineProps<{devices:GroundDevice[];selectedDeviceCode:string;drafts:Record<string,GroundPlan>;storageIssue:string;sourceAvailable:boolean}>()
const selected = computed(() => props.devices.find(d => d.deviceCode === props.selectedDeviceCode))
const locateBlock = computed(() => !selected.value ? '请先选择设备' : !selected.value.online ? '设备离线'
  : !selected.value.positionValid ? '暂无有效定位' : '')
const canFit = computed(() => props.devices.some(d => (d.online && d.positionValid)
  || props.drafts[d.deviceCode]?.items.some(item => item.kind !== 'roi')))
const emit=defineEmits<{selectDevice:[code:string];locateDevice:[code:string];fit:[]}>()
const fixNames:Record<number,string>={0:'无定位',1:'无定位',2:'二维定位',3:'单点定位',4:'差分定位',5:'RTK 浮点解',6:'RTK 固定解'}
const exportError = ref('')
function exportDraft(code: string) {
  const plan = props.drafts[code]
  if (!plan) return
  exportError.value = ''
  try {
    const file = new Blob([serializeGroundPlan(plan)], { type: 'application/json' })
    const url = URL.createObjectURL(file)
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    const link = document.createElement('a')
    link.download = code + '.ground-plan.json'
    link.href = url
    link.click()
  } catch {
    exportError.value = '导出失败，请保留当前标签页并检查草稿。'
  }
}
</script>
<template>
  <section class="multi-devices" aria-labelledby="real-multi-title">
    <header><h2 id="real-multi-title">真实设备</h2><span>{{localEdition ? '本地版' : sourceAvailable ? '在线 ' + devices.filter(d => d.online).length + ' / ' + devices.length + ' 台' : '等待遥测'}}</span></header>
    <p v-if="localEdition" role="status">连接平台并登录后可查看真实设备。</p>
    <p v-else-if="!sourceAvailable" role="status">遥测适配器离线，正在重连</p>
    <p v-else-if="!devices.length" role="status">未收到设备心跳</p>
    <div class="multi-device-list" role="group" aria-label="选择真实设备">
      <button v-for="(device,index) in devices" :key="device.deviceCode" type="button" class="multi-device"
        :data-device-code="device.deviceCode" :data-lane="index===0?'one':index===1?'two':undefined"
        :aria-pressed="selectedDeviceCode===device.deviceCode" @click="emit('selectDevice',device.deviceCode)">
        <strong>{{device.displayName || device.deviceCode}}</strong><code>{{device.deviceCode}}</code>
        <small>{{device.type==='USV'?'无人船':'无人机'}} · {{device.online?'在线':'离线'}} · {{!device.online || device.armed == null ? '解锁状态未知' : device.armed?'已解锁':'未解锁'}}</small>
        <small>{{!device.online ? '遥测已过期' : !device.positionValid ? '暂无有效定位' : fixNames[device.gpsFix ?? -1] || '定位状态未知'}}</small>
        <small>{{drafts[device.deviceCode]?.items.filter(p=>p.kind==='waypoint').length??0}} 个航点 · {{ device.type === 'USV' && device.deviceCode === 'usv-01' ? '以船端核验为准' : device.missionUploadEnabled ? '支持任务下发' : '任务写入未开放' }}</small>
      </button>
    </div>
    <p v-if="storageIssue" role="alert">{{storageIssue}}</p>
    <details v-if="storageIssue && Object.keys(drafts).length" class="draft-export">
      <summary>导出本页草稿</summary>
      <div class="multi-actions">
        <button v-for="code in Object.keys(drafts)" :key="code" type="button" @click="exportDraft(code)">
          导出 {{ code }}
        </button>
      </div>
      <p v-if="exportError" role="alert">{{ exportError }}</p>
    </details>
    <div class="multi-actions">
      <button type="button" :title="locateBlock || '定位当前设备'" :disabled="!!locateBlock" @click="emit('locateDevice',selectedDeviceCode)">定位设备</button>
      <button type="button" :title="canFit ? '查看全部设备与航点' : '暂无可显示的定位或航点'" :disabled="!canFit" @click="emit('fit')">全览设备与航点</button>
      <ContextHelp title="多机地图说明">
        <p><strong>设备位置</strong>地图显示设备最近的有效遥测位置。定位过期后，定位按钮会停用。</p>
        <p><strong>任务草稿</strong>各设备的航线分别保存在当前浏览器。多机地图不显示本地演练进度。</p>
      </ContextHelp>
    </div>
  </section>
</template>
<style scoped>
.multi-devices { display: grid; gap: 9px; padding-bottom: 13px; margin-bottom: 13px; border-bottom: 1px solid #41474d; font-size: 12px; }
.multi-devices header { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.multi-devices h2 { font-size: 14px; margin: 0; }
.multi-devices header span { color: #f2cd78; }
.multi-devices p { margin: 0; line-height: 1.6; }
.multi-device-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; }
.multi-device { display: grid; gap: 4px; min-width: 0; text-align: left; padding: 8px; border: 1px solid #41474d; border-radius: 5px; background: #1b1f23; color: #d8dfe5; font: inherit; cursor: pointer; }
.multi-device[data-lane=one] { --lane: #5ce1cd; }
.multi-device[data-lane=two] { --lane: #d2a4ff; }
.multi-device[aria-pressed='true'] { border-color: var(--lane, #f2cd78); background: color-mix(in srgb, var(--lane, #f2cd78) 9%, white); }
.multi-device strong { color: var(--lane, #f2cd78); }
.multi-device small { color: #b0b8bf; }
.multi-device code { overflow-wrap: anywhere; }
.multi-actions { display: flex; flex-wrap: wrap; gap: 7px; }
.multi-actions button { background: #453d2c; color: #f2cd78; border: 1px solid #41474d; border-radius: 4px; padding: 5px 7px; font: inherit; cursor: pointer; }
.multi-actions button:disabled { cursor: default; }

.multi-devices [role='alert'] { color: #ff989e; overflow-wrap: anywhere; }
.draft-export summary { cursor: pointer; color: #f2cd78; }
.draft-export .multi-actions { margin-top: 6px; }
.draft-export button { max-width: 100%; overflow-wrap: anywhere; }
</style>
