import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAuthStore } from '@/stores/auth'
import { useMonitoringStore } from '@/stores/monitoring'
import { useMultiWaypointRehearsalStore } from '@/stores/multiWaypointRehearsal'
import { usePlatformWaypointStore } from '@/stores/platformWaypoint'
import { useRealtimeStore } from '@/stores/realtime'
import { groundPlanDistanceM } from '@/utils/groundStationPlan'
import GroundStationView from '@/views/GroundStationView.vue'

const draftKey = 'ground-station.plan.v1:planner-test'
const testPinia: Pinia[] = []

function createView(configure?: (store: ReturnType<typeof usePlatformWaypointStore>) => void) {
  const pinia = createPinia()
  testPinia.push(pinia)
  setActivePinia(pinia)
  useAuthStore().user = { username: 'planner-test', role: 'ADMIN' }
  vi.spyOn(useMonitoringStore(), 'refresh').mockResolvedValue(undefined)
  vi.spyOn(useMonitoringStore(), 'subscribeEvents').mockReturnValue(() => {})
  vi.spyOn(useRealtimeStore(), 'connect').mockImplementation(() => {})
  configure?.(usePlatformWaypointStore())

  return mount(GroundStationView, {
    global: {
      plugins: [pinia],
      stubs: {
        ConsoleLayout: { template: '<main><slot /></main>' },
        GroundStationFlight: { template: '<aside aria-label="测试飞行视图" />' },
        GroundStationMap: {
          name: 'GroundStationMap',
          props: ['features', 'tool'],
          template: '<button aria-label="测试地图选点" @click="$emit(\'place\', {lat: 31.25, lon: 121.4})" />',
        },
      },
    },
  })
}

beforeEach(() => {
  localStorage.removeItem(draftKey)
  sessionStorage.clear()
})

afterEach(() => {
  testPinia.splice(0).forEach(disposePinia)
})

