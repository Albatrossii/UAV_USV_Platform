// RTK measurements remain WGS84. Convert only when drawing on the AMap basemap.
type Location = { latitude: number; longitude: number }
function outsideChina(lat: number, lon: number) { return lon < 72.004 || lon > 137.8347 || lat < .8293 || lat > 55.8271 }
export function wgs84ToGcj02(latitude: number, longitude: number): Location {
  if (outsideChina(latitude, longitude)) return { latitude, longitude }
  const x = longitude - 105, y = latitude - 35, pi = Math.PI
  let dLat = -100 + 2 * x + 3 * y + .2 * y * y + .1 * x * y + .2 * Math.sqrt(Math.abs(x))
  dLat += (20 * Math.sin(6 * x * pi) + 20 * Math.sin(2 * x * pi)) * 2 / 3
  dLat += (20 * Math.sin(y * pi) + 40 * Math.sin(y / 3 * pi)) * 2 / 3
  dLat += (160 * Math.sin(y / 12 * pi) + 320 * Math.sin(y * pi / 30)) * 2 / 3
  let dLon = 300 + x + 2 * y + .1 * x * x + .1 * x * y + .1 * Math.sqrt(Math.abs(x))
  dLon += (20 * Math.sin(6 * x * pi) + 20 * Math.sin(2 * x * pi)) * 2 / 3
  dLon += (20 * Math.sin(x * pi) + 40 * Math.sin(x / 3 * pi)) * 2 / 3
  dLon += (150 * Math.sin(x / 12 * pi) + 300 * Math.sin(x / 30 * pi)) * 2 / 3
  const rad = latitude * pi / 180, a = 6378245, ee = .006693421622965943
  const magic = 1 - ee * Math.sin(rad) ** 2, root = Math.sqrt(magic)
  return { latitude: latitude + dLat * 180 / ((a * (1 - ee) / (magic * root)) * pi), longitude: longitude + dLon * 180 / (a / root * Math.cos(rad) * pi) }
}
export function gcj02ToWgs84(latitude: number, longitude: number): Location {
  if (outsideChina(latitude, longitude)) return { latitude, longitude }
  let lat = latitude, lon = longitude
  for (let i = 0; i < 8; i++) {
    const shifted = wgs84ToGcj02(lat, lon), dy = shifted.latitude - latitude, dx = shifted.longitude - longitude
    lat -= dy; lon -= dx
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 1e-10) break
  }
  return { latitude: lat, longitude: lon }
}
