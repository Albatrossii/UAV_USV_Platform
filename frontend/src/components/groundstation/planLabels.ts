import type { PlanItem } from '@/utils/groundStationPlan'

// Display numbers follow the rehearsal's waypoints. FCU sequence numbers and the
// original order of takeoff/ROI commands are deliberately independent.
export function labelPlanItems(items: readonly PlanItem[]) {
  let waypoints = 0
  let interests = 0
  return new Map(items.map(({ id, kind }) => {
    if (kind === 'takeoff') return [id, { name: '起飞点', marker: '起' }] as const
    if (kind === 'roi') {
      interests++
      return [id, { name: '兴趣点 ' + interests, marker: '兴趣点 ' + interests }] as const
    }
    waypoints++
    return [id, { name: '航点 ' + waypoints, marker: String(waypoints) }] as const
  }))
}
