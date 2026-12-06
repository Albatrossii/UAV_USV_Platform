export interface MapCoordinate {
  lat: number
  lon: number
}

export interface MapFeature {
  id: string
  kind: 'route' | 'fence' | 'rally' | 'roi' | 'track' | 'vehicle' | 'rehearsal'
  coordinates: MapCoordinate[]
  label?: string
  headingDeg?: number
  lane?: 'one' | 'two'
}
