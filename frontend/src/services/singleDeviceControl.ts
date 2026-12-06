import {
  issueRuntimeCommand,
  type RuntimeCommandPayload,
  type RuntimeCommandResult,
  type RuntimeCommandStatus,
  type VehicleCommandType,
} from '@/api/runtimeControl'

export type SingleDeviceCommand = Omit<RuntimeCommandPayload, 'commandType' | 'deviceCode'> & {
  commandType: VehicleCommandType
  deviceCode: string
}

export const OVERVIEW_RUNTIME_INSTANCE_ID = 'overview-unity-01'

const terminalStatuses = new Set<RuntimeCommandStatus>([
  'SUCCEEDED', 'REJECTED', 'FAILED', 'TIMEOUT', 'CANCELLED', 'EXPIRED',
])

/** Send one typed vehicle command to exactly one target through the existing command API. */
export function issueSingleDeviceCommand(command: SingleDeviceCommand): Promise<RuntimeCommandResult> {
  const deviceCode = command.deviceCode.trim().toUpperCase().replace(/_/g, '-')
  if (!deviceCode) throw new Error('单机控制需要指定设备编号')

  const requiredPrefix = command.commandType.startsWith('UAV_') ? 'UAV-' : 'USV-'
  if (!deviceCode.startsWith(requiredPrefix)) {
    throw new Error(`${command.commandType.startsWith('UAV_') ? '无人机' : '无人艇'}指令与目标设备类型不匹配`)
  }

  return issueRuntimeCommand({ ...command, deviceCode })
}

export async function issueOverviewDeviceCommand(
  command: { commandType: VehicleCommandType; deviceCode: string; label: string; payload?: Record<string, unknown> },
  waitForCommandResult: (commandKey: string, timeoutMs: number) => Promise<string>,
): Promise<RuntimeCommandStatus> {
  try {
    const result = await issueSingleDeviceCommand({
      commandType: command.commandType,
      deviceCode: command.deviceCode,
      payload: JSON.stringify({ source: 'SYSTEM_OVERVIEW', ...(command.payload ?? {}) }),
      detail: `${command.label} / ${command.deviceCode}`,
      runtimeScope: 'SYSTEM_OVERVIEW',
      runtimeInstanceId: OVERVIEW_RUNTIME_INSTANCE_ID,
    })
    const status = terminalStatuses.has(result.status)
      ? result.status
      : await waitForCommandResult(result.commandKey, 90000)

    if (status === 'SUCCEEDED' || status === 'CANCELLED') return status
    if (status === 'TIMEOUT' || status === 'EXPIRED') return 'TIMEOUT'
    return 'FAILED'
  } catch (error) {
    return error instanceof Error && error.message.includes('超时') ? 'TIMEOUT' : 'FAILED'
  }
}
