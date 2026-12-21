import { http } from './http'
import { fetchCsrfToken } from './auth'
import type { ApiResponse } from '@/types/api'
import type { GroundMissionItem, GroundMissionReadback } from './groundStation'
export interface FcuOperation {
  operationId: string; deviceCode: string; kind: 'READ' | 'UPLOAD' | 'FLIGHT_ACTION'; status: 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN'
  stage: string; detail: string; verified?: boolean; armed?: boolean; readFile?: string
  postAction?: 'NONE' | 'NORMAL_ARM' | 'AUTO_MISSION'; missionStarted?: boolean
}
export interface FcuSnapshot {
  deviceCode: string
  firmware: { version: string; capabilities: number; vendorId: number; productId: number; boardVersion: number } | null
  home: { latitude: number; longitude: number; altitudeMslM: number } | null
  parameters: Array<{ index: number; name: string; value: number | null; type: number }>
  parameterCount: number | null; parametersReceived: number; parametersComplete: boolean
  system: Record<string, number>; messages: Array<{severity: number; text: string; receivedAtMs: number}>
  lastRead: { path: string; readAtMs: number; missions: Record<string, GroundMissionReadback | {error: string}> } | null
  operation: FcuOperation | null; missionUploadEnabled: boolean
  missionExecutionEnabled?: boolean
  missionProgress?: {currentSeq?: number; total?: number; missionState?: number; receivedAtMs?: number; lastReachedSeq?: number; reachedAtMs?: number} | null
  landedState?: number | null
}
export async function fetchFcu(code: string, signal?: AbortSignal) {
  return (await http.get<ApiResponse<FcuSnapshot>>('/ground-station/fcu/status/' + encodeURIComponent(code), {signal})).data.data
}
async function post<T>(path: string, body: unknown) {
  const csrf = await fetchCsrfToken()
  return (await http.post<ApiResponse<T>>('/ground-station/fcu/' + path, body, {headers:{[csrf.headerName]:csrf.token}})).data.data
}
export const readFcu = (deviceCode: string) => post<FcuOperation>('read', {deviceCode, clientRequestId:crypto.randomUUID()})
export const uploadFcu = (body: {clientRequestId: string; deviceCode: string; items: GroundMissionItem[]; confirmReplace: true; armAfterUpload: boolean; autoMissionAfterUpload?: boolean; flightConfirmed?: boolean; safetyConfirmed: boolean}) => post<FcuOperation>('upload', body)
export const sendFcuFlightAction = (body: {clientRequestId: string; deviceCode: string; action: 'HOLD'|'RTL'|'LAND'; flightConfirmed: true}) => post<FcuOperation>('flight-action', body)
export async function fetchFcuOperation(id: string) {
  return (await http.get<ApiResponse<FcuOperation>>('/ground-station/fcu/operations/' + encodeURIComponent(id))).data.data
}
