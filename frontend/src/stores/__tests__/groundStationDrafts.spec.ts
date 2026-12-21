// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'
import { mount } from '@vue/test-utils'
import { createGroundPlan, parseGroundPlan, serializeGroundPlan, type GroundPlan } from '@/utils/groundStationPlan'
import { usePlatformWaypointStore } from '../platformWaypoint'
import { useMultiDevicePlansStore } from '../multiDevicePlans'
import { useWaypointRehearsalStore } from '../waypointRehearsal'
import GroundStationWaypointRehearsal from '@/components/groundstation/GroundStationWaypointRehearsal.vue'

const auth = reactive({ user: { username: 'pilot' } })
vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth }))
const singleKey = 'ground-station.plan.v1:pilot'
const multiKey = 'ground-station.real-multi-plans.v1:pilot'
let pinia: ReturnType<typeof createPinia>

function draft(): GroundPlan {
  return { ...createGroundPlan(), items: [
    { kind: 'takeoff', lat: 32, lon: 118, altitudeM: 15, id: 'a' },
    { kind: 'waypoint', lat: 32.001, lon: 118, altitudeM: 20, id: 'b' },
  ] }
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  auth.user.username = 'pilot'
  pinia = createPinia()
  setActivePinia(pinia)
})
afterEach(() => {
  disposePinia(pinia)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('draft recovery', () => {
  it('retains malformed data and retrieves later changes from a separate account-scoped draft', () => {
    localStorage.setItem(singleKey, 'bad record')
    const store = usePlatformWaypointStore()
    expect(store.draftReadFailed).toBe(true)
    store.draft = draft()
    expect(localStorage.getItem(singleKey)).toBe('bad record')
    auth.user.username = 'other'
    expect(store.draft.items).toHaveLength(0)
    auth.user.username = 'pilot'
    expect(store.draft).toEqual(draft())
    expect(store.draftSaveFailed).toBe(false)
  })

  it('isolates a bad device entry through auto-selection, edits and reload', () => {
    const raw = JSON.stringify({ 'uav-01': serializeGroundPlan(draft()), 'uav-02': 'bad' })
    localStorage.setItem(multiKey, raw)
    const multi = useMultiDevicePlansStore()
    expect(multi.ensureDevice('UAV-01', 'UAV')).toEqual(draft())
    multi.ensureDevice('uav-02', 'UAV').name = 'recovered'
    expect(multi.storageIssue).toContain('保留')
    expect(localStorage.getItem(multiKey)).toBe(raw)
    auth.user.username = 'other'
    expect(multi.drafts).toEqual({})
    auth.user.username = 'pilot'
    expect(multi.drafts['uav-01']).toEqual(draft())
    expect(multi.drafts['uav-02']!.name).toBe('recovered')
  })

  it('retains the most recent valid file if a write fails', () => {
    const store = usePlatformWaypointStore()
    store.draft = draft()
    const before = localStorage.getItem(singleKey)!
    expect(parseGroundPlan(before)).toEqual(draft())
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    store.draft.name = 'unsaved'
    expect(store.draftSaveFailed).toBe(true)
    expect(localStorage.getItem(singleKey)).toBe(before)
  })

  it('does not write after a blocked initial read', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    const write = vi.spyOn(Storage.prototype, 'setItem')
    const store = usePlatformWaypointStore()
    store.draft = draft()
    useMultiDevicePlansStore().ensureDevice('uav-01', 'UAV')
    expect(store.draftSaveFailed).toBe(true)
    expect(write).not.toHaveBeenCalled()
  })

  it('preserves both copies if a recovery record is also damaged', () => {
    localStorage.setItem(singleKey, 'bad original')
    localStorage.setItem('recovery:' + singleKey, 'bad recovery')
    const store = usePlatformWaypointStore()
    store.draft = draft()
    expect(store.draftSaveFailed).toBe(true)
    expect(localStorage.getItem(singleKey)).toBe('bad original')
    expect(localStorage.getItem('recovery:' + singleKey)).toBe('bad recovery')
  })
})

describe('local rehearsal', () => {
  it('permits both local start paths for a valid route with rally points without any network call', async () => {
    vi.useFakeTimers()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'))
    const store = usePlatformWaypointStore()
    store.draft = { ...draft(), rally: [{ id: 'r', lat: 32, lon: 118, altitudeM: 15 }] }
    const rehearsal = useWaypointRehearsalStore()
    const wrapper = mount(GroundStationWaypointRehearsal, { props: { plan: store.draft, selectedId: 'b' } })
    expect(wrapper.text()).toContain('仅演练航线')
    await wrapper.get('.auto-test button').trigger('click')
    expect(rehearsal.session?.phase).toBe('RUNNING')
    await wrapper.get('.stop-rehearsal').trigger('click')
    expect(rehearsal.session?.phase).toBe('ABORTED')
    await wrapper.get('.step-button').trigger('click')
    expect(rehearsal.session?.phase).toBe('UPLOADED')
    expect(wrapper.text()).not.toContain('尚未启动')
    await wrapper.findAll('.step-button').find(button => button.text().includes('演练至所选航点'))!.trigger('click')
    expect(rehearsal.session?.phase).toBe('RUNNING')
    vi.advanceTimersByTime(12000)
    expect(rehearsal.session?.phase).toBe('COMPLETED')
    expect(rehearsal.progress?.reachedWaypoints).toBe(1)
    expect(fetchSpy).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
