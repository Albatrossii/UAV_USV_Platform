import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'

import DashboardView from '@/views/DashboardView.vue'
import { useAuthStore } from '@/stores/auth'
import { useMonitoringStore } from '@/stores/monitoring'
import { usePlatformWaypointStore } from '@/stores/platformWaypoint'
import { useRealtimeStore } from '@/stores/realtime'
import { useUnityViewportStore } from '@/stores/unityViewport'
import { useWaypointRehearsalStore } from '@/stores/waypointRehearsal'

vi.mock('@/api/algorithm', () => ({
  fetchAlgorithms: vi.fn(async () => []),
  prepareAlgorithmRun: vi.fn(),
  controlAlgorithmRun: vi.fn(),
}))
vi.mock('@/api/mission', () => ({
  fetchMissions: vi.fn(async () => ({ records: [] })),
  fetchMission: vi.fn(),
  executeMissionAction: vi.fn(),
}))

afterEach(() => {
  document.body.replaceChildren()
  localStorage.removeItem('ground-station.plan.v1:overview-test')
  sessionStorage.removeItem('ground-station.rehearsal.v1:overview-test')
})

describe('DashboardView Unity overlay', () => {
  it.each([false, true])('preserves overview content and overlay lifecycle (embedded=%s)', async (embedded) => {
    const pinia = createPinia()
    setActivePinia(pinia)
    useAuthStore().user = { username: 'overview-test', role: 'ADMIN' }
    const waypointStore = usePlatformWaypointStore()
    waypointStore.setSelectedDeviceCode(' UAV-07 ')
    waypointStore.draft.items.push({ id: 'preview-waypoint', kind: 'waypoint', lat: 31.25, lon: 121.4, altitudeM: 50 })
    vi.spyOn(useMonitoringStore(), 'refresh').mockResolvedValue(undefined)
    vi.spyOn(useMonitoringStore(), 'subscribeEvents').mockReturnValue(() => {})
    vi.spyOn(useRealtimeStore(), 'connect').mockImplementation(() => {})
    vi.spyOn(useUnityViewportStore(), 'show').mockImplementation(() => {})

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'dashboard', component: { template: '<div />' } },
        { path: '/ground-station', name: 'ground-station', component: { template: '<div />' } },
      ],
    })
    await router.push('/?workspace=simulation')
    await router.isReady()
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const host = document.createElement('div')
    document.body.append(host)

    const wrapper = mount(DashboardView, {
      props: { embedded },
      attachTo: host,
      global: {
        plugins: [pinia, router],
        stubs: {
          ConsoleLayout: { template: '<div><slot /></div>' },
          PointCloudOverviewPanel: true,
          VehicleGlyph: true,
          VoiceP0ControlPanel: { template: '<div data-test="overview-voice-control">真实任务语音控制</div>' },
        },
      },
    })
    await flushPromises()
    expect(wrapper.find('.overview-hf-statusbar').exists()).toBe(!embedded)
    expect(wrapper.find('.overview-taskbar').exists()).toBe(true)
    expect(wrapper.find('.overview-device-deck').exists()).toBe(true)
    expect(wrapper.get('.overview-waypoint-summary').text()).toContain('1 个草稿航点')
    expect(wrapper.get('.overview-waypoint-summary a').attributes('href')).toBe('/ground-station')
    expect(wrapper.find('[data-unity-runtime-viewport="dashboard"]').exists()).toBe(true)
    expect(wrapper.find('.overview-mission-console').exists()).toBe(false)
    expect(wrapper.get('[aria-label="任务控制台"]').text()).toContain('真实任务语音控制')
    expect(wrapper.get('.overview-voice-control > summary .task-console-section-title').text()).toBe('语音控制')
    expect(wrapper.get('.overview-voice-control > summary .task-console-section-meta').text()).toBe('语音 / 文本')
    expect(wrapper.find('.overview-voice-control > summary .task-console-section-arrow').exists()).toBe(true)
    expect(wrapper.findAll('[data-test="overview-voice-control"]')).toHaveLength(1)
    expect(wrapper.get('[data-test="node-communication-panel"]')).toBeTruthy()
    expect((wrapper.get('[data-test="nodes-panel"]').element as HTMLDetailsElement).open).toBe(false)
    expect(wrapper.emitted('workspace-status')?.slice(-1)[0]?.[0]).toMatchObject({
      deviceCode: 'UAV-07',
      deviceContext: '全局态势',
      statuses: expect.arrayContaining([expect.objectContaining({ label: 'ROS 离线' })]),
    })
    expect(warnings.mock.calls.flat().join(' ')).not.toContain('Failed to locate Teleport target')
    expect(host.querySelector('.overview-camera-tools')).toBeNull()

    const overlay = document.createElement('div')
    overlay.id = 'unity-runtime-overlay-system-overview-overview-unity-01'
    document.body.append(overlay)
    await router.push('/')
    await nextTick()
    expect(overlay.querySelector('.overview-camera-tools')).not.toBeNull()

    const rehearsal = useWaypointRehearsalStore()
    waypointStore.draft.items.unshift({ id: 'preview-takeoff', kind: 'takeoff', lat: 31.24, lon: 121.39, altitudeM: 20 })
    rehearsal.upload()
    await nextTick()
    const rehearsalStatus = () => wrapper.get('.overview-rehearsal-status')
    expect(rehearsalStatus().attributes('role')).toBe('status')
    expect(rehearsalStatus().text()).toBe('航点演练（仿真） · 已上传待起飞 · 已到达 0/1')
    expect(wrapper.get('.overview-rehearsal-id').attributes('title')).toBe('演练编号 ' + rehearsal.session!.id)
    expect(wrapper.get('.overview-waypoint-summary a').text()).toBe('查看演练')

    rehearsal.start()
    try {
      await nextTick()
      expect(rehearsalStatus().text()).toContain('模拟起飞中')
    } finally {
      rehearsal.abort()
    }
    waypointStore.draft.items[0]!.altitudeM = 30
    await nextTick()
    expect(rehearsalStatus().text()).toBe('航点演练（仿真） · 演练已中止 · 已到达 0/1 · 草稿已修改')

    await router.push('/?workspace=simulation')
    await nextTick()
    expect(overlay.querySelector('.overview-camera-tools')).toBeNull()
    wrapper.unmount()
    warnings.mockRestore()
  })
})
