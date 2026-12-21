<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue'
import { fetchFcu, readFcu, type FcuSnapshot } from '@/api/flightController'
import { groundStationVehicleKey } from '@/composables/useGroundStationVehicle'
import { useAuthStore } from '@/stores/auth'
import { normalizePlatformDeviceCode } from '@/stores/platformWaypoint'
import GroundStationAutoFlight from './GroundStationAutoFlight.vue'
const vehicle = inject(groundStationVehicleKey)!
const auth = useAuthStore()
const data = ref<FcuSnapshot | null>(null)
const error = ref('')
const busy = ref(false)
const search = ref('')
const page = ref(0)
let generation = 0
let abort: AbortController | undefined
let timer: ReturnType<typeof setInterval> | undefined
const code = computed(() => vehicle.selectedDeviceCode.value)
const checkedAt = ref(0)
const snapshotFresh = computed(() => !!vehicle.adapterDevice.value && checkedAt.value > 0
  && vehicle.clock.value - checkedAt.value >= -1000 && vehicle.clock.value - checkedAt.value <= 5000)
const canObserve = computed(() => auth.user?.role === 'ADMIN' && !!vehicle.selected.value)
const readBlock = computed(() => {
  if (vehicle.readUnavailable.value) return vehicle.readUnavailable.value
  return busy.value || data.value?.operation?.status === 'RUNNING' ? '操作进行中' : ''
})
let refreshing = false
const stageNames: Record<string,string> = {QUEUED:'等待设备响应',FIRMWARE:'读取固件',READ_MISSION:'读取航线',READ_FENCE:'读取围栏',READ_RALLY:'读取集结点',PARAMETERS:'读取完整参数',COMPLETE:'操作完成',STOPPED:'操作停止',BACKUP:'备份原任务',UPLOAD:'下发任务',VERIFY:'回读校验',VERIFIED:'已校验',ARM:'等待解锁回执',MISSION_BEGIN:'确认航线起点',AUTO_START:'等待 AUTO 启动确认',FLIGHT_ACTION:'等待飞行控制确认'}
const filtered = computed(() => data.value?.parameters.filter(p=>p.name.toLowerCase().includes(search.value.trim().toLowerCase())) ?? [])
const visible = computed(()=>filtered.value.slice(page.value*50,page.value*50+50))
watch(search,()=>{page.value=0})
async function refresh() {
  if (!code.value || !canObserve.value || refreshing) return
  const version = generation
  const target = code.value
  refreshing = true
  try {
    const next = await fetchFcu(target, abort?.signal)
    if (version !== generation || target !== code.value) return
    if (!next?.deviceCode || normalizePlatformDeviceCode(next.deviceCode) !== target) {
      throw new Error('飞控响应与当前设备不符')
    }
    data.value = next
    checkedAt.value = Date.now()
    error.value = ''
  } catch (e) {
    if (version !== generation) return
    checkedAt.value = 0
    error.value = e instanceof Error ? e.message : '飞控信息读取失败'
  } finally {
    if (version === generation) refreshing = false
  }
}
async function read() {
  if (readBlock.value) return
  busy.value=true;const version=generation
  try { const job=await readFcu(code.value);if(version===generation && data.value)data.value.operation=job; await refresh() }
  catch(e){if(version===generation)error.value=e instanceof Error?e.message:'启动读取失败'}
  finally {if(version===generation)busy.value=false}
}
watch([code, canObserve],()=>{
  ++generation;abort?.abort();abort=new AbortController();clearInterval(timer)
  data.value=null;error.value='';search.value='';page.value=0;busy.value=false
  checkedAt.value = 0
  refreshing = false
  if (!canObserve.value || !code.value) return
  void refresh();timer=setInterval(()=>{void refresh()},2000)
},{immediate:true})
onBeforeUnmount(()=>{++generation;abort?.abort();clearInterval(timer)})
function missionCount(type:string) {
  const r=data.value?.lastRead?.missions[type]
  return r && 'items' in r ? String(r.items.length) : r && 'error' in r ? '未读到：'+r.error : '未读取'
}
</script>
<template>
<section class="fcu-read">
  <header>
    <h2>飞控信息</h2>
    <button type="button" :disabled="!!readBlock" :title="readBlock || '完整读取飞控'" @click="read">
      {{data?.operation?.status==='RUNNING'?'正在读取/操作…':'完整读取飞控'}}
    </button>
  </header>
  <p v-if="error" role="alert">{{error}}</p>
  <template v-if="data">
    <p v-if="!snapshotFresh" class="offline" role="status">飞控数据未更新 · 仅供回看</p>
    <p v-if="data.operation" role="status">{{stageNames[data.operation.stage] || data.operation.stage}} · {{data.operation.detail}}</p>
    <GroundStationAutoFlight :snapshot="data" :snapshot-fresh="snapshotFresh" />
    <p v-if="data.lastRead">上次读取 · {{new Date(data.lastRead.readAtMs).toLocaleString('zh-CN')}}</p>
    <dl class="mission-counts">
      <div><dt>航线 / 围栏 / 集结项</dt><dd>{{missionCount('MISSION')}} / {{missionCount('FENCE')}} / {{missionCount('RALLY')}}</dd></div>
    </dl>
    <details>
      <summary>
        飞控详情
        <span>参数 {{data.parametersReceived}} / {{data.parameterCount ?? '未知'}} · {{data.parametersComplete?'已收齐':'未收齐'}}</span>
      </summary>
      <dl>
        <div><dt>固件版本</dt><dd>{{data.firmware?.version ?? '尚未返回'}}</dd></div>
        <div><dt>飞控 HOME</dt><dd>{{data.home ? data.home.latitude.toFixed(7)+', '+data.home.longitude.toFixed(7) : '尚未返回'}}</dd></div>
      </dl>
    </details>
    <details v-if="data.parameters.length"><summary>全部参数（只读）</summary>
      <input v-model="search" aria-label="搜索飞控参数" placeholder="按参数名称搜索">
      <table><thead><tr><th>参数</th><th>数值</th><th>类型</th></tr></thead><tbody><tr v-for="p in visible" :key="p.index"><td>{{p.name}}</td><td>{{p.value ?? '无效/未知'}}</td><td>{{p.type}}</td></tr></tbody></table>
      <nav><button type="button" :disabled="page===0" @click="page--">上一页</button><span>第 {{page+1}} 页 · {{filtered.length}} 项</span><button type="button" :disabled="(page+1)*50>=filtered.length" @click="page++">下一页</button></nav>
    </details>
    <details v-if="Object.keys(data.system).length"><summary title="传感器与系统健康原始字段">传感器与系统健康</summary><dl><div v-for="(v,k) in data.system" :key="k"><dt>{{k}}</dt><dd>{{v}}</dd></div></dl></details>
    <details v-if="data.messages.length"><summary>飞控状态提示</summary><p v-for="(m,i) in data.messages.slice(-10)" :key="i">{{m.severity}} · {{m.text}}</p></details>
  </template>
