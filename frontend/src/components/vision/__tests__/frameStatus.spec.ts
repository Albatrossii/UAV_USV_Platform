// @vitest-environment jsdom
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useOpticalVisionStore } from '@/stores/opticalVision'
import { fetchVisualSensorFrame, fetchVisualSensors, focusVisualSensor } from '@/api/visualSensor'
import type { VisualSensorOverview } from '@/types/visualSensor'

const edition = vi.hoisted(() => ({ localEdition: false }))
vi.mock('@/portable/edition', () => edition)
vi.mock('@/api/visualSensor', () => ({
  fetchVisualSensors: vi.fn(), fetchVisualSensorFrame: vi.fn(), focusVisualSensor: vi.fn(),
}))

const now = 1777777000000
const scope = 'SYSTEM_OVERVIEW'
const frame = { cameraId: 'uav_01', width: 320, height: 240, jpegBase64: 'YWJj', timestampMs: now, source: 'ROS Gateway' }
function overview(status: 'ONLINE' | 'STALE'): VisualSensorOverview {
  return {
    focusedCameraId: frame.cameraId, gatewayConnected: true, gatewayDetail: '', totalCount: 6, onlineCount: 1,
    sensors: [{ ...frame, deviceCode: 'UAV-01', deviceType: 'UAV', viewType: 'DOWN', displayName: 'test',
      status, fps: 25, latencyMs: -1, focused: true }],
  }
}

let pinia: ReturnType<typeof createPinia>
beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  vi.useFakeTimers()
  vi.setSystemTime(now)
  edition.localEdition = false
  let index = 0
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:' + index++, revokeObjectURL: vi.fn() })
})
afterEach(() => {
  disposePinia(pinia)
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  vi.useRealTimers()
})

describe('回传画面状态', () => {
  it('渲染统计与网关在线均不能替代相机画面', () => {
    const store = useOpticalVisionStore()
    store.channels[scope].overview = overview('ONLINE')
    store.ingestUnityStreamStats(scope, { active: true, gpuDirect: true, displayMode: 'grid', targetFps: 30 })
    expect(store.displayOverview.onlineCount).toBe(0)
    expect(store.displayOverview.sensors[0]).toMatchObject({ status:'WAITING', fps:0, latencyMs:-1 })
  })

  it('按当前图像过期，新的设备帧优先于仿真，仿真不充当平台实测', () => {
    const store = useOpticalVisionStore()
    store.ingestBackendFrame(frame)
    store.ingestUnityFrame(scope, frame)
    expect(store.displayOverviewFor(scope, now).sensors[0]).toMatchObject({ stateLabel:'平台回传', simulated:false })
    const stale = store.displayOverviewFor(scope, now + 4100)
    expect(stale.sensors[0]).toMatchObject({ status:'STALE', fps:0, latencyMs:-1 })
    expect(stale.onlineCount).toBe(0)
    vi.advanceTimersByTime(4200)
    store.ingestUnityFrame(scope, frame)
    expect(store.displayOverview.sensors[0]?.stateLabel).toBe('仿真画面')
    expect(store.displayOverview.onlineCount).toBe(0)
    expect(store.displayOverviewFor(scope, Date.now()+15001).sensors[0]?.status).toBe('STALE')
  })

  it('后端的旧 JPEG、无采集时间或重复帧不会变成新图像', async () => {
    const store = useOpticalVisionStore()
    store.channels[scope].overview = overview('STALE')
    vi.mocked(fetchVisualSensorFrame).mockResolvedValue(new Blob(['old']))
    await store.refreshFrames(true)
    expect(store.displayOverview.sensors[0]).toMatchObject({ stateLabel:'画面已过期', latencyMs:-1 })
    for (const timestampMs of [0, now - 4500, now + 9000]) {
      store.ingestBackendFrame({ ...frame, timestampMs })
      expect(store.displayOverview.onlineCount).toBe(0)
    }
  })

  it('后返的 HTTP 快照不会覆盖新到的流画面，Gazebo 来源标为仿真', async () => {
    const store = useOpticalVisionStore()
    store.channels[scope].overview = overview('ONLINE')
    vi.mocked(fetchVisualSensorFrame).mockResolvedValue(new Blob(['old']))
    const pending = store.refreshFrames(true)
    store.ingestBackendFrame({ ...frame, source:'ROS / Gazebo' })
    await pending
    expect(store.displayOverview.sensors[0]).toMatchObject({ stateLabel:'仿真画面', source:'ROS / Gazebo' })
    expect(store.displayOverview.onlineCount).toBe(0)
  })

  it('本地版切换相机不调用网关，保留 Unity 仿真预览', async () => {
    edition.localEdition = true
    const store = useOpticalVisionStore()
    await store.refreshOverview()
    await store.select('usv_03')
    await store.refreshFrames()
    expect(fetchVisualSensors).not.toHaveBeenCalled()
    expect(focusVisualSensor).not.toHaveBeenCalled()
    expect(fetchVisualSensorFrame).not.toHaveBeenCalled()
    expect(store.displayOverview.focusedCameraId).toBe('usv_03')
    expect(store.displayOverview.sensors[5]?.stateLabel).toBe('未连接平台')
    store.ingestUnityFrame(scope, { ...frame, cameraId: 'usv_03' })
    expect(store.displayOverview.sensors[5]?.stateLabel).toBe('仿真画面')
    expect(store.displayOverview.onlineCount).toBe(0)
  })
})
