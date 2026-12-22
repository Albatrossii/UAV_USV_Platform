import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

// Only this unconfigured, shipped template is eligible for automatic demo data.
// A changed config, a partial dataset or a path override must never be masked.
const template = {
  checkpoint: '../trajectory-local/model.pt',
  samples_csv: '../trajectory-local/samples.csv',
  local_labels: 'local_labels.json',
  preset_column: 'preset_id',
  preset_groups: [],
  csv_encoding: 'utf-8-sig',
}

export function trajectoryLaunch(directory, env, files = fs) {
  if (env.TRAJECTORY_SERVICE_URL !== undefined) {
    const url = URL.canParse(env.TRAJECTORY_SERVICE_URL) ? new URL(env.TRAJECTORY_SERVICE_URL) : null
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.href !== url.origin + '/' || url.port === '0') {
      throw new Error('TRAJECTORY_SERVICE_URL must be an HTTP(S) origin.')
    }
    // A supplied service belongs to its own launcher, even on localhost.
    return { url: url.origin }
  }

  const port = 8096
  const configPath = path.resolve(directory, env.TRAJECTORY_CONFIG ?? 'config/trajectory.json')
  let config
  try {
    config = JSON.parse(files.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    throw new Error('Cannot read trajectory configuration. Check TRAJECTORY_CONFIG or algorithm-service/config/trajectory.json.')
  }
  const model = env.TRAJECTORY_CHECKPOINT ?? config?.checkpoint
  const samples = env.TRAJECTORY_SAMPLES_CSV ?? config?.samples_csv
  if (![model, samples].every(value => typeof value === 'string' && value.trim())) {
    throw new Error('Trajectory configuration requires checkpoint and samples_csv paths.')
  }
  // Python resolves these paths relative to the config, including env overrides.
  const hasModel = files.existsSync(path.resolve(path.dirname(configPath), model))
  const hasSamples = files.existsSync(path.resolve(path.dirname(configPath), samples))
  const overrides = ['TRAJECTORY_CONFIG', 'TRAJECTORY_CHECKPOINT', 'TRAJECTORY_SAMPLES_CSV', 'TRAJECTORY_LOCAL_LABELS']
  const demo = !hasModel && !hasSamples && isDeepStrictEqual(config, template)
    && overrides.every(key => env[key] === undefined)
  if (!demo && (!hasModel || !hasSamples)) {
    throw new Error('Missing configured trajectory checkpoint or samples_csv. Check the paths. Synthetic fallback is disabled.')
  }
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    synthetic: demo || config.synthetic === true,
    args: ['-u', '-m', 'tools.trajectory_server', '--port', String(port),
      ...(demo ? ['--synthetic'] : ['--config', configPath])],
  }
}

export async function waitForTrajectory(plan, signal, request = fetch) {
  // Only probe our own loopback process. First-time test data generation may take a while.
  if (!plan.port) return
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    let response
    try {
      response = await request(`${plan.url}/api/trajectory/labels`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]), redirect: 'error',
      })
    } catch {
      await delay(400, undefined, { signal })
      continue
    }
    await response.body?.cancel()
    if (!response.ok) throw new Error(`Trajectory configuration check failed (HTTP ${response.status}).`)
    if (response.headers.get('X-Trajectory-Weights') !== (plan.synthetic ? 'synthetic' : 'configured')) {
      throw new Error('Trajectory service reported an unexpected model source.')
    }
    return
  }
  throw new Error('Trajectory service did not start within 180 seconds.')
}
