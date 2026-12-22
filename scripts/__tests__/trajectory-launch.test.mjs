import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { trajectoryLaunch, waitForTrajectory } from '../trajectory-launch.mjs'

const dir = path.resolve('algorithm-service')
const template = {
  checkpoint: '../trajectory-local/model.pt', samples_csv: '../trajectory-local/samples.csv',
  local_labels: 'local_labels.json', preset_column: 'preset_id', preset_groups: [], csv_encoding: 'utf-8-sig',
}
function plan(env = {}, paths = [], config = template) {
  return trajectoryLaunch(dir, env, {
    readFileSync: () => '\uFEFF' + JSON.stringify(config),
    existsSync: filename => paths.some(file => path.resolve(dir, file) === filename),
  })
}

test('only the unconfigured template selects the explicit synthetic service', () => {
  const launch = plan()
  assert.equal(launch.synthetic, true)
  assert.equal(launch.url, 'http://127.0.0.1:8096')
  assert.deepEqual(launch.args, ['-u', '-m', 'tools.trajectory_server', '--port', '8096', '--synthetic'])
  const configured = plan({}, ['trajectory-local/model.pt', 'trajectory-local/samples.csv'])
  assert.equal(configured.synthetic, false)
  assert.ok(!configured.args.includes('--synthetic'))
})

test('partial datasets, edited config, or explicit paths never fall back to a test model', () => {
  for (const key of ['TRAJECTORY_CONFIG', 'TRAJECTORY_CHECKPOINT', 'TRAJECTORY_SAMPLES_CSV', 'TRAJECTORY_LOCAL_LABELS']) {
    assert.throws(() => plan({ [key]: 'custom' }), /fallback is disabled/)
  }
  for (const file of ['trajectory-local/model.pt', 'trajectory-local/samples.csv']) {
    assert.throws(() => plan({}, [file]), /fallback is disabled/)
  }
  assert.throws(() => plan({}, [], { ...template, preset_column: 'session' }), /fallback is disabled/)
  assert.throws(() => plan({}, [], {}), /requires checkpoint/)
})

test('uses model overrides relative to the selected configuration, just like the Python service', () => {
  const launch = plan({
    TRAJECTORY_CONFIG: 'custom/private.json', TRAJECTORY_CHECKPOINT: 'model.pt', TRAJECTORY_SAMPLES_CSV: 'data.csv',
  }, ['custom/model.pt', 'custom/data.csv'])
  assert.equal(launch.synthetic, false)
  assert.deepEqual(launch.args.slice(-2), ['--config', path.join(dir, 'custom/private.json')])
})

test('explicit service URL requires no local files, child, or readiness request', async () => {
  const remote = trajectoryLaunch(dir, { TRAJECTORY_SERVICE_URL: 'http://localhost:8119/' }, {})
  assert.deepEqual(remote, { url: 'http://localhost:8119' })
  await waitForTrajectory(remote, new AbortController().signal, () => assert.fail('must not probe external service'))
  for (const url of ['', 'http://host/path', 'http://user@host', 'file:///a', 'https://host?q=1']) {
    assert.throws(() => plan({ TRAJECTORY_SERVICE_URL: url }), /HTTP\(S\) origin/)
  }
})

test('local readiness checks model source and stops on a configuration error or cancellation', async () => {
  const controller = new AbortController()
  const check = request => waitForTrajectory(plan(), controller.signal, request)
  await check((url, options) => {
    assert.equal(url, 'http://127.0.0.1:8096/api/trajectory/labels')
    assert.equal(options.redirect, 'error')
    return new Response('{}', { headers: { 'X-Trajectory-Weights': 'synthetic' } })
  })
  await assert.rejects(check(() => new Response('{}', { status: 503 })), /HTTP 503/)
  await assert.rejects(check(() => new Response('{}', { headers: { 'X-Trajectory-Weights': 'configured' } })), /unexpected model source/)
  controller.abort()
  await assert.rejects(check(() => assert.fail('already stopped')), { name: 'AbortError' })
})
