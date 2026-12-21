export interface GreenBoatOverlay {
  frameTimestamp: number
  imageWidth: number
  imageHeight: number
  detections: Array<{ confidence: number; bbox: number[] }>
}

/** Display-only boxes; this code never participates in motor authorization. */
export function visibleBoatOverlay(result: GreenBoatOverlay | null, now: number): GreenBoatOverlay | null {
  if (!result || !Number.isFinite(result.frameTimestamp) || now < result.frameTimestamp
    || now - result.frameTimestamp > 1000 || !Number.isInteger(result.imageWidth)
    || !Number.isInteger(result.imageHeight) || result.imageWidth <= 0 || result.imageHeight <= 0) return null
  return { ...result, detections: result.detections.filter(d => d.confidence >= .65 && d.confidence <= 1
    && d.bbox.length === 4 && d.bbox.every(Number.isFinite)
    && d.bbox[0]! >= 0 && d.bbox[1]! >= 0 && d.bbox[2]! > d.bbox[0]! && d.bbox[3]! > d.bbox[1]!
    && d.bbox[2]! <= result.imageWidth && d.bbox[3]! <= result.imageHeight) }
}