</section>
</template>
<style scoped>
.fcu-read { font-size: 12px; overflow-wrap: anywhere; }
.fcu-read header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.fcu-read h2 { font-size: 14px; margin: 0; }
.fcu-read > p { margin: 5px 0 0; color: #b0b8bf; line-height: 1.45; }
.fcu-read > [role=status] { color: #edf0f2; }
.fcu-read button,.fcu-read input { background: #1b1f23; color: #edf0f2; border: 1px solid #41474d; border-radius: 5px; padding: 5px 8px; min-height: 30px; font: inherit; }
.fcu-read header button:enabled { background: #453d2c; color: #f2cd78; border-color: #41474d; }
.fcu-read header button:disabled { background: #1b1f23; color: #b0b8bf; cursor: not-allowed; }
.fcu-read button:enabled { cursor: pointer; }
.fcu-read dl { margin: 8px 0 0; display: grid; gap: 6px; }
.fcu-read dl>div { display: flex; justify-content: space-between; gap: 10px; }
.fcu-read dt { color: #b0b8bf; min-width: 0; }
.fcu-read dd { margin: 0; text-align: right; font-variant-numeric: tabular-nums; }
.mission-counts > div { flex-wrap: wrap; }
.fcu-read details { margin-top: 6px; }
.fcu-read summary { padding: 6px 8px; border: 1px solid #41474d; border-radius: 5px; background: #1b1f23; cursor: pointer; color: #d8dfe5; }
.fcu-read summary span { margin-left: 6px; font-size: 11px; color: #b0b8bf; }
.fcu-read summary:hover, .fcu-read details[open] > summary { color: #f2cd78; border-color: #41474d; background: #453d2c; }
.fcu-read summary:focus-visible { outline: 2px solid #f2cd78; outline-offset: 1px; }
.fcu-read input { width: 100%; box-sizing: border-box; margin: 8px 0; }
.fcu-read table { width: 100%; table-layout: fixed; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.fcu-read th:first-child { width: 43%; }
.fcu-read th:last-child { width: 20%; }
.fcu-read td,.fcu-read th { padding: 4px; border-bottom: 1px solid #41474d; text-align: left; }
.fcu-read nav { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 5px; margin-top: 8px; }
.fcu-read .offline { color: #f4c374; }
.fcu-read [role=alert] { color: #ff989e; }
</style>
