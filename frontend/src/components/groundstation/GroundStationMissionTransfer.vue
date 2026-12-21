<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue'
import { uploadFcu, fetchFcuOperation, type FcuOperation } from '@/api/flightController'
import { prepareFcuMission } from '@/utils/groundStationMission'
import type { GroundPlan } from '@/utils/groundStationPlan'
import { groundStationVehicleKey } from '@/composables/useGroundStationVehicle'
import { useAuthStore } from '@/stores/auth'
const props=defineProps<{plan:GroundPlan;targetDeviceCode?:string}>()
const vehicle=inject(groundStationVehicleKey)!
const auth=useAuthStore()
const action=ref<'upload'|'arm'|'auto'>('upload')
const autoMission=computed(()=>action.value==='auto')
const autoArm=computed(()=>action.value==='arm' || autoMission.value)
const needsSafety=computed(()=>autoArm.value)
const actionLabel=computed(()=>autoMission.value?'下发并启动真实 AUTO 航线':autoArm.value?'下发任务并解锁':'仅下发任务')
const safety=ref(false)
const dialog=ref<HTMLDialogElement|null>(null)
const feedback=ref('')
const job=ref<FcuOperation|null>(null)
const submitting=ref(false)
let timer:ReturnType<typeof setInterval>|undefined
let stopped=false
const prepared=computed(()=>{try{
  if(autoMission.value && !props.plan.returnToLaunch)throw new Error('真实 AUTO 航线须勾选完成后返航。')
  if(autoMission.value && props.plan.items.some(p=>p.kind!=='roi' && p.altitudeM<=0))throw new Error('真实 AUTO 起飞点和航点高度必须大于零。')
  return {items:prepareFcuMission(props.plan),error:''}
}catch(e){return {items:[],error:e instanceof Error?e.message:'任务无效'}}})
const available=computed(()=>auth.user?.role==='ADMIN' && vehicle.adapterDevice.value?.type==='UAV' && vehicle.adapterDevice.value.missionUploadEnabled && vehicle.adapterDevice.value.armed===false && (!autoMission.value || vehicle.adapterDevice.value.missionExecutionEnabled===true) && (!props.targetDeviceCode || props.targetDeviceCode===vehicle.selectedDeviceCode.value))
const running=computed(()=>submitting.value || job.value?.status==='RUNNING')
function open() {
  if(!available.value || prepared.value.error || running.value)return
  safety.value=false;feedback.value='';dialog.value?.showModal?.()
}
watch([vehicle.selectedDeviceCode, () => props.targetDeviceCode, () => props.plan], () => {
  action.value = 'upload'
})
watch(()=>[vehicle.selectedDeviceCode.value,props.targetDeviceCode,props.plan,JSON.stringify(props.plan),action.value,available.value],()=>{dialog.value?.close?.();safety.value=false})
async function poll() {
  const id=job.value?.operationId
  if(!id)return
  try { const next=await fetchFcuOperation(id);if(stopped || id!==job.value?.operationId)return;job.value=next;if(next.status!=='RUNNING')clearInterval(timer) }
  catch {if(!stopped)feedback.value='操作状态暂不可达；请核对飞控状态，不要重复下发。'}
}
async function submit() {
  if(!available.value || prepared.value.error || running.value || (needsSafety.value && !safety.value))return
  const body={clientRequestId:crypto.randomUUID(),deviceCode:vehicle.selectedDeviceCode.value,
    items:prepared.value.items.map(r=>({...r})),confirmReplace:true as const,armAfterUpload:autoArm.value,safetyConfirmed:safety.value,
    autoMissionAfterUpload:autoMission.value,flightConfirmed:autoMission.value && safety.value}
  dialog.value?.close?.();submitting.value=true
  try {const next=await uploadFcu(body);if(stopped)return;job.value=next;timer=setInterval(()=>{void poll()},1000)}
  catch(e){if(!stopped)feedback.value=(e instanceof Error?e.message:'未收到操作响应')+'；请先核对飞控任务和解锁状态，不要重复点击。'}
  finally{submitting.value=false}
}
onBeforeUnmount(()=>{stopped=true;clearInterval(timer)})
</script>
<template>
<section class="mission-transfer">
  <div class="transfer-options">
  <header><h2>实机任务下发</h2><strong>{{ vehicle.selectedDeviceCode.value?.toUpperCase() || '未选设备' }}</strong></header>
  <p v-if="!available" class="hint">
    <template v-if="!vehicle.selectedDeviceCode.value">请先选择目标无人机。</template>
    <template v-else-if="auth.user?.role !== 'ADMIN'">下发需要管理员权限。</template>
    <template v-else-if="!vehicle.adapterDevice.value">等待目标无人机实时遥测。</template>
    <template v-else-if="vehicle.adapterDevice.value.type !== 'UAV'">此处仅支持无人机，请在多机任务中选择无人船。</template>
    <template v-else-if="vehicle.adapterDevice.value.armed == null">尚未确认设备解锁状态。</template>
    <template v-else-if="vehicle.adapterDevice.value.armed">设备已解锁，不能替换航线。</template>
    <template v-else>当前设备不支持所选操作或与任务目标不符。</template>
  </p>
  <p v-if="prepared.error" class="hint">{{prepared.error}}</p>
  <p v-else>{{ prepared.items.length }} 项指令，另加飞控 HOME 项</p>
  <label>下发后动作
    <select v-model="action" aria-label="任务下发后动作" :disabled="running">
      <option value="upload">仅下发任务</option>
      <option value="arm">正常解锁（需通过飞控检查）</option>
      <option value="auto" :disabled="vehicle.adapterDevice.value?.missionExecutionEnabled!==true">真实 AUTO 航线（解锁并起飞执行）</option>
    </select>
  </label>
  <p v-if="autoMission" class="hint">真实飞行。校验后请求解锁并进入 AUTO 启动航线。须核对整机、场地、返航设置和接管条件。进度及悬停、返航、降落控制见“飞行监控”。</p>
  <p v-else-if="autoArm" class="hint">校验后会请求解锁，电机可能转动。请核对台架状态。</p>
  <button type="button" class="review-transfer" :class="{ caution: needsSafety }" :disabled="!available || !!prepared.error || running"
    :title="running ? '操作进行中' : !available ? '请先核对上方设备条件' : prepared.error || undefined"
    @click="open">{{ needsSafety ? actionLabel : '核对下发信息' }}</button>
  </div>
  <p v-if="needsSafety" class="pending-choice hint">已选操作 · {{ actionLabel }}</p>
  <p v-if="submitting" role="status">正在提交下发请求，请勿重复操作。</p>
  <p v-if="feedback" role="alert">{{feedback}}</p>
  <p v-if="job" role="status">{{job.deviceCode}} · {{job.stage}} · {{job.detail}}<br>状态：{{job.status}}<br>{{job.missionStarted?'AUTO 启动回执已确认，请在“飞行监控”核对执行与着陆状态':job.armed?'本次操作曾确认解锁；当前状态以实时遥测为准':'请以实时飞控状态为准'}}</p>
  <dialog ref="dialog">
    <h2>{{autoMission?'确认启动真实 AUTO 航线':autoArm?'确认下发并自动解锁':'确认替换飞控航线'}}</h2>
    <p>目标设备：<strong>{{vehicle.selectedDeviceCode.value.toUpperCase()}}</strong></p>
    <p>下发 {{prepared.items.length}} 项规划指令，另加飞控 HOME 项。将先备份再替换现有航线，并回读校验。</p>
    <p v-if="autoMission">将请求解锁并实际起飞执行航线，最后执行 RTL。返航位置以飞控为准。保留飞控预解锁检查，启动失败后可能保持已解锁，请核对实时状态。</p>
    <p v-else-if="autoArm">校验成功后会请求正常解锁，电机可能转动。飞控预解锁检查失败时会停止，不会强制解锁。</p>
    <label v-if="needsSafety"><input v-model="safety" type="checkbox">{{autoMission?'我已确认航线、飞行器与场地状态，具备接管条件，授权本次真实起飞及 AUTO 航线执行。':'我已确认全部桨叶拆除，电机固定牢靠，周围无人和杂物，允许本次台架操作。'}}</label>
    <div class="actions"><button type="button" @click="dialog?.close()">取消</button><button type="button" :disabled="needsSafety && !safety" @click="submit">{{autoMission?'确认真实起飞并执行航线':autoArm?'确认下发并解锁':'确认下发'}}</button></div>
  </dialog>
