import { describe, expect, it } from 'vitest'
import {
  GROUND_PLAN_STORAGE_KEY,
  createGroundPlan,
  createPlanPoint,
  loadGroundPlan,
  parseGroundPlan,
  saveGroundPlan,
  serializeGroundPlan,
  serializeQgcGroundPlan,
  summarizeGroundPlan,
  type QgcExportProfile,
} from '../groundStationPlan'

const qgcPlan = () => ({
  fileType: 'Plan',
  version: 1,
  groundStation: 'QGroundControl',
  mission: {
    version: 2,
    globalPlanAltitudeMode: 1,
    firmwareType: 12,
    vehicleType: 2,
    cruiseSpeed: 15,
    hoverSpeed: 5,
    plannedHomePosition: [47.3977419, 8.545594, 487.989],
    items: [{
      AMSLAltAboveTerrain: null,
      Altitude: 50,
      AltitudeMode: 0,
      autoContinue: true,
      command: 22,
      doJumpId: 1,
      frame: 3,
      params: [15, 0, 0, null, 47.3985099, 8.5451002, 50],
      type: 'SimpleItem',
    }],
  },
  geoFence: {
    version: 2,
    circles: [],
    polygons: [{ version: 1, inclusion: true, polygon: [[47.398, 8.543], [47.399, 8.550], [47.396, 8.544]] }],
  },
  rallyPoints: { version: 2, points: [[47.3976, 8.5509, 42]] },
})

const qgcExportProfile: QgcExportProfile = {
  firmwareType: 3,
  vehicleType: 2,
  plannedHomePosition: [31, 121, 16.5],
}

