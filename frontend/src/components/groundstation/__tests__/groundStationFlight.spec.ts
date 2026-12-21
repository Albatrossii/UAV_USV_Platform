// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, provide, reactive } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { groundStationVehicleKey, useGroundStationVehicle } from '@/composables/useGroundStationVehicle'
import GroundStationFlight from '../GroundStationFlight.vue'
import GroundStationMissionReadback from '../GroundStationMissionReadback.vue'

const api = vi.hoisted(() => ({
  station: vi.fn(), fcu: vi.fn(), readMission: vi.fn(), send: vi.fn(),
}))
const edition = vi.hoisted(() => ({ localEdition: false, offlineMessage: '本地版未连接平台' }))
vi.mock('@/portable/edition', () => edition)
vi.mock('@/api/groundStation', () => ({ fetchGroundStation: api.station, readGroundMission: api.readMission }))
vi.mock('@/api/flightController', () => ({
  fetchFcu: api.fcu, readFcu: api.send, fetchFcuOperation: vi.fn(), sendFcuFlightAction: api.send,
}))
vi.mock('@/api/runtimeControl', () => ({ fetchRuntimeCommandLogs: async () => [] }))
vi.mock('@/stores/platformWaypoint', () => ({
  normalizePlatformDeviceCode: (code: string) => code.trim().toLowerCase(),
  usePlatformWaypointStore: () => waypoint,
}))
vi.mock('@/stores/monitoring', () => ({ useMonitoringStore: () => monitoring }))
vi.mock('@/stores/realtime', () => ({ useRealtimeStore: () => realtime }))
vi.mock('@/stores/realMissionRuntime', () => ({ useRealMissionRuntimeStore: () => ({}) }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth }))
vi.mock('../GroundStationCamera.vue', () => ({ default: { render: () => null } }))
vi.mock('../GroundStationUsvPilot.vue', () => ({ default: { render: () => null } }))

const now = Date.parse('2026-01-01T08:00:00Z')
const iso = (offset = 0) => new Date(now + offset).toISOString()
const node = {
  code: 'uav-01', name: '测试机', type: 'UAV', id: 1, status: 'ONLINE', telemetryStale: false,
  latitude: 32.1, longitude: 118.2, telemetryAt: iso(), telemetrySource: 'ROS_WEBSOCKET',
  batteryLevel: 78, linkQualityPercent: 96,
}
const raw = {
  deviceCode: 'uav-01', type: 'UAV', online: true, heartbeatAgeMs: 0, positionAgeMs: 0,
  positionValid: true, latitude: 30, longitude: 110, armed: true, relativeAltitudeM: 50, speedMps: 9,
  batteryPercent: 42, missionReadEnabled: true, customMode: 3,
}
function snapshot(deviceCode = raw.deviceCode) {
  return {
    deviceCode, parameters: [], parameterCount: null, messages: [], system: {}, missionExecutionEnabled: true,
    missionProgress: { receivedAtMs: now, currentSeq: 3, total: 6, missionState: 3, lastReachedSeq: 2 },
    landedState: 2,
  }
}
function poseBatch() {
  return {
    timestamp: iso(), source: 'Gazebo', payload: { staleDeviceCodes: [] as string[], vehicles: [
      { deviceCode: 'UAV-01', headingDeg: 181, ageMs: 0, sourceTimestamp: iso(), fresh: true,
        globalPosition: {latitudeDeg: 32.2, longitudeDeg: 118.3, altitudeMslM: 68} },
    ] },
  }
}
const auth = reactive({ user: { role: 'ADMIN' } })
const monitoring = reactive({ nodes: [node], refresh: vi.fn(), subscribeEvents: vi.fn(() => vi.fn()) })
const realtime = reactive({ connected: true, poseBatch: poseBatch(), connect: vi.fn(), controlEvents: [] })
const waypoint = reactive({ selectedDeviceCode: '', setSelectedDeviceCode: vi.fn() })
let vehicle: ReturnType<typeof useGroundStationVehicle>
let host: ReturnType<typeof mount>
async function boot(code = node.code) {
  waypoint.selectedDeviceCode = code
  host = mount(defineComponent({
    setup() {
      vehicle = useGroundStationVehicle()
      provide(groundStationVehicleKey, vehicle)
      return () => h(GroundStationFlight)
    },
  }), { global: { stubs: { RouterLink: true } } })
  await flushPromises()
}
beforeEach(() => {
  edition.localEdition = false
  vi.useFakeTimers({toFake: ['Date', 'setInterval', 'clearInterval']})
  vi.setSystemTime(now)
  vi.resetAllMocks()
  monitoring.nodes = [{ ...node }]
  auth.user.role = 'ADMIN'
  realtime.connected = true
  realtime.poseBatch = poseBatch()
  api.station.mockResolvedValue({enabled:true, adapterOnline:true, devices:[{...raw}]})
  api.fcu.mockImplementation(async code => snapshot(code))
})
afterEach(() => {
  host?.unmount()
  vi.useRealTimers()
  expect(api.send).not.toHaveBeenCalled()
})

