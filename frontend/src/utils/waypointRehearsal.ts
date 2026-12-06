import { isMapCoordinate, maxMercatorLatitude } from '@/components/groundstation/mapProjection'
import type { MapCoordinate } from '@/types/groundStationMap'
import { groundPlanDistanceM, resizeGroundPlanLeg, type GroundPlan, type PlanPoint } from './groundStationPlan'

type RehearsalPoint = Readonly<PlanPoint>

interface WaypointRehearsalLeg {
  readonly from: RehearsalPoint
  readonly to: RehearsalPoint
  readonly distanceM: number
  readonly returning: boolean
}

export interface WaypointRehearsalRoute {
  readonly speedMps: number
  readonly takeoff: RehearsalPoint
  readonly legs: readonly WaypointRehearsalLeg[]
}

function inMapBounds(point: MapCoordinate | null): point is MapCoordinate {
  return isMapCoordinate(point) && Math.abs(point.lat) <= maxMercatorLatitude
}

export function destinationAlongLeg(from: MapCoordinate, through: MapCoordinate, distanceM: number): MapCoordinate | null {
  if (!inMapBounds(from) || !inMapBounds(through)) return null
  const destination = resizeGroundPlanLeg(from, through, distanceM)
  return inMapBounds(destination) ? destination : null
}

function snapshotPoint({ id, lat, lon, altitudeM }: PlanPoint, label: string): RehearsalPoint {
  if (!inMapBounds({ lat, lon })) throw new Error(`${label}的经纬度超出地图范围。`)
  if (!Number.isFinite(altitudeM) || altitudeM < 0) throw new Error(`${label}的高度必须为非负数。`)
  return Object.freeze({ id, lat, lon, altitudeM })
}

function buildLeg(
  from: RehearsalPoint, to: RehearsalPoint, speedMps: number, label: string, returning = false,
): WaypointRehearsalLeg | null {
  const distanceM = groundPlanDistanceM(from, to)
  // Account for the same longitude represented as +180 and -180.
  if (distanceM < 1e-6) {
    if (returning) return null
    throw new Error(`${label}与上一点的位置相同。`)
  }
  if (!resizeGroundPlanLeg(from, to, distanceM / 2)) throw new Error(`${label}的航段无法确定方向。`)
  if (!Number.isFinite(distanceM / speedMps * 1000)) throw new Error('当前飞行速度无法计算演练时长。')
  return Object.freeze({ from, to, distanceM, returning })
}

export function prepareWaypointRehearsal(plan: GroundPlan): WaypointRehearsalRoute {
  const { speedMps } = plan
  if (!Number.isFinite(speedMps) || speedMps <= 0) throw new Error('飞行速度必须大于 0。')

  const [first, ...waypoints] = plan.items.filter(item => item.kind !== 'roi')
  if (first?.kind !== 'takeoff') throw new Error('请在航线起点设置起飞点。')
  if (!waypoints.length) throw new Error('请在起飞点后添加至少一个航点。')
  if (waypoints.some(item => item.kind !== 'waypoint')) throw new Error('航线只能有一个起飞点。')

  const takeoff = snapshotPoint(first, '起飞点')
  if (takeoff.altitudeM <= 0) throw new Error('起飞高度必须大于 0。')

  const legs: WaypointRehearsalLeg[] = []
  let from = takeoff
  for (const [index, waypoint] of waypoints.entries()) {
    const label = `航点 ${index + 1}`
    const to = snapshotPoint(waypoint, label)
    const leg = buildLeg(from, to, speedMps, label)
    if (leg) legs.push(leg)
    from = to
  }
  if (plan.returnToLaunch) {
    const returnLeg = buildLeg(from, takeoff, speedMps, '返回起飞点', true)
    if (returnLeg) legs.push(returnLeg)
  }
  return Object.freeze({ speedMps, takeoff, legs: Object.freeze(legs) })
}

export function interpolateRehearsalLeg(from: RehearsalPoint, to: RehearsalPoint, progress: number) {
  const fraction = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0
  const coordinate = fraction === 1 ? to
    : resizeGroundPlanLeg(from, to, groundPlanDistanceM(from, to) * fraction) ?? from
  return {
    lat: coordinate.lat,
    lon: coordinate.lon,
    altitudeM: from.altitudeM * (1 - fraction) + to.altitudeM * fraction,
  }
}
