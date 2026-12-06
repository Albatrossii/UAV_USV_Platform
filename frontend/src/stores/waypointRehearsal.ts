import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'

import { usePlatformWaypointStore } from '@/stores/platformWaypoint'
import { parseGroundPlan, serializeGroundPlan } from '@/utils/groundStationPlan'
import { prepareWaypointRehearsal, type WaypointRehearsalRoute } from '@/utils/waypointRehearsal'
import { buildWaypointTimeline, calculateWaypointProgress, selectedLegIndex } from '@/utils/waypointRehearsalTimeline'

export type { RehearsalProgress } from '@/utils/waypointRehearsalTimeline'

interface Uploaded {
  readonly phase: 'UPLOADED'
}

interface Started {
  readonly startedAt: number
  readonly targetWaypointId: string | null
}

type SessionStatus = Uploaded
  | (Started & { readonly phase: 'RUNNING' })
  | (Started & { readonly phase: 'COMPLETED' | 'ABORTED'; readonly endedAt: number })

type SessionDetails = {
  readonly id: string
  readonly uploadedAt: number
}

export type WaypointRehearsalSession = SessionDetails & SessionStatus & {
  readonly route: WaypointRehearsalRoute
}

type SessionSnapshot = WaypointRehearsalSession & { readonly draft: string }

const STORAGE_PREFIX = 'ground-station.rehearsal.v1:'
const MAX_STORAGE_LENGTH = 4 * 1024 * 1024
let fallbackId = 0

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function restoreSnapshot(raw: string): SessionSnapshot {
  if (raw.length > MAX_STORAGE_LENGTH) throw new Error('Invalid stored rehearsal size')
  const record = JSON.parse(raw) as Record<string, unknown> | null
  if (!record || typeof record.id !== 'string' || !/^[\w-]{1,96}$/.test(record.id)
    || !isTimestamp(record.uploadedAt) || typeof record.draft !== 'string') {
    throw new Error('Invalid stored rehearsal')
  }
  const route = prepareWaypointRehearsal(parseGroundPlan(record.draft))
  const snapshot = { id: record.id, uploadedAt: record.uploadedAt, draft: record.draft, route }
  if (record.phase === 'UPLOADED') return { ...snapshot, phase: 'UPLOADED' }
  if (!isTimestamp(record.startedAt) || record.startedAt < record.uploadedAt
    || !(record.targetWaypointId === null || (typeof record.targetWaypointId === 'string'
      && selectedLegIndex(route, record.targetWaypointId) !== -1))) {
    throw new Error('Invalid stored rehearsal timing or waypoint')
  }
  const run = { ...snapshot, startedAt: record.startedAt, targetWaypointId: record.targetWaypointId }
  if (record.phase === 'RUNNING') return { ...run, phase: 'RUNNING' }
  if ((record.phase === 'ABORTED' || record.phase === 'COMPLETED')
    && isTimestamp(record.endedAt) && record.endedAt >= run.startedAt) {
    return { ...run, phase: record.phase, endedAt: record.endedAt }
  }
  throw new Error('Invalid stored rehearsal outcome')
}

export const useWaypointRehearsalStore = defineStore('waypoint-rehearsal', () => {
  const waypoints = usePlatformWaypointStore()
  const storageKey = computed(() => waypoints.accountName ? STORAGE_PREFIX + waypoints.accountName : null)
  const snapshot = shallowRef<SessionSnapshot | null>(null)
  const now = ref(Date.now())
  const storageIssue = ref('')
  let timer: ReturnType<typeof setInterval> | undefined
  const session = computed<WaypointRehearsalSession | null>(() => snapshot.value)
  const timeline = computed(() => {
    const active = session.value
    if (!active) return null
    return buildWaypointTimeline(active.route, active.phase === 'UPLOADED' ? null : active.targetWaypointId)
  })
  const progress = computed(() => {
    const active = session.value
    const currentTimeline = timeline.value
    if (!active || !currentTimeline) return null
    const elapsed = active.phase === 'UPLOADED' ? null : active.phase === 'COMPLETED' ? currentTimeline.durationMs
      : (active.phase === 'ABORTED' ? active.endedAt : now.value) - active.startedAt
    return calculateWaypointProgress(currentTimeline, elapsed, active.phase === 'ABORTED')
  })
  const draftOutdated = computed(() => {
    if (!snapshot.value) return false
    try {
      return serializeGroundPlan(waypoints.draft) !== snapshot.value.draft
    } catch {
      return true
    }
  })

  function stopTimer() {
    clearInterval(timer)
    timer = undefined
  }

  function replace(next: SessionSnapshot | null, persist = true) {
    snapshot.value = next
    if (next?.phase === 'RUNNING') {
      timer ??= setInterval(updateClock, 40)
    } else {
      stopTimer()
    }
    const key = storageKey.value
    if (!persist || !key) return
    try {
      if (next) {
        const { route: _route, ...record } = next
        sessionStorage.setItem(key, JSON.stringify(record))
      } else {
        sessionStorage.removeItem(key)
      }
      storageIssue.value = ''
    } catch {
      storageIssue.value = '本标签页未能保存最新演练状态，刷新后可能无法恢复。'
    }
  }

  function updateClock() {
    now.value = Date.now()
    const active = snapshot.value
    if (active?.phase !== 'RUNNING' || !timeline.value) return
    const endedAt = active.startedAt + timeline.value.durationMs
    if (now.value >= endedAt) replace({ ...active, phase: 'COMPLETED', endedAt })
  }

  watch(storageKey, (key) => {
    replace(null, false)
    storageIssue.value = ''
    if (!key) return
    try {
      const saved = sessionStorage.getItem(key)
      if (saved) replace(restoreSnapshot(saved), false)
    } catch {
      storageIssue.value = '本标签页的演练状态无法恢复，可重新上传任务。'
    }
    updateClock()
  }, { immediate: true, flush: 'sync' })
  onScopeDispose(stopTimer)

  function upload() {
    updateClock()
    if (!storageKey.value) throw new Error('请登录后上传演练任务。')
    if (snapshot.value?.phase === 'RUNNING') throw new Error('请先结束当前演练。')

    const draft = serializeGroundPlan(waypoints.draft)
    if (snapshot.value?.phase === 'UPLOADED' && snapshot.value.draft === draft) return
    const route = prepareWaypointRehearsal(parseGroundPlan(draft))
    const id = globalThis.crypto?.randomUUID?.() ?? `rehearsal-${now.value}-${++fallbackId}`
    replace({ id, phase: 'UPLOADED', uploadedAt: now.value, draft, route })
  }

  function start(selectedId?: string) {
    updateClock()
    const active = snapshot.value
    if (active?.phase !== 'UPLOADED') throw new Error('请先上传本次演练任务。')
    if (draftOutdated.value) throw new Error('草稿已修改，请重新上传。')
    if (selectedId !== undefined && selectedLegIndex(active.route, selectedId) === -1) {
      throw new Error('所选点位不在已上传的航点列表中。')
    }
    replace({
      ...active,
      phase: 'RUNNING',
      targetWaypointId: selectedId ?? null,
      startedAt: Math.max(now.value, active.uploadedAt),
    })
  }

  function abort() {
    updateClock()
    const active = snapshot.value
    if (active?.phase !== 'RUNNING') return
    replace({ ...active, phase: 'ABORTED', endedAt: Math.max(now.value, active.startedAt) })
  }

  function clear() {
    updateClock()
    if (snapshot.value?.phase === 'RUNNING') throw new Error('请先中止或完成当前演练。')
    replace(null)
  }

  return { session, progress, draftOutdated, storageIssue, upload, start, abort, clear }
})
