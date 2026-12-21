export function worldToLocation(x: number, y: number, zoom: number) {
  const size = 256 * 2 ** zoom
  return {
    longitude: ((x / size * 360) % 360 + 360) % 360 - 180,
    latitude: Math.max(-85, Math.min(85, Math.atan(Math.sinh(Math.PI * (1 - 2 * y / size))) * 180 / Math.PI)),
  }
}
