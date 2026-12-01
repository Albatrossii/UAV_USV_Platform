import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useAuthStore } from '@/stores/auth'
import { useMultiWaypointRehearsalStore } from '@/stores/multiWaypointRehearsal'
import { createGroundPlan, type GroundPlan } from '@/utils/groundStationPlan'

const operator = { username: 'multi-waypoint-operator', role: 'ADMIN' } as const
const epoch = Date.parse('2026-12-01T12:00:00Z')
let pinia: Pinia

function openSession() {
  pinia = createPinia()
  setActivePinia(pinia)
  const auth = useAuthStore()
  auth.user = operator
  return { auth, rehearsal: useMultiWaypointRehearsalStore() }
}

function plan(name: string, lat: number, legLatitude: number): GroundPlan {
  return {
    ...createGroundPlan(),
    name,
    items: [
      { id: 'takeoff', kind: 'takeoff', lat, lon: 0, altitudeM: 20 },
      { id: 'waypoint', kind: 'waypoint', lat: lat + legLatitude, lon: 0, altitudeM: 30 },
    ],
  }
}

function setDrafts(rehearsal: ReturnType<typeof useMultiWaypointRehearsalStore>) {
  rehearsal.drafts.one = plan('短程任务', 0, 0.0001)
  rehearsal.drafts.two = plan('长程任务', 0.1, 0.02)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(epoch)
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  if (pinia) disposePinia(pinia)
  vi.useRealTimers()
})

describe('local multi-device waypoint rehearsal', () => {
  it('validates both plans and requires a fresh upload after either draft changes', () => {
    const { rehearsal } = openSession()
    rehearsal.drafts.one = plan('第一台任务', 0, 0.0001)
    expect(rehearsal.validationErrors.one).toBe('')
    expect(rehearsal.validationErrors.two).toContain('起飞点')
    expect(() => rehearsal.uploadGroup()).toThrow('模拟设备 2')
    expect(rehearsal.session).toBeNull()
    expect(() => rehearsal.startGroup()).toThrow('请先上传')

    rehearsal.drafts.two = plan('第二台任务', 0.1, 0.02)
    rehearsal.uploadGroup()
    const id = rehearsal.session!.id
    rehearsal.uploadGroup()
    expect(rehearsal.session?.id).toBe(id)
    rehearsal.drafts.two.items[1]!.altitudeM = 42
    expect(rehearsal.draftOutdated).toBe(true)
    expect(() => rehearsal.startGroup()).toThrow('草稿已修改')
    expect(rehearsal.session?.routes.two.legs[0]?.to.altitudeM).toBe(30)
    rehearsal.uploadGroup()
    rehearsal.startGroup()
    expect(rehearsal.session).toMatchObject({ phase: 'RUNNING', startedAt: epoch })
    expect(rehearsal.progress.one?.phase).toBe('ASCENT')
    expect(rehearsal.progress.two?.phase).toBe('ASCENT')
    expect(rehearsal.session?.routes.two.legs[0]?.to.altitudeM).toBe(42)
  })

  it('runs from one local clock and completes when the last independent route finishes', () => {
    const { rehearsal } = openSession()
    setDrafts(rehearsal)
    rehearsal.uploadGroup()
    rehearsal.startGroup()
    vi.advanceTimersByTime(1_000)
    expect(rehearsal.progress.one).toMatchObject({ phase: 'WAYPOINT', activeWaypoint: 1 })
    expect(rehearsal.progress.two).toMatchObject({ phase: 'WAYPOINT', activeWaypoint: 1 })
    vi.advanceTimersByTime(1_000)
    expect(rehearsal.progress.one).toMatchObject({ phase: 'FINISHED', reachedWaypoints: 1 })
    expect(rehearsal.progress.two).toMatchObject({ phase: 'WAYPOINT', reachedWaypoints: 0 })
    expect(rehearsal.session?.phase).toBe('RUNNING')
    expect(() => rehearsal.resetGroup()).toThrow('请先结束')
    expect(() => rehearsal.uploadGroup()).toThrow('请先完成或中止')
    vi.advanceTimersByTime(10_000)
    expect(rehearsal.session).toMatchObject({ phase: 'COMPLETED', startedAt: epoch, endedAt: epoch + 6_750 })
    expect(rehearsal.progress.two).toMatchObject({ phase: 'FINISHED', reachedWaypoints: 1 })
  })

  it('restores independent drafts and a running group without resetting its start time', () => {
    const { rehearsal } = openSession()
    setDrafts(rehearsal)
    rehearsal.uploadGroup()
    rehearsal.startGroup()
    const id = rehearsal.session!.id
    disposePinia(pinia)
    vi.setSystemTime(epoch + 2_000)

    const restored = openSession().rehearsal
    expect(restored.session).toMatchObject({ id, phase: 'RUNNING', startedAt: epoch })
    expect(restored.progress.one?.phase).toBe('FINISHED')
    expect(restored.progress.two?.phase).toBe('WAYPOINT')
    expect(restored.drafts.one.name).toBe('短程任务')
    expect(restored.drafts.two.name).toBe('长程任务')

    restored.abortGroup()
    expect(restored.session).toMatchObject({ id, phase: 'ABORTED', endedAt: epoch + 2_000 })
    expect(restored.progress.one?.phase).toBe('FINISHED')
    expect(restored.progress.two?.phase).toBe('ABORTED')
    const stopped = restored.progress
    vi.advanceTimersByTime(30_000)
    expect(restored.progress).toEqual(stopped)
    restored.resetGroup()
    expect(restored.session).toBeNull()
    expect(restored.drafts.two.name).toBe('长程任务')
  })

  it('isolates both drafts and playback by the signed-in account', () => {
    const { auth, rehearsal } = openSession()
    setDrafts(rehearsal)
    rehearsal.uploadGroup()
    const id = rehearsal.session!.id
    auth.user = { ...operator, username: 'other-operator' }
    expect(rehearsal.session).toBeNull()
    expect(rehearsal.drafts.one.items).toEqual([])
    expect(rehearsal.drafts.two.items).toEqual([])
    auth.user = operator
    expect(rehearsal.session).toMatchObject({ id, phase: 'UPLOADED' })
    expect(rehearsal.drafts.one.name).toBe('短程任务')
    expect(rehearsal.drafts.two.name).toBe('长程任务')
  })
})
