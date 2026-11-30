import { describe, expect, it } from 'vitest'
import { createGroundPlan, type GroundPlan } from '../groundStationPlan'
import { destinationAlongLeg, interpolateRehearsalLeg, prepareWaypointRehearsal } from '../waypointRehearsal'

function twoPointPlan(): GroundPlan {
  return {
    ...createGroundPlan(),
    speedMps: 6,
    items: [
      { id: 'launch', kind: 'takeoff', lat: 0, lon: 179.9, altitudeM: 20 },
      { id: 'photo', kind: 'roi', lat: 30, lon: 120, altitudeM: 0 },
      { id: 'target', kind: 'waypoint', lat: 0, lon: -179.9, altitudeM: 40 },
    ],
  }
}

describe('waypoint rehearsal', () => {
  it('freezes the ordered route and snapshots a requested final return', () => {
    const plan = { ...twoPointPlan(), returnToLaunch: true }
    const route = prepareWaypointRehearsal(plan)

    expect(route.speedMps).toBe(6)
    expect(route.legs.map(({ from, to, returning }) => [from.id, to.id, returning])).toEqual([
      ['launch', 'target', false],
      ['target', 'launch', true],
    ])
    expect(Object.isFrozen(route)).toBe(true)
    expect(Object.isFrozen(route.legs[0])).toBe(true)
    expect(Object.isFrozen(route.takeoff)).toBe(true)
    plan.items[0]!.altitudeM = 100
    expect(route.takeoff.altitudeM).toBe(20)
  })

  it('interpolates across the antimeridian and uses the actual surface distance', () => {
    const { legs: [leg] } = prepareWaypointRehearsal(twoPointPlan())
    const { from, to, distanceM } = leg!
    expect(distanceM).toBeCloseTo(22_239, 0)

    const midpoint = interpolateRehearsalLeg(from, to, 0.5)
    expect(midpoint.lat).toBeCloseTo(0)
    expect(Math.abs(midpoint.lon)).toBeCloseTo(180)
    expect(midpoint.altitudeM).toBe(30)
    expect(interpolateRehearsalLeg(from, to, 1)).toEqual({ lat: 0, lon: -179.9, altitudeM: 40 })
    expect(destinationAlongLeg(from, to, distanceM / 2)).toEqual({ lat: midpoint.lat, lon: midpoint.lon })
  })

  it('requires a takeoff as the first route point followed by at least one waypoint', () => {
    const plan = twoPointPlan()
    expect(() => prepareWaypointRehearsal({ ...plan, items: plan.items.slice(2) })).toThrow('起点')
    expect(() => prepareWaypointRehearsal({ ...plan, items: plan.items.slice(0, 2) })).toThrow('至少一个航点')
    expect(() => prepareWaypointRehearsal({ ...plan, items: [...plan.items, plan.items[0]!] })).toThrow('只能有一个')
  })

  it('rejects nonfinite speed, invalid display coordinates, invalid altitude and coincident legs', () => {
    const plan = twoPointPlan()
    expect(() => prepareWaypointRehearsal({ ...plan, speedMps: NaN })).toThrow('飞行速度')
    expect(() => prepareWaypointRehearsal({ ...plan, speedMps: 0 })).toThrow('飞行速度')
    plan.items[2]!.lat = 86
    expect(() => prepareWaypointRehearsal(plan)).toThrow('经纬度')
    plan.items[2]!.lat = 0
    plan.items[0]!.altitudeM = 0
    expect(() => prepareWaypointRehearsal(plan)).toThrow('起飞高度')
    plan.items[0]!.altitudeM = 20
    plan.items[2]!.altitudeM = -5
    expect(() => prepareWaypointRehearsal(plan)).toThrow('非负数')
    plan.items[2]!.altitudeM = 40
    plan.items[2]!.lon = plan.items[0]!.lon
    expect(() => prepareWaypointRehearsal(plan)).toThrow('位置相同')
    plan.items[2]!.lon = plan.items[0]!.lon - 180
    expect(() => prepareWaypointRehearsal(plan)).toThrow('无法确定方向')
  })

  it('does not add a return leg when the last waypoint is already at the launch point', () => {
    const plan = { ...twoPointPlan(), returnToLaunch: true }
    plan.items.push({ ...plan.items[0]!, id: 'final-point', kind: 'waypoint' })
    expect(prepareWaypointRehearsal(plan).legs.map(leg => leg.returning)).toEqual([false, false])
  })
})