describe('飞行监控数据来源与时效', () => {
  it('本地版不发起遥测轮询、不显示自动重连，不启动云台或飞控读取', async () => {
    edition.localEdition = true
    await boot()
    await vehicle.refresh()
    await vi.advanceTimersByTimeAsync(6000)
    expect(vehicle.connected.value).toBe(false)
    expect(host.get('.link-status').text()).toBe('本地版未连接平台')
    expect(host.text()).toContain('连接平台，登录后查看遥测')
    expect(host.text()).not.toMatch(/正在重试|等待遥测连接|刷新设备状态/)
    expect(host.find('[aria-label="刷新设备状态"]').exists()).toBe(false)
    expect(host.find('.video-source-picker').exists()).toBe(false)
    expect(host.get('.readback button').attributes('disabled')).toBeDefined()
    expect(host.get('.fcu-read header button').attributes('disabled')).toBeDefined()
    expect(api.station).not.toHaveBeenCalled()
    expect(monitoring.refresh).not.toHaveBeenCalled()
    expect(monitoring.subscribeEvents).not.toHaveBeenCalled()
    expect(realtime.connect).not.toHaveBeenCalled()
    expect(api.fcu).not.toHaveBeenCalled()
    expect(api.readMission).not.toHaveBeenCalled()
  })
  it('全局开关、设备开关、身份和心跳共同决定两个读取入口及提示', async () => {
    await boot()
    const state = vehicle.adapterSnapshot.value!
    const device = state.devices[0]!
    async function check(reason = '') {
      await nextTick()
      for (const selector of ['.fcu-read header button', '.readback button', '.readback select']) {
        const element = host.get(selector)
        expect(element.attributes('disabled') !== undefined).toBe(!!reason)
        if (reason) expect(element.attributes('title')).toContain(reason)
      }
      if (reason) expect(host.get('.readback .hint').text()).toContain(reason)
      else expect(host.find('.readback .hint').exists()).toBe(false)
    }
    await check() // Earlier adapters can omit the global switch.
    state.missionReadEnabled = false
    await check('回读未启用')
    state.missionReadEnabled = true
    device.missionReadEnabled = false
    await check('设备未开放')
    device.missionReadEnabled = true
    state.enabled = false
    await check('适配器未启用')
    state.enabled = true
    state.adapterOnline = false
    await check('适配器未连接')
    state.adapterOnline = true
    device.heartbeatAgeMs = 5001
    await check('心跳已过期')
    device.heartbeatAgeMs = 0
    auth.user.role = 'VIEWER'
    await check('管理员权限')
    auth.user.role = 'ADMIN'
    await check()
    waypoint.selectedDeviceCode = ''
    await check('先选择')
    expect(api.readMission).not.toHaveBeenCalled()
  })
  it('回读时关闭平台开关会取消请求，重新开放后也丢弃旧响应', async () => {
    let finish!: (response: unknown) => void
    api.readMission.mockImplementation(() => new Promise(done => { finish = done }))
    await boot()
    await host.get('.readback button').trigger('click')
    const [code, kind, signal] = api.readMission.mock.calls[0]!
    expect([code, kind]).toEqual(['uav-01', 'MISSION'])
    vehicle.adapterSnapshot.value!.missionReadEnabled = false
    await nextTick()
    expect(signal.aborted).toBe(true)
    vehicle.adapterSnapshot.value!.missionReadEnabled = true
    await nextTick()
    finish({ deviceCode: code, type: kind, items: [] })
    await flushPromises()
    expect(host.find('.readback .result-heading').exists()).toBe(false)
    expect(host.get('.readback button').attributes('disabled')).toBeUndefined()
  })
  it('不把平台位姿混入飞控遥测或沿用过期定位', async () => {
    await boot()
    expect(vehicle.position.value?.coordinates).toEqual([{ lat: 30, lon: 110 }])
    expect(vehicle.position.value?.headingDeg).toBeUndefined()
    expect(host.get('.metrics').text()).toContain('9.0 m/s')
    expect(host.get('.metrics').text()).not.toContain('181°')
    expect(host.get('.source-label').text()).toBe('飞控遥测')
    vehicle.adapterSnapshot.value!.devices[0]!.positionAgeMs = 5001
    await nextTick()
    expect(vehicle.position.value).toBeNull()
    expect(host.get('.metrics').text()).not.toContain('9.0 m/s')
    expect(host.get('.metrics').text()).not.toContain('50.0 m')
    expect(host.get('.metrics').text()).toContain('42%')
    expect(host.get('.auto-flight').text()).not.toContain('Invalid Date')
  })
  it('更换来源断开旧轨迹，离线后不使用上一次实时位姿', async () => {
    await boot()
    vehicle.adapterSnapshot.value!.devices = []
    await nextTick()
    expect(vehicle.position.value?.label).toContain('模拟')
    expect(vehicle.position.value?.track).toEqual([{ lat: 32.2, lon: 118.3 }])
    expect(host.get('.metrics').text()).toContain('181°')
    expect(host.get('.metrics').text()).not.toContain('78%')
    realtime.connected = false
    await nextTick()
    expect(vehicle.sample.value).toBeUndefined()
    expect(vehicle.position.value?.track).toEqual([{ lat:32.1, lon:118.2 }])
    vehicle.clock.value = now + 15001
    await nextTick()
    expect(vehicle.position.value).toBeNull()
    expect(host.find('.live-devices button').exists()).toBe(false)
    expect(host.get('.metrics').text()).not.toContain('96%')
    expect(host.get('.readback button').attributes('disabled')).toBeDefined()
  })
  it('拒绝源时戳过期、明确过期、重复编号的位姿', async () => {
    api.station.mockResolvedValue({enabled:true, adapterOnline:false, devices:[]})
    await boot()
    const payload = realtime.poseBatch.payload
    expect(vehicle.sample.value).toBeDefined()
    payload.vehicles[0]!.sourceTimestamp = iso(-3100)
    expect(vehicle.sample.value).toBeUndefined()
    payload.vehicles[0]!.sourceTimestamp = iso()
    payload.staleDeviceCodes = ['uav-01']
    expect(vehicle.sample.value).toBeUndefined()
    payload.staleDeviceCodes = []
    payload.vehicles.push({ ...payload.vehicles[0]! })
    expect(vehicle.sample.value).toBeUndefined()
  })
  it('未选、缺失或无权限时不查询飞控', async () => {
    await boot('')
    expect(host.get('.readback button').attributes('disabled')).toBeDefined()
    expect(host.find('.metrics').exists()).toBe(false)
    expect(host.get('.fcu-read header button').attributes('title')).toContain('选择')
    expect(host.get('.text-action').attributes('title')).toContain('选择')
    waypoint.selectedDeviceCode = 'absent'
    await nextTick()
    expect(host.text()).toContain('设备缺失')
    auth.user.role = 'VIEWER'
    waypoint.selectedDeviceCode = node.code
    await flushPromises()
    expect(host.get('.readback').text()).toContain('管理员权限')
    expect(api.fcu).not.toHaveBeenCalled()
  })
  it('快照更新失败时不重复展示着陆和任务进度，保留飞行控制入口', async () => {
    await boot()
    expect(host.get('.auto-flight').text()).toContain('飞控报告在空中')
    api.fcu.mockRejectedValue(new Error('状态暂不可用'))
    await vi.advanceTimersByTimeAsync(2050)
    await flushPromises()
    expect(host.get('.auto-flight').text()).not.toContain('飞控报告在空中')
    expect(host.get('.auto-flight').text()).not.toContain('飞控序号')
    expect(host.get('.auto-flight').text()).toContain('降落')
    expect(host.get('.fcu-read').text()).toContain('仅供回看')
  })
  it('丢弃设备不匹配的飞控快照', async () => {
    api.fcu.mockResolvedValue(snapshot('uav-02'))
    await boot()
    expect(host.get('.fcu-read').text()).toContain('与当前设备不符')
    expect(host.find('.auto-flight').exists()).toBe(false)
  })
  it('回读时切换设备不会把旧任务叠加到新地图', async () => {
    let resolve!: (response: unknown) => void
    api.readMission.mockImplementation(() => new Promise(done => { resolve = done }))
    host = mount(GroundStationMissionReadback, { props: { deviceCode: 'uav-01', enabled:true, unavailable:'' } })
    await host.get('button').trigger('click')
    await host.setProps({ deviceCode: 'uav-02' })
    expect(api.readMission.mock.calls[0]![2].aborted).toBe(true)
    resolve({deviceCode:'uav-01', type:'MISSION', items:[{seq:0,x:300000000,y:1100000000,command:16,frame:3}]})
    await flushPromises()
    expect(host.emitted('preview')?.at(-1)).toEqual([[]])
    expect(host.find('details').exists()).toBe(false)
  })
})