describe('GroundStationView browser planning', () => {
  it('adds route and fence points to the corresponding layers and restores the local draft', async () => {
    const view = createView()
    await view.get('.station-tools button:nth-child(3)').trigger('click')
    await view.get('[aria-label="测试地图选点"]').trigger('click')
    expect(view.get('.point-list').text()).toContain('航点 1')
    expect(view.get('.profile-values').text()).toContain('50 m')

    await view.get('.station-tools button:nth-child(6)').trigger('click')
    await view.get('[aria-label="测试地图选点"]').trigger('click')
    expect(view.get('.point-list').text()).toContain('围栏顶点 1')
    expect(view.text()).toContain('围栏还需 2 个顶点')
    view.unmount()

    const restored = createView()
    expect(restored.get('.point-list').text()).toContain('航点 1')
    await restored.get('.inspector-tabs button:nth-child(2)').trigger('click')
    expect(restored.get('.point-list').text()).toContain('围栏顶点 1')
    restored.unmount()
  })

  it('leaves the current plan intact on a failed import and keeps it after switching to flight view', async () => {
    const view = createView()
    await view.get('.station-tools button:nth-child(3)').trigger('click')
    await view.get('[aria-label="测试地图选点"]').trigger('click')
    const file = view.get('input[type="file"]')
    Object.defineProperty(file.element, 'files', {
      value: [{ name: 'invalid.plan', size: 3, text: async () => '{x}' }],
    })
    await file.trigger('change')
    await flushPromises()
    expect(view.get('.plan-feedback').classes()).toContain('plan-error')
    expect(view.get('.point-list').text()).toContain('航点 1')

    await view.get('.mode-switch button:nth-child(2)').trigger('click')
    expect(view.find('[aria-label="测试飞行视图"]').exists()).toBe(true)
    expect(view.find('.station-tools').exists()).toBe(false)
    await view.get('.mode-switch button:first-child').trigger('click')
    expect(view.get('.point-list').text()).toContain('航点 1')
    view.unmount()
  })

  it('preserves the platform selection and shares editable waypoints within the current account', async () => {
    const view = createView(store => store.setSelectedDeviceCode('  UAV-02 '))
    const store = usePlatformWaypointStore()
    expect((view.get('[aria-label="航点规划当前设备"]').element as HTMLSelectElement).value).toBe('uav-02')
    await view.get('.station-tools button:nth-child(3)').trigger('click')
    await view.get('[aria-label="测试地图选点"]').trigger('click')
    expect(store.waypoints).toEqual([expect.objectContaining({ lat: 31.25, lon: 121.4, altitudeM: 50 })])

    useAuthStore().user = { username: 'another-planner', role: 'ADMIN' }
    await flushPromises()
    expect(store.selectedDeviceCode).toBe('')
    expect(store.waypoints).toEqual([])
    expect(view.find('.point-list').exists()).toBe(false)

    useAuthStore().user = { username: 'planner-test', role: 'ADMIN' }
    await flushPromises()
    expect(store.waypoints).toHaveLength(1)
    expect(view.get('.point-list').text()).toContain('航点 1')
    view.unmount()
  })

  it('edits takeoff height and horizontal leg distances while preserving order and other point data', async () => {
    const launch = { id: 'takeoff', kind: 'takeoff', lat: 0, lon: 0, altitudeM: 30 } as const
    const first = { id: 'first', kind: 'waypoint', lat: 0, lon: 0.01, altitudeM: 55 } as const
    const second = { id: 'second', kind: 'waypoint', lat: 0, lon: 0.02, altitudeM: 80 } as const
    const roi = { id: 'roi', kind: 'roi', lat: 0.05, lon: 0.05, altitudeM: 20 } as const
    const view = createView(store => { store.draft.items = [{ ...launch }, { ...roi }, { ...first }, { ...second }] })
    const draft = usePlatformWaypointStore().draft
    const editorInput = (label: string) =>
      view.get('.point-editor').findAll('label').find(field => field.text().includes(label))!.get('input')

    await view.get('.station-tools button:nth-child(2)').trigger('click')
    await editorInput('起飞高度').setValue(45)
    await editorInput('起飞首段距离').setValue(500)
    const firstResized = { ...draft.items[2]! }
    expect(draft.items[0]).toEqual({ ...launch, altitudeM: 45 })
    expect(draft.items[1]).toEqual(roi)
    expect(firstResized).toMatchObject({ id: 'first', kind: 'waypoint', altitudeM: 55 })
    expect(firstResized.lat).toBeCloseTo(0, 9)
    expect(firstResized.lon).toBeGreaterThan(0)
    expect(groundPlanDistanceM(launch, firstResized)).toBeCloseTo(500, 6)
    expect(draft.items[3]).toEqual(second)

    await view.get('.point-list li:nth-child(4) button').trigger('click')
    await editorInput('航段距离').setValue(250)
    expect(draft.items[2]).toEqual(firstResized)
    expect(groundPlanDistanceM(firstResized, draft.items[3]!)).toBeCloseTo(250, 6)
    expect(draft.items.map(item => item.id)).toEqual(['takeoff', 'roi', 'first', 'second'])

    await editorInput('航段距离').setValue(-1)
    expect(view.get('.plan-feedback').text()).toContain('请输入大于 0')
    expect((editorInput('航段距离').element as HTMLInputElement).value).toBe('250.00')
    view.unmount()
  })

  it('explains the missing or indeterminate direction for a selected waypoint', async () => {
    const view = createView()
    await view.get('.station-tools button:nth-child(3)').trigger('click')
    await view.get('[aria-label="测试地图选点"]').trigger('click')
    expect(view.get('.point-editor').text()).toContain('添加起飞点或前序航点')
    await view.get('[aria-label="测试地图选点"]').trigger('click')
    expect(view.get('.point-editor').text()).toContain('当前两点无法确定方位')
    view.unmount()
  })

  it('requires upload before rehearsal, reaches a selected waypoint, and invalidates edited drafts', async () => {
    vi.useFakeTimers()
    const launch = { id: 'takeoff', kind: 'takeoff', lat: 31, lon: 121, altitudeM: 30 } as const
    const first = { id: 'first', kind: 'waypoint', lat: 31.001, lon: 121, altitudeM: 55 } as const
    const second = { id: 'second', kind: 'waypoint', lat: 31.002, lon: 121, altitudeM: 80 } as const
    const view = createView(store => { store.draft.items = [{ ...launch }, { ...first }, { ...second }] })
    try {
      const actions = () => view.get('.rehearsal-actions').findAll('button')
      expect(actions()[1]!.attributes('disabled')).toBeDefined()
      await view.get('.point-list li:nth-child(2) button').trigger('click')
      await actions()[0]!.trigger('click')
      expect(view.get('.rehearsal-feedback').text()).toContain('已上传至本机演练')
      await actions()[2]!.trigger('click')
      expect(view.get('.rehearsal-feedback').text()).toBe('模拟起飞中')
      await vi.advanceTimersByTimeAsync(10_000)
      expect(view.get('.rehearsal-feedback').text()).toBe('演练完成')
      expect(view.get('.rehearsal-metrics').text()).toContain('55.0 m')
      expect(view.findComponent({ name: 'GroundStationMap' }).props('features')).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'rehearsal', coordinates: [expect.objectContaining({ lat: first.lat, lon: first.lon })] }),
      ]))

      const editAltitude = view.get('.point-editor').findAll('label').find(field => field.text().includes('航点高度'))!
      await editAltitude.get('input').setValue(60)
      expect(actions()[1]!.attributes('disabled')).toBeDefined()
      expect(view.get('.rehearsal [role="status"]').text()).toBe('演练完成')
      expect(view.get('.rehearsal').text()).toContain('草稿已修改，下次起飞前请重新上传。')
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it('keeps a running rehearsal across view switches and restores the aborted result after remounting', async () => {
    vi.useFakeTimers()
    let view = createView(store => {
      store.draft.items = [
        { id: 'takeoff', kind: 'takeoff', lat: 31, lon: 121, altitudeM: 30 },
        { id: 'first', kind: 'waypoint', lat: 31.001, lon: 121, altitudeM: 55 },
      ]
    })
    try {
      const button = (label: string) => view.get('.rehearsal-actions').findAll('button')
        .find(action => action.text() === label)!
      await button('上传到演练').trigger('click')
      const taskId = view.get('.rehearsal-task code').text()
      expect(button('上传到演练').attributes('disabled')).toBeDefined()
      await button('模拟起飞').trigger('click')

      await view.get('.mode-switch button:nth-child(2)').trigger('click')
      expect(view.find('.rehearsal').exists()).toBe(false)
      await vi.advanceTimersByTimeAsync(240)
      await view.get('.mode-switch button:first-child').trigger('click')
      expect(view.get('.rehearsal-task code').text()).toBe(taskId)
      expect(view.get('.rehearsal [role="status"]').text()).toBe('模拟起飞中')
      expect(button('模拟起飞').attributes('disabled')).toBeDefined()
      expect(button('清除演练')).toBeUndefined()
      await button('中止演练').trigger('click')

      view.unmount()
      testPinia.splice(0).forEach(disposePinia)
      view = createView()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(view.get('.rehearsal-task code').text()).toBe(taskId)
      expect(view.get('.rehearsal [role="status"]').text()).toBe('演练已中止')
      expect(button('模拟起飞').attributes('disabled')).toBeDefined()
      await button('清除演练').trigger('click')
      expect(view.find('.rehearsal-task').exists()).toBe(false)
      expect(view.get('.rehearsal [role="status"]').text()).toBe('等待上传演练任务')
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it('edits separate simulated device routes and starts both with independent progress', async () => {
    vi.useFakeTimers()
    const view = createView()
    try {
      const draft = usePlatformWaypointStore().draft
      const rehearsal = useMultiWaypointRehearsalStore()
      rehearsal.drafts.one.items = [{ id: 'start-one', kind: 'takeoff', lat: 31.24995, lon: 121.4, altitudeM: 15 }]
      rehearsal.drafts.two.items = [{ id: 'start-two', kind: 'takeoff', lat: 31.23, lon: 121.4, altitudeM: 25 }]
      await view.get('.mode-switch button:nth-child(3)').trigger('click')
      const actions = () => view.get('.multi-actions').findAll('button')
      const cards = () => view.findAll('.multi-device')

      await view.get('.station-tools button:nth-child(3)').trigger('click')
      await view.get('[aria-label="测试地图选点"]').trigger('click')
      expect(rehearsal.drafts.one.items).toHaveLength(2)
      expect(rehearsal.drafts.two.items).toHaveLength(1)
      expect(actions()[0]!.attributes('disabled')).toBeDefined()

      await cards()[1]!.trigger('click')
      await view.get('.station-tools button:nth-child(3)').trigger('click')
      await view.get('[aria-label="测试地图选点"]').trigger('click')
      expect(rehearsal.drafts.one.items).toHaveLength(2)
      expect(rehearsal.drafts.two.items).toHaveLength(2)
      expect(draft.items).toHaveLength(0)

      expect(actions()[1]!.attributes('disabled')).toBeDefined()
      await actions()[0]!.trigger('click')
      await actions()[1]!.trigger('click')
      expect(cards().every(card => card.text().includes('模拟起飞中'))).toBe(true)
      expect(view.findComponent({ name: 'GroundStationMap' }).props('features')).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'rehearsal', lane: 'one', label: '模拟设备 1' }),
        expect.objectContaining({ kind: 'rehearsal', lane: 'two', label: '模拟设备 2' }),
      ]))
      await vi.advanceTimersByTimeAsync(2_000)
      expect(cards()[0]!.text()).toContain('已完成')
      expect(cards()[1]!.text()).toContain('飞向航点 1')
      expect(view.get('.multi-status').text()).toBe('双机演练进行中')

      await vi.advanceTimersByTimeAsync(8_000)
      expect(view.get('.multi-status').text()).toBe('两台设备均已完成')
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })
})
