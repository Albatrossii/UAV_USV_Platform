<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue'
import { fetchFcuOperation, sendFcuFlightAction, type FcuOperation, type FcuSnapshot } from '@/api/flightController'
import { groundStationVehicleKey } from '@/composables/useGroundStationVehicle'
import { useAuthStore } from '@/stores/auth'
const props=defineProps<{snapshot:FcuSnapshot; snapshotFresh:boolean}>()
const vehicle=inject(groundStationVehicleKey)!
const auth=useAuthStore()
const dialog=ref<HTMLDialogElement|null>(null)
const pending=ref<'HOLD'|'RTL'|'LAND'|null>(null)
const confirmed=ref(false)
const job=ref<FcuOperation|null>(null)
const submitting=ref(false)
const error=ref('')
const labels={HOLD:'悬停',RTL:'返航',LAND:'降落'}
let timer:ReturnType<typeof setInterval>|undefined
let generation=0
const raw=computed(()=>vehicle.adapterDevice.value)
const modeLabel=computed(()=>raw.value?.customMode==null?'未知':({0:'STABILIZE',2:'ALT_HOLD',3:'AUTO',4:'GUIDED',5:'LOITER',6:'RTL',9:'LAND',16:'POSHOLD'} as Record<number,string>)[raw.value.customMode]??String(raw.value.customMode))
const progressFresh = computed(() => {
  const at = props.snapshot.missionProgress?.receivedAtMs
  return props.snapshotFresh && !!at && vehicle.clock.value - at >= -1000 && vehicle.clock.value - at < 5000
})
const landed = computed(() => props.snapshotFresh ? props.snapshot.landedState : null)
const reachedTime = computed(() => {
  const at = props.snapshot.missionProgress?.reachedAtMs
  return at && Number.isFinite(new Date(at).getTime()) ? new Date(at).toLocaleTimeString('zh-CN') : ''
})
const missionState=computed(()=>progressFresh.value?({0:'未知',1:'无任务',2:'未启动',3:'任务活动中',4:'已暂停',5:'任务指令执行完成'} as Record<number,string>)[props.snapshot.missionProgress?.missionState??0]??'未知':'任务进度已过期或尚未收到')
const available=computed(()=>auth.user?.role==='ADMIN' && props.snapshot.missionExecutionEnabled && raw.value?.online && raw.value.armed && !submitting.value && job.value?.status!=='RUNNING')
watch(()=>vehicle.selectedDeviceCode.value,()=>{++generation;clearInterval(timer);dialog.value?.close?.();pending.value=null;confirmed.value=false;job.value=null;error.value='';submitting.value=false})
function open(action:'HOLD'|'RTL'|'LAND') {
  if(!available.value)return
  pending.value=action;confirmed.value=false;error.value='';dialog.value?.showModal?.()
}
async function poll() {
  const id=job.value?.operationId,version=generation
  if(!id)return
  try {const next=await fetchFcuOperation(id);if(version!==generation || id!==job.value?.operationId)return;job.value=next;if(next.status!=='RUNNING')clearInterval(timer)}
  catch {if(version===generation)error.value='操作状态暂不可达；不会自动重发，请核对实时飞控状态。'}
}
async function submit() {
  if(!available.value || !confirmed.value || !pending.value)return
  const version=generation,action=pending.value,deviceCode=vehicle.selectedDeviceCode.value
  dialog.value?.close?.();submitting.value=true
  try {
    const next=await sendFcuFlightAction({clientRequestId:crypto.randomUUID(),deviceCode,action,flightConfirmed:true})
    if(version!==generation)return
    job.value=next;if(next.status==='RUNNING')timer=setInterval(()=>{void poll()},1000)
  } catch(e) {if(version===generation)error.value=(e instanceof Error?e.message:'未收到响应')+'；不要重复点击，请核对实际状态。'}
  finally {if(version===generation)submitting.value=false}
}
onBeforeUnmount(()=>{++generation;clearInterval(timer)})
</script>
<template>
<section class="auto-flight" v-if="snapshot.missionExecutionEnabled">
  <h2>真实 AUTO 航线与飞行控制</h2>
  <p>模式 <strong>{{ modeLabel }}</strong> · {{raw?.armed==null?'解锁状态未知':raw.armed?'已解锁':'未解锁'}}</p>
  <p>{{missionState}}</p>
  <p>启动后仍需核对任务进度和着陆状态。</p>
  <p v-if="progressFresh" title="飞控任务序号包含 HOME、起飞和速度项，与地图航点编号不同">飞控序号 {{snapshot.missionProgress?.currentSeq ?? '—'}} · 共 {{snapshot.missionProgress?.total ?? '—'}} 项</p>
  <p v-if="progressFresh && snapshot.missionProgress?.lastReachedSeq != null && reachedTime">最近到达 {{snapshot.missionProgress.lastReachedSeq}} · {{reachedTime}}</p>
  <p>着陆状态 · {{landed===1?'飞控确认在地面':landed===2?'飞控报告在空中':landed===3?'起飞中':landed===4?'着陆中':'等待最新状态'}}</p>
  <div class="buttons"><button v-for="(label,action) in labels" :key="action" :disabled="!available" @click="open(action)">{{label}}</button></div>
  <p v-if="job" role="status">{{job.detail}} · {{job.status}}</p>
  <p v-if="error" role="alert">{{error}}</p>
  <dialog ref="dialog"><h2>确认真实{{pending?labels[pending]:''}}</h2>
    <p>目标：{{vehicle.selectedDeviceCode.value}}。将向真实飞控发送{{pending?labels[pending]:''}}指令；不会上锁或切断动力。</p>
    <label><input type="checkbox" v-model="confirmed">确认本次真实飞行操作</label>
    <div class="buttons"><button @click="dialog?.close()">取消</button><button :disabled="!confirmed || !available" @click="submit">确认发送</button></div>
  </dialog>
</section>
</template>
<style scoped>
.auto-flight { margin-top: 8px; padding: 9px; border: 1px solid #edbd8d; border-radius: 6px; font-size: 12px; }
.auto-flight h2 { font-size: 14px; margin: 0 0 8px; }
.auto-flight p { line-height: 1.5; margin: 4px 0; }
.buttons { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
.auto-flight > .buttons button { flex: 1 0 auto; }
.auto-flight button { background: #453d2c; color: #f2cd78; border: 1px solid #41474d; border-radius: 5px; padding: 7px 10px; cursor: pointer; }
.auto-flight button:disabled { cursor: default; }
.auto-flight dialog { background: #252a2f; color: #edf0f2; border: 1px solid #edbd8d; border-radius: 8px; max-width: 420px; padding: 20px; }
.auto-flight dialog::backdrop { background: #16254457; }
.auto-flight label { display: block; margin: 12px 0; }
.auto-flight [role=alert] { color: #ff989e; }

.auto-flight h2, .auto-flight dialog label { color: #f4c374; }
.auto-flight dialog .buttons button:last-child:enabled { background: #44252a; color: #ff989e; border-color: #7f424d; }
</style>
