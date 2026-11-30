import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useAuthStore } from '@/stores/auth'
import { usePlatformWaypointStore } from '@/stores/platformWaypoint'
import { useWaypointRehearsalStore } from '@/stores/waypointRehearsal'

const account = { username: 'waypoint-operator', role: 'ADMIN' } as const
const launch = { id: 'launch', kind: 'takeoff', lat: 31, lon: 121, altitudeM: 35 } as const
const first = { id: 'first', kind: 'waypoint', lat: 31.001, lon: 121, altitudeM: 55 } as const
const second = { id: 'second', kind: 'waypoint', lat: 31.002, lon: 121, altitudeM: 80 } as const
const storageKey = `ground-station.rehearsal.v1:${account.username}`
let pinia: Pinia

function openSession() {
  pinia = createPinia()
  setActivePinia(pinia)
  const auth = useAuthStore()
  auth.user = account
  return { auth, rehearsal: useWaypointRehearsalStore(), waypoints: usePlatformWaypointStore() }
}

function setRoute(waypoints: ReturnType<typeof usePlatformWaypointStore>) {
  waypoints.draft.items = [{ ...launch }, { ...first }, { ...second }]
  waypoints.draft.returnToLaunch = true
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-01T12:00:00Z'))
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  if (pinia) disposePinia(pinia)
  vi.useRealTimers()
})

describe('shared waypoint rehearsal', () => {
  it('validates an upload, deduplicates it, and requires the current draft before launch', () => {
    const { rehearsal, waypoints } = openSession()
    expect(() => rehearsal.start()).toThrow('请先上传')
    expect(() => rehearsal.upload()).toThrow('起飞点')
    expect(rehearsal.session).toBeNull()
    setRoute(waypoints)
    rehearsal.upload()
    const firstId = rehearsal.session!.id
    rehearsal.upload()
    expect(rehearsal.session).toMatchObject({ id: firstId, phase: 'UPLOADED' })
    expect(rehearsal.progress).toMatchObject({ phase: 'READY', reachedWaypoints: 0, totalWaypoints: 2 })
    expect(() => rehearsal.start('launch')).toThrow('不在已上传的航点列表中')
    waypoints.draft.items[1]!.altitudeM = 64
    expect(rehearsal.draftOutdated).toBe(true)
    expect(() => rehearsal.start()).toThrow('草稿已修改')
    expect(rehearsal.session?.route.legs[0]?.to.altitudeM).toBe(55)
    rehearsal.upload()
    expect(rehearsal.session?.id).not.toBe(firstId)
    expect(rehearsal.draftOutdated).toBe(false)
    expect(rehearsal.session?.route.legs[0]?.to.altitudeM).toBe(64)
  })

  it('finishes at the selected waypoint using the confirmed snapshot', () => {
    const { rehearsal, waypoints } = openSession()
    setRoute(waypoints)
    rehearsal.upload()
    rehearsal.start(first.id)
    expect(rehearsal.progress).toMatchObject({ phase: 'ASCENT', totalWaypoints: 1 })
    expect(() => rehearsal.upload()).toThrow('请先结束当前演练')
    expect(() => rehearsal.clear()).toThrow('请先中止或完成当前演练')
    waypoints.draft.items[1]!.altitudeM = 92
    vi.advanceTimersByTime(800)
    expect(rehearsal.progress).toMatchObject({ phase: 'WAYPOINT', activeWaypoint: 1, reachedWaypoints: 0 })
    vi.advanceTimersByTime(8_000)
    expect(rehearsal.session).toMatchObject({ phase: 'COMPLETED', targetWaypointId: first.id })
    expect(rehearsal.progress).toMatchObject({
      phase: 'FINISHED', point: { lat: first.lat, lon: first.lon }, heightM: 55, reachedWaypoints: 1,
    })
    expect(rehearsal.draftOutdated).toBe(true)
    expect(() => rehearsal.start()).toThrow('请先上传')
  })

  it('restores an in-progress execution and persists the eventual return result', () => {
    const { rehearsal, waypoints } = openSession()
    setRoute(waypoints)
    rehearsal.upload()
    rehearsal.start()
    const uploadedId = rehearsal.session!.id
    const startedAt = Date.now()
    disposePinia(pinia)
    vi.setSystemTime(startedAt + 1_000)

    const restored = openSession().rehearsal
    expect(restored.session).toMatchObject({ phase: 'RUNNING', id: uploadedId })
    expect(restored.progress).toMatchObject({ phase: 'WAYPOINT', activeWaypoint: 1, reachedWaypoints: 0 })
    vi.advanceTimersByTime(25_000)
    expect(restored.session?.phase).toBe('COMPLETED')
    expect(restored.progress).toMatchObject({
      phase: 'FINISHED', point: { lat: launch.lat, lon: launch.lon }, heightM: 35, reachedWaypoints: 2,
    })
    const endedAt = 'endedAt' in restored.session! ? restored.session.endedAt : undefined
    disposePinia(pinia)
    expect(openSession().rehearsal.session).toMatchObject({ phase: 'COMPLETED', endedAt, id: uploadedId })
  })

  it('freezes the abort position and isolates recovery between accounts', () => {
    const { rehearsal, waypoints, auth } = openSession()
    setRoute(waypoints)
    rehearsal.upload()
    rehearsal.start()
    vi.advanceTimersByTime(1_000)
    rehearsal.abort()
    const snapshot = rehearsal.session
    const stopped = rehearsal.progress
    expect(stopped).toMatchObject({ phase: 'ABORTED', activeWaypoint: null })
    expect(stopped!.distanceM).toBeGreaterThan(0)
    vi.advanceTimersByTime(25_000)
    expect(rehearsal.progress).toEqual(stopped)
    auth.user = { username: 'different-operator', role: 'ADMIN' }
    expect(rehearsal.session).toBeNull()
    auth.user = account
    expect(rehearsal.session).toEqual(snapshot)
    expect(rehearsal.progress).toEqual(stopped)
    rehearsal.clear()
    expect(sessionStorage.getItem(storageKey)).toBeNull()
  })

  it('reports unavailable recovery and allows replacing a malformed snapshot', () => {
    sessionStorage.setItem(storageKey, '{broken')
    const { rehearsal, waypoints } = openSession()
    expect(rehearsal.session).toBeNull()
    expect(rehearsal.storageIssue).toContain('无法恢复')
    setRoute(waypoints)
    rehearsal.upload()
    expect(rehearsal.session?.phase).toBe('UPLOADED')
    expect(rehearsal.storageIssue).toBe('')
  })
})
