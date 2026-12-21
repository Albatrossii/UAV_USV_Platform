// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, disposePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { reactive } from 'vue'
import { createGroundPlan, parseGroundPlan, serializeGroundPlan } from '@/utils/groundStationPlan'
import { usePlatformWaypointStore } from '../platformWaypoint'
import { useMultiDevicePlansStore } from '../multiDevicePlans'
import GroundStationMultiDevices from '@/components/groundstation/GroundStationMultiDevices.vue'

const auth = reactive({ user: { username: 'pilot' } })
vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth }))
const planKey = 'ground-station.plan.v1:pilot'
const fleetKey = 'ground-station.real-multi-plans.v1:pilot'
let first: ReturnType<typeof createPinia>, second: ReturnType<typeof createPinia>

function savedDevice(code: string, key = fleetKey) {
  return parseGroundPlan(JSON.parse(localStorage.getItem(key)!)[code])
}

beforeEach(() => {
  localStorage.clear()
  auth.user.username = 'pilot'
  first = createPinia()
  second = createPinia()
})
afterEach(() => {
  disposePinia(first)
  disposePinia(second)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('同一浏览器标签页间的草稿保护', () => {
  it('网页版的旧标签页不会覆盖新草稿，当前内容仍可导出，切换账号会重置冲突', () => {
    const old = usePlatformWaypointStore(first)
    const fresh = usePlatformWaypointStore(second)
    fresh.draft.altitudeM = 73
    old.draft.altitudeM = 62
    old.draft.name = '待备份'
    expect(old.draftConflict).toBe(true)
    expect(old.draftSaveFailed).toBe(true)
    expect(parseGroundPlan(serializeGroundPlan(old.draft))).toMatchObject({ altitudeM: 62, name: '待备份' })
    expect(parseGroundPlan(localStorage.getItem(planKey)!).altitudeM).toBe(73)
    auth.user.username = 'other'
    expect(old.draftConflict).toBe(false)
    old.draft.name = '另一个账号'
    expect(parseGroundPlan(localStorage.getItem('ground-station.plan.v1:other')!).name).toBe('另一个账号')
    auth.user.username = 'pilot'
    expect(old.draft.altitudeM).toBe(73)
    expect(old.draftSaveFailed).toBe(false)
  })

  it('同样的修改不触发误报，删除过的记录不会被旧页面重新创建', () => {
    const a = usePlatformWaypointStore(first)
    const b = usePlatformWaypointStore(second)
    a.draft.name = b.draft.name = '共同任务'
    expect(a.draftConflict).toBe(false)
    localStorage.removeItem(planKey)
    a.draft.speedMps = 10
    expect(a.draftConflict).toBe(true)
    expect(localStorage.getItem(planKey)).toBeNull()
  })

  it('恢复记录也受保护，原有损坏字节保持不变', () => {
    localStorage.setItem(planKey, 'invalid JSON')
    const a = usePlatformWaypointStore(first)
    const b = usePlatformWaypointStore(second)
    a.draft.name = '恢复后的任务'
    b.draft.name = '冲突'
    expect(b.draftConflict).toBe(true)
    expect(localStorage.getItem(planKey)).toBe('invalid JSON')
    expect(parseGroundPlan(localStorage.getItem('recovery:' + planKey)!).name).toBe('恢复后的任务')
  })

  it('多机分设备合并，冲突只阻止有冲突的航线保存', () => {
    const a = useMultiDevicePlansStore(first)
    a.ensureDevice('uav-01', 'UAV')
    a.ensureDevice('usv-01', 'USV')
    const b = useMultiDevicePlansStore(second)
    a.drafts['uav-01']!.altitudeM = 80
    b.drafts['usv-01']!.speedMps = 4
    expect(b.storageIssue).toBe('')
    expect(savedDevice('uav-01').altitudeM).toBe(80)
    expect(savedDevice('usv-01').speedMps).toBe(4)
    b.drafts['uav-01']!.altitudeM = 60
    expect(b.storageIssue).toContain('uav-01 草稿冲突')
    b.drafts['usv-01']!.speedMps = 3
    expect(b.storageIssue).toContain('导出')
    expect(savedDevice('usv-01').speedMps).toBe(3)
    expect(savedDevice('uav-01').altitudeM).toBe(80)
    expect(b.drafts['uav-01']!.altitudeM).toBe(60)
    auth.user.username = 'other'
    expect(b.storageIssue).toBe('')
    expect(b.drafts).toEqual({})
  })

  it('多机自动创建设备草稿不能覆盖另一标签已保存的设备航线', () => {
    const a = useMultiDevicePlansStore(first)
    const b = useMultiDevicePlansStore(second)
    a.ensureDevice('uav-01', 'UAV').name = '航线 A'
    b.ensureDevice('UAV-01', 'UAV')
    expect(b.storageIssue).toContain('草稿冲突')
    expect(savedDevice('uav-01').name).toBe('航线 A')
    localStorage.setItem(fleetKey, '{"uav-01":"bad"}')
    b.ensureDevice('usv-01', 'USV')
    expect(b.storageIssue).toContain('导出')
    expect(localStorage.getItem(fleetKey)).toBe('{"uav-01":"bad"}')
  })

  it('多机故障恢复键保留完好的设备和异地修改', () => {
    const original = JSON.stringify({ 'uav-01': serializeGroundPlan(createGroundPlan()), 'usv-01': 'bad' })
    localStorage.setItem(fleetKey, original)
    const a = useMultiDevicePlansStore(first)
    const b = useMultiDevicePlansStore(second)
    a.ensureDevice('usv-01', 'USV').name = '恢复 A'
    b.ensureDevice('usv-01', 'USV').name = '恢复 B'
    expect(b.storageIssue).toContain('冲突')
    expect(savedDevice('usv-01', 'recovery:' + fleetKey).name).toBe('恢复 A')
    expect(savedDevice('uav-01', 'recovery:' + fleetKey)).toEqual(createGroundPlan())
    expect(localStorage.getItem(fleetKey)).toBe(original)
  })

  it('冲突时可在设备离线状态下导出当前标签的任务文件', async () => {
    vi.useFakeTimers()
    const create = vi.fn(() => 'blob:mock')
    const revoke = vi.fn()
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = create
      static revokeObjectURL = revoke
    })
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const wrapper = mount(GroundStationMultiDevices, { props: {
      devices: [], selectedDeviceCode: '', sourceAvailable: false, storageIssue: '草稿冲突',
      drafts: { 'uav-01': createGroundPlan() },
    } })
    await wrapper.get('.draft-export button').trigger('click')
    expect(clicked).toHaveBeenCalledOnce()
    expect(clicked.mock.instances[0]).toMatchObject({ download: 'uav-01.ground-plan.json' })
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: 'application/json' }))
    vi.advanceTimersByTime(1000)
    expect(revoke).toHaveBeenCalledWith('blob:mock')
    wrapper.unmount()
  })
})
