import type { MapCoordinate } from '@/types/groundStationMap'
import { interpolateRehearsalLeg, type WaypointRehearsalRoute } from '@/utils/waypointRehearsal'

export interface RehearsalProgress {
  phase: 'READY' | 'ASCENT' | 'WAYPOINT' | 'RETURN' | 'FINISHED' | 'ABORTED'
  reachedWaypoints: number
  totalWaypoints: number
  activeWaypoint: number | null
  heightM: number
  distanceM: number
  point: MapCoordinate
}

export function selectedLegIndex(route: WaypointRehearsalRoute, id: string) {
  return route.legs.findIndex(leg => !leg.returning && leg.to.id === id)
}

export function buildWaypointTimeline(route: WaypointRehearsalRoute, targetWaypointId: string | null = null) {
  const legs = targetWaypointId === null ? route.legs : route.legs.slice(0, selectedLegIndex(route, targetWaypointId) + 1)
  // Demo playback stays short while leaving a visible ascent and each route leg.
  const ascentMs = Math.max(750, Math.min(2_500, route.takeoff.altitudeM * 22))
  const legDurations = legs.map(leg => Math.min(6_000, Math.max(700, 100 * leg.distanceM / route.speedMps)))
  return {
    takeoff: route.takeoff,
    legs,
    ascentMs,
    legDurations,
    durationMs: Math.ceil(ascentMs + legDurations.reduce((total, duration) => total + duration, 0)),
    totalWaypoints: legs.filter(leg => !leg.returning).length,
  }
}

export function calculateWaypointProgress(
  timeline: ReturnType<typeof buildWaypointTimeline>, elapsedMs: number | null, aborted = false,
): RehearsalProgress {
  const { takeoff } = timeline
  const baseline: RehearsalProgress = {
    phase: 'READY',
    reachedWaypoints: 0,
    totalWaypoints: timeline.totalWaypoints,
    activeWaypoint: null,
    heightM: 0,
    distanceM: 0,
    point: { lat: takeoff.lat, lon: takeoff.lon },
  }
  if (elapsedMs === null) return baseline

  const elapsed = Math.max(0, elapsedMs)
  if (elapsed < timeline.ascentMs) {
    return {
      ...baseline,
      phase: aborted ? 'ABORTED' : 'ASCENT',
      heightM: takeoff.altitudeM * elapsed / timeline.ascentMs,
    }
  }

  let timeAfterAscent = elapsed - timeline.ascentMs
  let distanceM = 0
  let reachedWaypoints = 0
  let destination = takeoff
  for (const [index, leg] of timeline.legs.entries()) {
    const duration = timeline.legDurations[index]!
    if (elapsed < timeline.durationMs && timeAfterAscent < duration) {
      const fraction = timeAfterAscent / duration
      const point = interpolateRehearsalLeg(leg.from, leg.to, fraction)
      return {
        ...baseline,
        phase: aborted ? 'ABORTED' : leg.returning ? 'RETURN' : 'WAYPOINT',
        reachedWaypoints,
        activeWaypoint: aborted || leg.returning ? null : reachedWaypoints + 1,
        heightM: point.altitudeM,
        distanceM: distanceM + leg.distanceM * fraction,
        point: { lat: point.lat, lon: point.lon },
      }
    }
    timeAfterAscent -= duration
    distanceM += leg.distanceM
    if (!leg.returning) reachedWaypoints += 1
    destination = leg.to
  }
  return {
    ...baseline,
    phase: aborted ? 'ABORTED' : 'FINISHED',
    reachedWaypoints,
    heightM: destination.altitudeM,
    distanceM,
    point: { lat: destination.lat, lon: destination.lon },
  }
}
