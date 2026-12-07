import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'

import { useAuthStore } from '@/stores/auth'
import { createGroundPlan, parseGroundPlan, serializeGroundPlan, type GroundPlan } from '@/utils/groundStationPlan'
import { prepareWaypointRehearsal, type WaypointRehearsalRoute } from '@/utils/waypointRehearsal'
import { buildWaypointTimeline, calculateWaypointProgress, type RehearsalProgress } from '@/utils/waypointRehearsalTimeline'

export const multiSlots = ['one', 'two'] as const
export type MultiWaypointSlot = typeof multiSlots[number]

export const multiWaypointSlots = {
  one: { label: '模拟设备 1' },
  two: { label: '模拟设备 2' },
} as const

type Slots<T> = Record<MultiWaypointSlot, T>

type GroupPhase =
  | { readonly phase: 'UPLOADED'; readonly startedAt?: never; readonly endedAt?: never }
  | { readonly phase: 'RUNNING'; readonly startedAt: number; readonly endedAt?: never }
  | { readonly phase: 'COMPLETED' | 'ABORTED'; readonly startedAt: number; readonly endedAt: number }

export type MultiWaypointSession = GroupPhase & {
  readonly id: string
  readonly uploadedAt: number
  readonly routes: Readonly<Slots<WaypointRehearsalRoute>>
}

type GroupSnapshot = MultiWaypointSession & { readonly savedDrafts: Readonly<Slots<string>> }
type RouteCheck = { source: string; route: WaypointRehearsalRoute } | { error: string }

const DRAFT_PREFIX = 'ground-station.multi-plan.v1:'
const SESSION_PREFIX = 'ground-station.multi-rehearsal.v1:'
const MAX_RECORD_LENGTH = 8 * 1024 * 1024
let fallbackGroupId = 0

function perDevice<T>(project: (slot: MultiWaypointSlot) => T): Slots<T> {
  return { one: project('one'), two: project('two') }
}

function readRecord(raw: string): Record<string, unknown> {
  if (raw.length > MAX_RECORD_LENGTH) throw new Error('Saved group record is too large.')
  const decoded: unknown = JSON.parse(raw)
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error('Invalid saved group record.')
  return decoded as Record<string, unknown>
}

