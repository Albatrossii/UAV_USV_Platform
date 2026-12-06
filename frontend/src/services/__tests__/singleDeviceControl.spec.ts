import { beforeEach, describe, expect, it, vi } from 'vitest'
import { issueRuntimeCommand, type RuntimeCommandResult } from '@/api/runtimeControl'
import { issueOverviewDeviceCommand } from '@/services/singleDeviceControl'

vi.mock('@/api/runtimeControl', () => ({ issueRuntimeCommand: vi.fn() }))

const issue = vi.mocked(issueRuntimeCommand)
const command = { commandType: 'UAV_HOVER', deviceCode: 'uav_01', label: '悬停' } as const
const response: RuntimeCommandResult = {
  id: 1,
  commandKey: 'overview-command-1',
  commandType: 'UAV_HOVER',
  runtimeScope: 'SYSTEM_OVERVIEW',
  runtimeInstanceId: 'overview-unity-01',
  status: 'DISPATCHED',
  detail: '',
  errorCode: null,
  acceptedAt: '2026-01-01T00:00:00Z',
}

beforeEach(() => { issue.mockReset() })

describe('system overview device commands', () => {
  it('sends one command under the overview scope and waits for that command’s realtime result', async () => {
    issue.mockResolvedValue(response)
    const wait = vi.fn().mockResolvedValue('SUCCEEDED')

    await expect(issueOverviewDeviceCommand(command, wait)).resolves.toBe('SUCCEEDED')
    expect(issue).toHaveBeenCalledExactlyOnceWith({
      commandType: 'UAV_HOVER',
      deviceCode: 'UAV-01',
      payload: '{"source":"SYSTEM_OVERVIEW"}',
      detail: '悬停 / uav_01',
      runtimeScope: 'SYSTEM_OVERVIEW',
      runtimeInstanceId: 'overview-unity-01',
    })
    expect(wait).toHaveBeenCalledExactlyOnceWith(response.commandKey, 90000)
  })

  it('preserves voice request metadata when using the shared overview command path', async () => {
    issue.mockResolvedValue({ ...response, status: 'SUCCEEDED' })
    const wait = vi.fn()
    await expect(issueOverviewDeviceCommand({
      ...command,
      commandType: 'UAV_TAKEOFF',
      payload: { input: 'VOICE', voiceRequestId: 'voice-test-1' },
    }, wait)).resolves.toBe('SUCCEEDED')
    expect(JSON.parse(issue.mock.calls[0]![0].payload!)).toEqual({
      source: 'SYSTEM_OVERVIEW', input: 'VOICE', voiceRequestId: 'voice-test-1',
    })
    expect(wait).not.toHaveBeenCalled()
  })

  it('handles an immediate rejection without waiting for the realtime stream', async () => {
    issue.mockResolvedValue({ ...response, status: 'REJECTED' })
    const wait = vi.fn()

    await expect(issueOverviewDeviceCommand(command, wait)).resolves.toBe('FAILED')
    expect(wait).not.toHaveBeenCalled()
  })

  it('keeps a mismatched device from reaching the shared control endpoint', async () => {
    const wait = vi.fn()

    await expect(issueOverviewDeviceCommand({ ...command, deviceCode: 'usv-01' }, wait)).resolves.toBe('FAILED')
    expect(issue).not.toHaveBeenCalled()
    expect(wait).not.toHaveBeenCalled()
  })
})