describe('ground station plan files', () => {
  it('round-trips route, polygon, rally points and return setting through browser draft storage', () => {
    const plan = createGroundPlan()
    plan.name = '港池巡检'
    plan.items = [{ ...createPlanPoint({ lat: 31, lon: 121 }, 53), kind: 'waypoint' }]
    plan.fence = [createPlanPoint({ lat: 31.001, lon: 121.002 }, 0)]
    plan.rally = [createPlanPoint({ lat: 31.0011, lon: 121.003 }, 16)]
    plan.returnToLaunch = true
    const storage = new Map<string, string>()
    expect(saveGroundPlan(plan, { setItem: (key, value) => storage.set(key, value) })).toBe(true)
    expect(loadGroundPlan({ getItem: (key) => storage.get(key) ?? null })).toEqual(plan)
    expect(parseGroundPlan(`\uFEFF${storage.get(GROUND_PLAN_STORAGE_KEY)}`)).toEqual(plan)
    const older = JSON.parse(serializeGroundPlan(plan))
    delete older.plan.returnToLaunch
    expect(parseGroundPlan(JSON.stringify(older)).returnToLaunch).toBe(false)
  })

  it('imports the documented QGC subset and retains source metadata and raw parameters in the platform file', () => {
    const source = qgcPlan()
    const plan = parseGroundPlan(JSON.stringify(source))
    expect(plan.items[0]).toMatchObject({ kind: 'takeoff', lat: 47.3985099, altitudeM: 50, qgcParameters: [15, 0, 0, null] })
    expect(plan.speedMps).toBe(5)
    expect(plan.fence).toHaveLength(3)
    expect(plan.rally[0]).toMatchObject({ lat: 47.3976, altitudeM: 42 })
    expect(plan.qgcSource?.plannedHomePosition).toEqual(source.mission.plannedHomePosition)
    expect(parseGroundPlan(serializeGroundPlan(plan))).toEqual(plan)
  })

  it('rejects invalid coordinates, unknown fields and unsupported QGC commands without partially converting', () => {
    const source = qgcPlan()
    source.mission.items[0]!.params[4] = 95
    expect(() => parseGroundPlan(JSON.stringify(source))).toThrow('纬度')

    const extension = { ...qgcPlan(), vendorArea: { name: '额外字段' } }
    expect(() => parseGroundPlan(JSON.stringify(extension))).toThrow('vendorArea')

    const rtl = qgcPlan()
    rtl.mission.items[0]!.command = 20
    expect(() => parseGroundPlan(JSON.stringify(rtl))).toThrow('指令尚不受支持')
  })

  it('measures actual route points and an optional return leg, leaving ROI out of the distance estimate', () => {
    const plan = createGroundPlan()
    plan.items = [
      { ...createPlanPoint({ lat: 0, lon: 0 }, 50), kind: 'takeoff' },
      { ...createPlanPoint({ lat: 5, lon: 6 }, 10), kind: 'roi' },
      { ...createPlanPoint({ lat: 0, lon: 0.01 }, 50), kind: 'waypoint' },
    ]
    const summary = summarizeGroundPlan(plan)
    expect(summary.routePointCount).toBe(2)
    expect(summary.distanceM).toBeCloseTo(1111.95, 1)
    plan.returnToLaunch = true
    expect(summarizeGroundPlan(plan)).toMatchObject({
      distanceM: summary.distanceM * 2, returnDistanceM: summary.distanceM, estimatedSeconds: summary.estimatedSeconds * 2,
    })
  })

  it('re-exports a supported QGC file after edits without dropping its firmware, home, fence, rally or command parameters', () => {
    const plan = parseGroundPlan(JSON.stringify(qgcPlan()))
    plan.speedMps = 6
    plan.items[0]!.altitudeM = 56
    plan.altitudeM = 56
    const contents = serializeQgcGroundPlan(plan)
    const output = JSON.parse(contents)
    expect(output.mission).toMatchObject({
      firmwareType: 12, vehicleType: 2, globalPlanAltitudeMode: 1, cruiseSpeed: 15, hoverSpeed: 6,
      items: [{ Altitude: 56, AltitudeMode: 1, params: [15, 0, 0, null, 47.3985099, 8.5451002, 56] }],
    })
    expect(parseGroundPlan(contents)).toEqual({
      ...plan,
      qgcSource: { ...plan.qgcSource, hoverSpeedMps: 6 },
    })
    expect(() => serializeQgcGroundPlan(plan, qgcExportProfile)).toThrow('不支持转换来源文件')
  })

  it('writes a new QGC planning file using the explicitly supplied profile and clockwise fence order', () => {
    const plan = createGroundPlan()
    plan.items = [
      { ...createPlanPoint({ lat: 31, lon: 121 }, 54), kind: 'takeoff' },
      { ...createPlanPoint({ lat: 31.001, lon: 121.002 }, 62), kind: 'waypoint' },
      { ...createPlanPoint({ lat: 31.004, lon: 121.006 }, 30), kind: 'roi' },
    ]
    plan.fence = [
      createPlanPoint({ lat: 31, lon: 121 }, 0),
      createPlanPoint({ lat: 31, lon: 121.004 }, 0),
      createPlanPoint({ lat: 31.004, lon: 121.004 }, 0),
    ]
    plan.rally = [createPlanPoint({ lat: 31.002, lon: 121.003 }, 62)]
    const contents = serializeQgcGroundPlan(plan, qgcExportProfile)
    const output = JSON.parse(contents)
    expect(output).toMatchObject({
      fileType: 'Plan', version: 1, groundStation: 'UAV-USV',
      mission: { version: 2, firmwareType: 3, vehicleType: 2, plannedHomePosition: [31, 121, 16.5] },
      geoFence: { version: 2, circles: [], polygons: [{ polygon: [[31, 121], [31.004, 121.004], [31, 121.004]] }] },
      rallyPoints: { version: 2, points: [[31.002, 121.003, 62]] },
    })
    expect(output.mission.items.map((item: { command: number }) => item.command)).toEqual([22, 16, 195])
    const imported = parseGroundPlan(contents)
    expect(imported.items.map(({ kind, lat, lon, altitudeM }) => ({ kind, lat, lon, altitudeM }))).toEqual(
      plan.items.map(({ kind, lat, lon, altitudeM }) => ({ kind, lat, lon, altitudeM })),
    )
  })

  it('does not silently export an absent profile, mismatched return semantics, or self-intersecting fence', () => {
    const plan = createGroundPlan()
    expect(() => serializeQgcGroundPlan(plan, qgcExportProfile)).toThrow('至少添加一个航点或起飞点')
    plan.items = [{ ...createPlanPoint({ lat: 31, lon: 121 }, 50), kind: 'waypoint' }]
    expect(() => serializeQgcGroundPlan(plan)).toThrow('选择固件、载具及规划起飞位置')
    plan.returnToLaunch = true
    expect(() => serializeQgcGroundPlan(plan, qgcExportProfile)).toThrow('返回航线起点')
    plan.returnToLaunch = false
    plan.fence = [
      createPlanPoint({ lat: 31, lon: 121 }, 0),
      createPlanPoint({ lat: 31.004, lon: 121.004 }, 0),
      createPlanPoint({ lat: 31.004, lon: 121 }, 0),
      createPlanPoint({ lat: 31, lon: 121.004 }, 0),
    ]
    expect(() => serializeQgcGroundPlan(plan, qgcExportProfile)).toThrow('不能自相交')
  })
})
