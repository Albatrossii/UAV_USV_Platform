import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { useAuthStore } from './auth'
import { normalizePlatformDeviceCode, readDraftRecord } from './platformWaypoint'
import { createGroundPlan, parseGroundPlan, serializeGroundPlan, type GroundPlan } from '@/utils/groundStationPlan'

const PREFIX='ground-station.real-multi-plans.v1:'
const MAX_RECORD_LENGTH = 8 * 1024 * 1024
const conflictNotice = '其他标签页已修改草稿，请先导出当前编辑再刷新。'

function serializeDevices(plans: Record<string, GroundPlan>) {
  return Object.fromEntries(Object.entries(plans).map(([code, plan]) => [code, serializeGroundPlan(plan)]))
}

function validCode(code: string) {
  return /^[a-z0-9][a-z0-9_-]{0,47}$/.test(code) && !['__proto__','constructor','prototype'].includes(code)
}

function readDeviceDrafts(raw: string) {
  if (raw.length > MAX_RECORD_LENGTH) throw new Error('Oversized device draft record')
  const data: unknown = JSON.parse(raw)
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid device drafts')
  const value: Record<string, GroundPlan> = {}
  let partial = false
  for (const [code, source] of Object.entries(data)) {
    if (!validCode(code) || typeof source !== 'string') {
      partial = true
      continue
    }
    try { value[code] = parseGroundPlan(source) }
    catch { partial = true }
  }
  return { value, partial }
}

export const useMultiDevicePlansStore=defineStore('real-multi-device-plans',()=>{
  const auth=useAuthStore()
  const account=computed(()=>auth.user?.username??null)
  const drafts=ref<Record<string,GroundPlan>>({})
  const storageIssue=ref('')
  let loading=false
  let writeKey: string | null = null
  let recoveryNotice = ''
  // All vehicles share one storage key. Keep a per-vehicle baseline so saving
  // another vehicle never copies an outdated plan over a different tab's edit.
  let baseline: Record<string, string> = {}
  let persisted: Record<string, string> = {}
  let savedSource: string | null = null
  watch(account,username=>{
    loading=true;drafts.value={};storageIssue.value=''
    writeKey = null
    recoveryNotice = ''
    savedSource = null
    baseline = {}
    persisted = {}
    try {
      if (!username) return
      const record = readDraftRecord(PREFIX + username, readDeviceDrafts)
      if (record.value) drafts.value = record.value
      savedSource = record.savedSource
      if (savedSource !== null && record.value) {
        persisted = serializeDevices(record.value)
        baseline = { ...persisted }
      }
      writeKey = record.writeKey
      if (record.recovering) {
        recoveryNotice = writeKey ? '部分草稿无法恢复，原记录已保留，修改将另存。' : '草稿恢复异常，已暂停自动保存。'
        storageIssue.value = recoveryNotice
      }
    } catch {storageIssue.value='草稿读取失败，已暂停自动保存。请导出备份。'}
    finally {loading=false}
  },{immediate:true,flush:'sync'})
  watch(drafts,plans=>{
    if(loading || !account.value || !writeKey)return
    try {
      const local = serializeDevices(plans)
      const current = localStorage.getItem(writeKey)
      if (current !== savedSource) {
        const remote = current === null ? null : readDeviceDrafts(current)
        if (!remote || remote.partial) {
          storageIssue.value = conflictNotice
          return
        }
        persisted = serializeDevices(remote.value)
        savedSource = current
      }

      const next = { ...persisted }
      const conflicts: string[] = []
      let changed = false
      for (const [code, value] of Object.entries(local)) {
        if (value === baseline[code] || value === persisted[code]) continue
        if (persisted[code] !== baseline[code]) {
          conflicts.push(code)
          continue
        }
        next[code] = value
        changed = true
      }
      if (changed) {
        const raw = JSON.stringify(next)
        if (raw.length > MAX_RECORD_LENGTH) throw new Error('Oversized device draft record')
        if (localStorage.getItem(writeKey) !== current) {
          storageIssue.value = conflictNotice
          return
        }
        localStorage.setItem(writeKey, raw)
        savedSource = raw
        persisted = next
      }
      for (const [code, value] of Object.entries(local)) {
        if (value === persisted[code]) baseline[code] = value
      }
      storageIssue.value = conflicts.length
        ? `${conflicts.join('、')} 草稿冲突，请先导出当前编辑再刷新。`
        : recoveryNotice
    } catch {storageIssue.value='多机草稿未保存，请导出备份并检查浏览器存储。'}
  },{deep:true,flush:'sync'})
  function ensureDevice(rawCode:string,type:'UAV'|'USV'){
    const code=normalizePlatformDeviceCode(rawCode)
    if (!validCode(code)) throw new Error('设备编号无效')
    if(!Object.prototype.hasOwnProperty.call(drafts.value,code))drafts.value[code]={...createGroundPlan(),name:code+' 任务',altitudeM:type==='USV'?0:50}
    return drafts.value[code]!
  }
  return {drafts,storageIssue,ensureDevice}
})