</section>
</template>
<style scoped>
.mission-transfer { display: grid; min-width: 0; gap: 6px; font-size: 12px; overflow-wrap: anywhere; }
.task-collapsed .transfer-options, .mission-transfer:not(.task-collapsed) .pending-choice,
.task-collapsed:not(:has(> p)) { display: none; }
.transfer-options { display: grid; gap: 6px; padding: 10px; border-radius: 8px; border: 1px solid #41474d; background: #1b1f23; }
.transfer-options header { display: flex; justify-content: space-between; gap: 8px; align-items: center; }
.transfer-options strong { color: #f2cd78; }
.mission-transfer h2 { font-size: 14px; margin: 0; }
.mission-transfer p { line-height: 1.6; color: #b0b8bf; }
.mission-transfer > p, .transfer-options p { margin: 0; }
.mission-transfer > p { padding: 7px 9px; background: #1b1f23; border-radius: 6px; }
.mission-transfer label { display: flex; align-items: flex-start; gap: 6px; line-height: 1.6; margin: 8px 0; }
.transfer-options label { display: grid; gap: 3px; margin: 2px 0; }
.mission-transfer input { accent-color: #f2cd78; }
.mission-transfer button { background: #453d2c; color: #f2cd78; border: 1px solid #41474d; padding: 7px 10px; border-radius: 5px; font: inherit; cursor: pointer; }
.mission-transfer .review-transfer:enabled { color: #102027; background: #f2cd78; border-color: #f2cd78; }
.mission-transfer .review-transfer.caution:enabled { color: #ff989e; background: #44252a; border-color: #7f424d; }
.mission-transfer button:disabled { cursor: default; }
.mission-transfer [role=alert] { color: #ff989e; }
.mission-transfer dialog { max-width: 440px; background: #252a2f; color: #edf0f2; border: 1px solid #edbd8d; border-radius: 8px; padding: 20px; }
.mission-transfer dialog::backdrop { background: #16254457; }
.actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 14px; }

.mission-transfer select { width: 100%; min-width: 0; background: #1b1f23; color: #edf0f2; border: 1px solid #41474d; border-radius: 5px; padding: 6px; font: inherit; }

.mission-transfer .hint, .mission-transfer dialog label, .mission-transfer dialog h2 { color: #f4c374; }
.mission-transfer .actions button:last-child:enabled { color: #ff989e; background: #44252a; border-color: #7f424d; }
</style>
