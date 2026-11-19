import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import GroundStationView from '@/views/GroundStationView.vue'
import { useAuthStore } from '@/stores/auth'
import { fetchGroundStation } from '@/api/groundStation'

vi.mock('@/api/groundStation', () => ({
  fetchGroundStation: vi.fn(),
  groundLease: vi.fn().mockResolvedValue({}),
  groundCommand: vi.fn(),
}))
const state = () => ({
  enabled: true,
  adapterOnline: true,
  controlEnabled: true,
  detail: 'test',
  gatewayUrl: 'http://127.0.0.1:18089',
  protocol: 'MAVLink',
  udpPort: 14555,
  devices: [
    {
      deviceCode: 'uav-01',
      type: 'UAV' as const,
      systemId: 1,
      componentId: 1,
      online: true,
      leaseOwned: true,
      positionValid: true,
      latitude: 22.8,
      longitude: 113.6,
      relativeAltitudeM: 20,
      speedMps: 3,
      batteryPercent: 75,
      supportedCommands: ['UAV_RETURN'],
      videoUrl: '',
      trajectory: [] as [number, number][],
    },
  ],
  commands: [],
})
function create() {
  const pinia = createPinia()
  setActivePinia(pinia)
  useAuthStore().user = { username: 'admin', role: 'ADMIN' } as NonNullable<
    ReturnType<typeof useAuthStore>['user']
  >
  return mount(GroundStationView, {
    global: {
      plugins: [pinia],
      stubs: {
        ConsoleLayout: { template: '<div><slot /></div>' },
        WorkspaceHeader: true,
      },
    },
  })
}
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-13T08:00:00Z'))
  vi.mocked(fetchGroundStation).mockReset()
})
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})
describe('GroundStationView device authority', () => {
  it('enables only configured commands and disables every control after refresh failure', async () => {
    vi.mocked(fetchGroundStation).mockResolvedValue(state())
    const wrapper = create()
    await flushPromises()
    expect(wrapper.findAll('.device')).toHaveLength(1)
    const buttons = wrapper.findAll('.control-grid button')
    expect(buttons[2]!.attributes()).not.toHaveProperty('disabled')
    expect(buttons[0]!.attributes()).toHaveProperty('disabled')
    vi.mocked(fetchGroundStation).mockRejectedValue(
      new Error('adapter unavailable'),
    )
    await vi.advanceTimersByTimeAsync(1100)
    await flushPromises()
    expect(wrapper.findAll('.control-grid button:disabled')).toHaveLength(4)
    expect(wrapper.get('[role="alert"]').text()).toContain(
      'adapter unavailable',
    )
  })
  it('shows an empty offline workspace without inventing vehicles or successful commands', async () => {
    vi.mocked(fetchGroundStation).mockResolvedValue({
      ...state(),
      adapterOnline: false,
      devices: [],
    })
    const wrapper = create()
    await flushPromises()
    expect(wrapper.findAll('.device')).toHaveLength(0)
    expect(wrapper.get('.empty').text()).toContain('等待设备接入')
    expect(wrapper.get('.log-area').text()).toContain('暂无指令记录')
    expect(wrapper.findAll('.control-grid button:disabled')).toHaveLength(4)
  })
})
