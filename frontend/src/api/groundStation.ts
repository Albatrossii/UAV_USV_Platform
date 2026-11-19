import { http } from './http'
import { fetchCsrfToken } from './auth'
import type { ApiResponse } from '@/types/api'

export interface GroundDevice {
  deviceCode: string
  type: 'UAV' | 'USV'
  systemId: number
  componentId: number
  online: boolean
  leaseOwned: boolean
  armed?: boolean
  customMode?: number
  latitude?: number | null
  longitude?: number | null
  positionValid: boolean
  relativeAltitudeM?: number | null
  altitudeMslM?: number | null
  speedMps?: number | null
  headingDeg?: number | null
  batteryPercent?: number | null
  batteryVoltage?: number | null
  satellites?: number | null
  gpsFix?: number | null
  positionAgeMs?: number | null
  supportedCommands: string[]
  videoUrl: string
  trajectory: [number, number][]
}
export interface GroundCommand {
  commandId: string
  deviceCode: string
  command: string
  requestedAt: string
  requestedBy: string
  status: string
  detail: string
}
export interface GroundSnapshot {
  enabled: boolean
  adapterOnline: boolean
  controlEnabled: boolean
  detail: string
  gatewayUrl: string
  protocol: string
  udpPort: number
  devices: GroundDevice[]
  commands: GroundCommand[]
}
export async function fetchGroundStation() {
  return (await http.get<ApiResponse<GroundSnapshot>>('/ground-station/status'))
    .data.data
}
export async function groundLease(device: string, release = false) {
  const csrf = await fetchCsrfToken()
  return http.request({
    method: release ? 'DELETE' : 'POST',
    url: `/ground-station/leases/${encodeURIComponent(device)}`,
    headers: { [csrf.headerName]: csrf.token },
  })
}
export async function groundCommand(body: {
  clientRequestId: string
  deviceCode: string
  command: string
  altitudeM: number | null
}) {
  const csrf = await fetchCsrfToken()
  return (
    await http.post<ApiResponse<{ commandId: string }>>(
      '/ground-station/commands',
      body,
      { headers: { [csrf.headerName]: csrf.token } },
    )
  ).data.data
}
