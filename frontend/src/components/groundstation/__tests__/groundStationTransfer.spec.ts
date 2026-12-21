// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { createGroundPlan, createPlanPoint } from '@/utils/groundStationPlan'
import { groundStationVehicleKey } from '@/composables/useGroundStationVehicle'
import GroundStationMissionTransfer from '../GroundStationMissionTransfer.vue'
import GroundStationMultiDevices from '../GroundStationMultiDevices.vue'
import type { GroundDevice } from '@/api/groundStation'

const upload = vi.hoisted(() => vi.fn())
vi.mock('@/api/flightController', () => ({ uploadFcu: upload, fetchFcuOperation: vi.fn() }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ user: { role: 'ADMIN' } }) }))

describe('任务选择和目标设备', () => {
  it('更换设备和草稿后独立重置操作，解锁状态未知时无法确认', async () => {
    const plan = createGroundPlan()
    plan.items = [
      { ...createPlanPoint({ lat: 32, lon: 118 }, 50), kind: 'takeoff' },
      { ...createPlanPoint({ lat: 32.001, lon: 118 }, 50), kind: 'waypoint' },
    ]
    const selectedDeviceCode = ref('uav-01')
    const adapterDevice = ref({ type: 'UAV', missionUploadEnabled: true, missionExecutionEnabled: true, armed: false as boolean | undefined })
    const panel = mount(GroundStationMissionTransfer, {
      props: { plan }, global: { provide: { [groundStationVehicleKey as symbol]: { selectedDeviceCode, adapterDevice } } },
    })
    const action = panel.get<HTMLSelectElement>('select')
    expect(panel.get('.review-transfer').attributes('disabled')).toBeUndefined()
    await action.setValue('arm')
    selectedDeviceCode.value = 'uav-02'
    await nextTick()
    expect(action.element.value).toBe('upload')
    await action.setValue('auto')
    await panel.setProps({ plan: { ...plan } })
    expect(action.element.value).toBe('upload')
    adapterDevice.value.armed = undefined
    await nextTick()
    expect(panel.get('.review-transfer').attributes('disabled')).toBeDefined()
    expect(panel.text()).toContain('尚未确认设备解锁状态')
    expect(upload).not.toHaveBeenCalled()
    panel.unmount()
  })

  it('没有新鲜定位的多机目标不能定位，未知解锁状态不显示为未解锁', () => {
    const device: GroundDevice = { type: 'UAV', deviceCode: 'uav-01', online: true, systemId: 1,
      componentId: 1, leaseOwned: false, positionValid: false, supportedCommands: [], videoUrl: '', trajectory: [] }
    const panel = mount(GroundStationMultiDevices, { props: {
      devices: [device], selectedDeviceCode: device.deviceCode, drafts: {}, sourceAvailable: true, storageIssue: '',
    } })
    expect(panel.get('.multi-actions button').attributes('disabled')).toBeDefined()
    expect(panel.get('.multi-actions button').attributes('title')).toContain('暂无有效定位')
    expect(panel.get('.multi-device').text()).toContain('解锁状态未知')
    expect(panel.get('.multi-device').text()).not.toContain('未解锁')
    panel.unmount()
  })
})
