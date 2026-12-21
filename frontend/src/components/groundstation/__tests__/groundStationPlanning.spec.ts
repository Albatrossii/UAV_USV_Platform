// @vitest-environment jsdom
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import GroundStationView from '@/views/GroundStationView.vue'
import { usePlatformWaypointStore } from '@/stores/platformWaypoint'
import { createPlanPoint, serializeGroundPlan } from '@/utils/groundStationPlan'

vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ user: null }) }))
vi.mock('@/composables/useGroundStationVehicle', async () => {
  const { ref } = await import('vue')
  return {
    groundStationVehicleKey: Symbol('vehicle'),
    useGroundStationVehicle: () => ({
      devices: ref([]), selectedDeviceCode: ref(''), position: ref(null),
      adapterDevice: ref(), adapterOnline: ref(false),
    }),
  }
})

function planner() {
  const store = usePlatformWaypointStore()
  const kinds = ['takeoff', 'waypoint', 'roi', 'waypoint', 'waypoint'] as const
  store.draft.items = kinds.map((kind, i) => ({
    ...createPlanPoint({ lat: 32.08, lon: 118.91 + (i - 2) * 0.00033 }, 50), kind, id: 'point' + i,
  }))
  const view = mount(GroundStationView, {
    global: { stubs: {
      ConsoleLayout: { template: '<div><slot /></div>' },
      GroundStationFlight: true, GroundStationUsvMission: true, GroundStationMissionTransfer: true,
      GroundStationWaypointRehearsal: true,
    } },
  })
  return { store, view }
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(700)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(400)
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: url.includes('gaode-local/manifest.json'),
    json: async () => ({ version: 1, center: { lat: 32.08, lon: 118.91 }, tiles: ['16/54414/26596'] }),
  })))
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('地面站规划页', () => {
  it('列表选中、定位和地图反选保持 50 m，起飞点和兴趣点独立计数', async () => {
    const { view, store } = planner()
    try {
      await flushPromises()
      const before = serializeGroundPlan(store.draft)
      const zoom = view.get('[aria-label="放大"]')
      await zoom.trigger('click')
      await zoom.trigger('click')
      expect(view.get('.map-scale').text()).toBe('50 m')
      expect(view.get('.inspector-tabs button span').text()).toBe('3')
      const rows = view.findAll('.point-list button')
      expect(rows.map(row => row.get('span').text())).toEqual(['起飞点', '航点 1', '兴趣点 1', '航点 2', '航点 3'])
      const check = (n: number) => {
        expect(view.get('.map-scale').text()).toBe('50 m')
        expect(view.get('.map-marker.is-selected').text()).toBe(String(n))
        expect(view.get('.point-list [aria-pressed=true] span').text()).toBe('航点 ' + n)
        expect(view.get('.point-editor h2').text()).toBe('航点 ' + n)
        expect(view.get('.profile-value.current').attributes('title')).toContain('航点 ' + n)
      }
      await view.get('.station-tools [aria-label="航点"]').trigger('click')
      await rows[3]!.trigger('click')
      check(2)
      expect(view.get('.station-tools [aria-pressed=true]').attributes('aria-label')).toBe('浏览')
      await view.get('.locate-point').trigger('click')
      check(2)
      await view.get('.map-marker[aria-label="1"]').trigger('click')
      check(1)
      expect(serializeGroundPlan(store.draft)).toBe(before)
    } finally { view.unmount() }
  })

  it('经纬度、高度和速度越界或留空时回滚，未选多机目标时禁止编辑', async () => {
    const { view, store } = planner()
    try {
      const before = serializeGroundPlan(store.draft)
      await view.findAll('.point-list button')[3]!.trigger('click')
      await view.get('[aria-controls="ground-task-settings"]').trigger('click')
      const inputs = view.findAll<HTMLInputElement>('.point-editor input[type=number]')
      const settings = view.findAll<HTMLInputElement>('#ground-task-settings input[type=number]')
      for (const [field, invalid] of [[inputs[0], '86'], [inputs[1], '-181'], [inputs[1], ''],
        [inputs[2], '30001'], [settings[0], '-1'], [settings[1], '0'], [settings[1], '151']] as const) {
        const old = field!.element.value
        await field!.setValue(invalid)
        await nextTick()
        expect(field!.element.value).toBe(old)
        expect(view.get('.input-issue').text()).toContain('恢复原值')
        expect(serializeGroundPlan(store.draft)).toBe(before)
      }
      await view.get('.mode-switch button[data-mode="devices"]').trigger('click')
      expect(view.get('.multi-plan-heading button').attributes('disabled')).toBeDefined()
      expect(view.get('.task-buttons button').attributes('disabled')).toBeDefined()
      expect(view.get('.station-tools [aria-label="航点"]').attributes('disabled')).toBeDefined()
    } finally { view.unmount() }
  })
})
