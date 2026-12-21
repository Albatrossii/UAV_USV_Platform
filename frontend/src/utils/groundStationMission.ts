import { PLAN_LIMITS, type GroundPlan } from './groundStationPlan'
import type { GroundMissionItem } from '@/api/groundStation'
import { prepareWaypointRehearsal } from './waypointRehearsal'

export function hasCustomMissionParameters(plan: GroundPlan): boolean {
  return plan.items.some(point => point.qgcParameters?.some(value => value !== null && value !== 0))
}

export function prepareFcuMission(plan: GroundPlan): GroundMissionItem[] {
  prepareWaypointRehearsal(plan)
  if (plan.fence.length || plan.rally.length) throw new Error('本次只下发航线；请先移除围栏和集结点，避免误以为它们已写入飞控。')
  if (plan.items[0]?.kind !== 'takeoff') throw new Error('飞控任务必须以起飞指令开始，请检查起飞点前的兴趣点。')
  if (hasCustomMissionParameters(plan)) throw new Error('当前下发不支持自定义 QGC 指令参数，请保留原文件并核对任务。')
  if (plan.speedMps < PLAN_LIMITS.minSpeedMps) throw new Error('任务巡航速度不得低于 0.1 m/s。')
  if (plan.speedMps > 20) throw new Error('本机测试任务巡航速度上限为 20 m/s。')
  const rows: GroundMissionItem[] = []
  let previous: GroundMissionItem | undefined
  let waypoint = 0
  for (const point of plan.items) {
    if (!Number.isFinite(point.lat) || Math.abs(point.lat) > PLAN_LIMITS.maxLatitude
      || !Number.isFinite(point.lon) || Math.abs(point.lon) > 180) throw new Error('任务点坐标超出地图范围。')
    if (!Number.isFinite(point.altitudeM) || point.altitudeM < 0 || point.altitudeM > 120) {
      throw new Error('本机测试任务高度范围为 0–120 m。')
    }
    const row = {
      seq: rows.length, frame: 3, command: point.kind === 'takeoff' ? 22 : point.kind === 'roi' ? 195 : 16,
      current: 0, autocontinue: 1, x: Math.round(point.lat * 1e7), y: Math.round(point.lon * 1e7), z: point.altitudeM,
      param1: 0, param2: 0, param3: 0, param4: null,
    }
    rows.push(row)
    if (point.kind === 'roi') continue
    // A short leg can collapse to one coordinate in E7, including the ±180° seam.
    if (point.kind === 'waypoint') waypoint++
    if (previous && row.x === previous.x && (row.y === previous.y || Math.abs(row.y - previous.y) === 360 * 1e7)) {
      throw new Error(`航点 ${waypoint} 与前一航线点在飞控坐标精度下重合。`)
    }
    previous = row
  }
  rows.splice(1,0,{seq:1,frame:2,command:178,current:0,autocontinue:1,x:0,y:0,z:0,param1:1,param2:plan.speedMps,param3:-1,param4:0})
  if (plan.returnToLaunch) rows.push({seq:rows.length,frame:2,command:20,current:0,autocontinue:1,x:0,y:0,z:0,param1:0,param2:0,param3:0,param4:0})
  if (rows.length > 254) throw new Error('含调速和返航在内，飞控任务最多 254 项。')
  return rows.map((r,seq)=>({...r,seq}))
}
