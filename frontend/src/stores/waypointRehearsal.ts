import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'

import { usePlatformWaypointStore } from '@/stores/platformWaypoint'
import type { MapCoordinate } from '@/types/groundStationMap'
import { parseGroundPlan, serializeGroundPlan } from '@/utils/groundStationPlan'
import { interpolateRehearsalLeg, prepareWaypointRehearsal, type WaypointRehearsalRoute } from '@/utils/waypointRehearsal'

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

export interface RehearsalProgress {
  phase: 'READY' | 'ASCENT' | 'WAYPOINT' | 'RETURN' | 'FINISHED' | 'ABORTED'
  reachedWaypoints: number
  totalWaypoints: number
  activeWaypoint: number | null
  heightM: number
  distanceM: number
  point: MapCoordinate
}

const STORAGE_PREFIX = 'ground-station.rehearsal.v1:'
const MAX_STORAGE_LENGTH = 4 * 1024 * 1024
let fallbackId = 0

function selectedLegIndex(route: WaypointRehearsalRoute, id: string) {
  return route.legs.findIndex(leg => !leg.returning && leg.to.id === id)
}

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

function buildTimeline(session: WaypointRehearsalSession) {
  const { route } = session
  const target = session.phase === 'UPLOADED' ? null : session.targetWaypointId
  const legs = target === null ? route.legs : route.legs.slice(0, selectedLegIndex(route, target) + 1)
  // Compress long distances for map review while keeping a visible ascent and each leg.
  const ascentMs = Math.max(750, Math.min(2_500, route.takeoff.altitudeM * 22))
  const legDurations = legs.map(leg => Math.min(6_000, Math.max(700, 100 * leg.distanceM / route.speedMps)))
  return {
    legs,
    ascentMs,
    legDurations,
    durationMs: Math.ceil(ascentMs + legDurations.reduce((total, duration) => total + duration, 0)),
    totalWaypoints: legs.filter(leg => !leg.returning).length,
  }
}

function calculateProgress(
  session: WaypointRehearsalSession, timeline: ReturnType<typeof buildTimeline>, now: number,
): RehearsalProgress {
  const takeoff = session.route.takeoff
  const baseline: RehearsalProgress = {
    phase: 'READY',
    reachedWaypoints: 0,
    totalWaypoints: timeline.totalWaypoints,
    activeWaypoint: null,
    heightM: 0,
    distanceM: 0,
    point: { lat: takeoff.lat, lon: takeoff.lon },
  }
  if (session.phase === 'UPLOADED') return baseline

  const elapsedMs = session.phase === 'COMPLETED' ? timeline.durationMs
    : Math.max(0, (session.phase === 'ABORTED' ? session.endedAt : now) - session.startedAt)
  const aborted = session.phase === 'ABORTED'
  if (elapsedMs < timeline.ascentMs) {
    return {
      ...baseline,
      phase: aborted ? 'ABORTED' : 'ASCENT',
      heightM: takeoff.altitudeM * elapsedMs / timeline.ascentMs,
    }
  }

  let timeAfterAscent = elapsedMs - timeline.ascentMs
  let distanceM = 0
  let reachedWaypoints = 0
  let destination = takeoff
  for (const [index, leg] of timeline.legs.entries()) {
    const duration = timeline.legDurations[index]!
    if (timeAfterAscent < duration) {
      const fraction = timeAfterAscent / duration
      const point = interpolateRehearsalLeg(leg.from, leg.to, fraction)
      return {
        ...baseline,
        phase: aborted ? 'ABORTED' : leg.returning ? 'RETURN' : 'WAYPOINT',
        reachedWaypoints,
        activeWaypoint: aborted || leg.returning ? null : reachedWaypoints + 1,
        heightM: point.altitudeM,
        distanceM: distanceM + leg.distanceM * fraction,
        point: { lat: point.lat, lon: point.lon },
      }
    }
    timeAfterAscent -= duration
    distanceM += leg.distanceM
    if (!leg.returning) reachedWaypoints += 1
    destination = leg.to
  }
  return {
    ...baseline,
    phase: aborted ? 'ABORTED' : 'FINISHED',
    reachedWaypoints,
    heightM: destination.altitudeM,
    distanceM,
    point: { lat: destination.lat, lon: destination.lon },
  }
}

export const useWaypointRehearsalStore = defineStore('waypoint-rehearsal', () => {
  const waypoints = usePlatformWaypointStore()
  const storageKey = computed(() => waypoints.accountName ? STORAGE_PREFIX + waypoints.accountName : null)
  const snapshot = shallowRef<SessionSnapshot | null>(null)
  const now = ref(Date.now())
  const storageIssue = ref('')
  let timer: ReturnType<typeof setInterval> | undefined
  const session = computed<WaypointRehearsalSession | null>(() => snapshot.value)
  const timeline = computed(() => session.value ? buildTimeline(session.value) : null)
  const progress = computed(() => session.value && timeline.value
    ? calculateProgress(session.value, timeline.value, now.value)
    : null)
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