function readDrafts(value: unknown): Slots<string> {
  if (value && typeof value === 'object' && 'one' in value && 'two' in value
    && typeof value.one === 'string' && typeof value.two === 'string') {
    return { one: value.one, two: value.two }
  }
  throw new Error('Invalid saved device drafts.')
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function restoreGroup(raw: string): GroupSnapshot {
  const record = readRecord(raw)
  const { id, uploadedAt, phase, startedAt, endedAt } = record
  if (typeof id !== 'string' || !/^[\w-]{1,96}$/.test(id) || !isTimestamp(uploadedAt)) {
    throw new Error('Invalid saved group identity.')
  }

  const savedDrafts = readDrafts(record.savedDrafts)
  const routes = perDevice(slot => prepareWaypointRehearsal(parseGroundPlan(savedDrafts[slot])))
  const group = { id, uploadedAt, savedDrafts, routes }
  if (phase === 'UPLOADED') return { ...group, phase }
  if (!isTimestamp(startedAt) || startedAt < uploadedAt) throw new Error('Invalid group start time.')
  if (phase === 'RUNNING') return { ...group, phase, startedAt }
  if ((phase === 'COMPLETED' || phase === 'ABORTED') && isTimestamp(endedAt) && endedAt >= startedAt) {
    return { ...group, phase, startedAt, endedAt }
  }
  throw new Error('Invalid saved group outcome.')
}

export const useMultiWaypointRehearsalStore = defineStore('multi-waypoint-rehearsal', () => {
  const auth = useAuthStore()
  const account = computed(() => auth.user?.username ?? null)
  const drafts = ref<Slots<GroundPlan>>(perDevice(createGroundPlan))
  const snapshot = shallowRef<GroupSnapshot | null>(null)
  const now = ref(Date.now())
  const draftStorageIssue = ref('')
  const sessionStorageIssue = ref('')
  let recovering = false
  let timer: ReturnType<typeof setInterval> | undefined

  const session = computed<MultiWaypointSession | null>(() => snapshot.value)
  const checks = computed(() => perDevice<RouteCheck>(slot => {
    try {
      const source = serializeGroundPlan(drafts.value[slot])
      return { source, route: prepareWaypointRehearsal(parseGroundPlan(source)) }
    } catch (error) {
      return { error: error instanceof Error ? error.message : '请检查起飞点与航点。' }
    }
  }))
  const validationErrors = computed(() => perDevice(slot => {
    const result = checks.value[slot]
    return 'error' in result ? result.error : ''
  }))
  const draftOutdated = computed(() => {
    const active = snapshot.value
    return !!active && multiSlots.some(slot => {
      const result = checks.value[slot]
      return 'error' in result || result.source !== active.savedDrafts[slot]
    })
  })
  const timelines = computed(() => {
    const active = session.value
    return active ? perDevice(slot => buildWaypointTimeline(active.routes[slot])) : null
  })
  const progress = computed(() => perDevice<RehearsalProgress | null>(slot => {
    const active = session.value
    const timeline = timelines.value?.[slot]
    if (!active || !timeline) return null
    if (active.phase === 'UPLOADED') return calculateWaypointProgress(timeline, null)
    if (active.phase === 'COMPLETED') return calculateWaypointProgress(timeline, timeline.durationMs)

    const elapsed = (active.endedAt ?? now.value) - active.startedAt
    const interrupted = active.phase === 'ABORTED' && elapsed < timeline.durationMs
    return calculateWaypointProgress(timeline, elapsed, interrupted)
  }))
  const storageIssue = computed(() => [draftStorageIssue.value, sessionStorageIssue.value].filter(Boolean).join(' '))

  function stopTimer() {
    clearInterval(timer)
    timer = undefined
  }

  function replace(next: GroupSnapshot | null, persist = true) {
    snapshot.value = next
    if (next?.phase === 'RUNNING') timer ??= setInterval(updateClock, 40)
    else stopTimer()

    const username = account.value
    if (!persist || !username) return
    try {
      const key = SESSION_PREFIX + username
      if (next) {
        const { routes: _routes, ...record } = next
        sessionStorage.setItem(key, JSON.stringify(record))
      } else {
        sessionStorage.removeItem(key)
      }
      sessionStorageIssue.value = ''
    } catch {
      sessionStorageIssue.value = '多机演练进度未保存，刷新后可能无法恢复。'
    }
  }

  function updateClock() {
    const active = snapshot.value
    now.value = active?.phase === 'RUNNING' ? Math.max(now.value, Date.now()) : Date.now()
    if (active?.phase !== 'RUNNING' || !timelines.value) return
    const endedAt = active.startedAt + Math.max(timelines.value.one.durationMs, timelines.value.two.durationMs)
    if (now.value >= endedAt) replace({ ...active, phase: 'COMPLETED', endedAt })
  }

  watch(account, (username) => {
    recovering = true
    replace(null, false)
    now.value = Date.now()
    draftStorageIssue.value = ''
    sessionStorageIssue.value = ''
    drafts.value = perDevice(createGroundPlan)
    try {
      if (!username) return
      try {
        const stored = localStorage.getItem(DRAFT_PREFIX + username)
        if (stored) {
          const sources = readDrafts(readRecord(stored))
          drafts.value = perDevice(slot => parseGroundPlan(sources[slot]))
        }
      } catch {
        draftStorageIssue.value = '未能恢复多机任务草稿，可重新编辑。'
      }
      try {
        const stored = sessionStorage.getItem(SESSION_PREFIX + username)
        if (stored) replace(restoreGroup(stored), false)
      } catch {
        sessionStorageIssue.value = '未能恢复多机演练进度，可重新上传任务。'
      }
      updateClock()
    } finally {
      recovering = false
    }
  }, { immediate: true, flush: 'sync' })

  watch(drafts, (current) => {
    const username = account.value
    if (!username || recovering) return
    try {
      const sources = perDevice(slot => serializeGroundPlan(current[slot]))
      localStorage.setItem(DRAFT_PREFIX + username, JSON.stringify(sources))
      draftStorageIssue.value = ''
    } catch {
      draftStorageIssue.value = '多机任务草稿未保存，请检查草稿或浏览器存储。'
    }
  }, { deep: true, flush: 'sync' })
  onScopeDispose(stopTimer)

  function uploadGroup() {
    updateClock()
    if (!account.value) throw new Error('请登录后上传多机演练任务。')
    if (snapshot.value?.phase === 'RUNNING') throw new Error('请先完成或中止当前多机演练。')

    const ready = perDevice(slot => {
      const result = checks.value[slot]
      if ('error' in result) throw new Error(`${multiWaypointSlots[slot].label}，${result.error}`)
      return result
    })
    const savedDrafts = perDevice(slot => ready[slot].source)
    const pending = snapshot.value
    if (pending?.phase === 'UPLOADED'
      && multiSlots.every(slot => savedDrafts[slot] === pending.savedDrafts[slot])) return
    const id = globalThis.crypto?.randomUUID?.() ?? `multi-rehearsal-${now.value}-${++fallbackGroupId}`
    replace({
      id,
      phase: 'UPLOADED',
      uploadedAt: now.value,
      savedDrafts,
      routes: perDevice(slot => ready[slot].route),
    })
  }

  function startGroup() {
    updateClock()
    const saved = snapshot.value
    if (saved?.phase !== 'UPLOADED') throw new Error('请先上传两台模拟设备的任务。')
    if (draftOutdated.value) throw new Error('任务草稿已修改，请重新上传。')
    replace({ ...saved, phase: 'RUNNING', startedAt: Math.max(now.value, saved.uploadedAt) })
  }

  function abortGroup() {
    updateClock()
    const active = snapshot.value
    if (active?.phase === 'RUNNING') replace({
      ...active,
      phase: 'ABORTED',
      endedAt: Math.max(now.value, active.startedAt),
    })
  }

  function resetGroup() {
    updateClock()
    if (snapshot.value?.phase === 'RUNNING') throw new Error('请先结束当前多机演练。')
    replace(null)
  }

  return { drafts, session, progress, validationErrors, draftOutdated, storageIssue, uploadGroup, startGroup, abortGroup, resetGroup }
})
