// Run the platform and the supplied SAN60 package without copying its runtime or BAG.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import net from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { createDemoControl } from './demo-control.mjs'
import { stopOwnedChildren } from './demo-processes.mjs'
import { trajectoryLaunch, waitForTrajectory } from './trajectory-launch.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packageRoot = path.resolve(process.env.SAN60_PACKAGE_ROOT || path.join(root, '..', 'SAN60', 'SAN60_Windows_Offline_20261019'))
const port = Number(process.env.SAN60_PORT || 8775)
const backendPort = Number(process.env.SERVER_PORT || 8081)
const frontendPort = Number(process.env.VITE_DEV_PORT || 5177)
if (!Number.isInteger(port) || port < 1024 || port > 65515) throw new Error('SAN60_PORT must be 1024–65515')
if (!Number.isInteger(backendPort) || backendPort < 1024 || backendPort > 65535) throw new Error('SERVER_PORT must be 1024–65535')
if (!Number.isInteger(frontendPort) || frontendPort < 1024 || frontendPort > 65535) throw new Error('VITE_DEV_PORT must be 1024–65535')
if (new Set([port, backendPort, frontendPort]).size !== 3) throw new Error('SAN60, backend and frontend ports must differ')
const serviceUrl = `http://127.0.0.1:${port}`
const python = path.join(packageRoot, 'runtime', 'python.exe')
const algorithmDir = path.join(root, 'algorithm-service')
const algorithmPython = path.join(algorithmDir, '.venv', 'Scripts', 'python.exe')
if (!fs.existsSync(python) || !fs.existsSync(path.join(packageRoot, 'launcher.py'))) throw new Error('Set SAN60_PACKAGE_ROOT to the fully extracted Windows package')
if (process.platform !== 'win32') throw new Error('The supplied portable runtime requires Windows x64')
const env = {
  ...process.env,
  SAN60_SERVICE_URL: serviceUrl,
  PYTHONIOENCODING: 'utf-8',
  SERVER_PORT: String(backendPort),
  COMMAND_DISPATCH_MODE: process.env.COMMAND_DISPATCH_MODE || 'browser-unity',
  ROS_GATEWAY_V1_ENABLED: process.env.ROS_GATEWAY_V1_ENABLED || 'false',
  VISUAL_SENSOR_WEBSOCKET_ENABLED: process.env.VISUAL_SENSOR_WEBSOCKET_ENABLED || 'false',
  VOICE_CONTROL_ENABLED: process.env.VOICE_CONTROL_ENABLED || 'true',
  APP_GIMBAL_CAMERA_STREAM_ENABLED: process.env.APP_GIMBAL_CAMERA_STREAM_ENABLED || 'false',
  ...(process.env.APP_ALGORITHM_PYTHON_COMMAND
    ? { APP_ALGORITHM_PYTHON_COMMAND: process.env.APP_ALGORITHM_PYTHON_COMMAND }
    : fs.existsSync(algorithmPython) ? { APP_ALGORITHM_PYTHON_COMMAND: algorithmPython } : {}),
  VITE_DEV_PORT: String(frontendPort),
  VITE_BACKEND_TARGET: process.env.VITE_BACKEND_TARGET || `http://127.0.0.1:${backendPort}`,
  VITE_VOICE_P1_PREPARATION: process.env.VITE_VOICE_P1_PREPARATION || 'true',
  VITE_VOICE_P1_BACKEND: process.env.VITE_VOICE_P1_BACKEND || 'true',
  VITE_VOICE_P1_MOCK: process.env.VITE_VOICE_P1_MOCK || 'false',
  VITE_VOICE_P0_MOCK: process.env.VITE_VOICE_P0_MOCK || 'false',
  VITE_VOICE_UNITY_PRESENTATION_V1: process.env.VITE_VOICE_UNITY_PRESENTATION_V1 || 'true',
  VITE_VOICE_ASR_ONLY: process.env.VITE_VOICE_ASR_ONLY || 'false',
}
const children = []
const shutdown = new AbortController()
let control
let stopping = false
function start(name, command, args, cwd = root) {
  shutdown.signal.throwIfAborted()
  const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(child)
  child.stdout.on('data', data => process.stdout.write(`[${name}] ${data}`))
  child.stderr.on('data', data => process.stderr.write(`[${name}] ${data}`))
  function failed(message, code = 1) {
    if (shutdown.signal.aborted) return
    console.error(`[${name}] ${message}`)
    if (name === 'trajectory') {
      console.error(`[trajectory] 如缺少依赖，请在项目根目录执行 & '${command.replaceAll("'", "''")}' -m pip install -r algorithm-service/requirements-trajectory.txt`)
    }
    void stop(code)
  }
  child.on('error', error => failed(error.message))
  child.on('exit', code => failed(`exited (${code})`, code || 1))
  return child
}
async function stop(code = 0) {
  if (stopping) return false
  stopping = true
  shutdown.abort()
  try {
    stopOwnedChildren(children)
  } catch (error) {
    console.error(error.message)
    for (const failure of error.errors ?? []) console.error(failure.message)
    stopping = false
    return false
  }
  try {
    await (await control)?.close()
  } catch (error) {
    console.error(`Control cleanup failed: ${error.message}`)
    code = 1
  }
  setTimeout(() => process.exit(code), 300)
}
process.on('SIGINT', () => stop()); process.on('SIGTERM', () => stop())
// An optional parent process can request the same cleanup without Windows' forceful child.kill().
process.on('message', message => { if (message === 'stop') stop() })
async function available(checkPort) {
  await new Promise((resolve, reject) => {
    const socket = net.createServer()
    socket.once('error', () => reject(new Error(`Port ${checkPort} is occupied; stop the previous service before starting this stack`)))
    socket.listen(checkPort, '127.0.0.1', () => socket.close(resolve))
  })
}
async function waitForPlatform() {
  const url = `http://127.0.0.1:${backendPort}/actuator/health`
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    shutdown.signal.throwIfAborted()
    try {
      const response = await fetch(url, {
        signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(2000)]),
        redirect: 'error',
      })
      if (response.ok && (await response.json()).status === 'UP') return
      await response.body?.cancel()
    } catch {
      // Spring may still be compiling or waiting for the database.
    }
    await delay(500, undefined, { signal: shutdown.signal })
  }
  throw new Error(`Backend health check timed out: ${url}`)
}
try {
  const trajectory = trajectoryLaunch(algorithmDir, process.env)
  // Spring proxies browser requests and passes this same URL on to the Python runner.
  env.TRAJECTORY_SERVICE_URL = trajectory.url
  const ports = [port, backendPort, frontendPort]
  const target = new URL(trajectory.url)
  if (['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) && ports.includes(Number(target.port))) {
    throw new Error(`Trajectory port ${target.port} conflicts with another platform port.`)
  }
  if (trajectory.port) ports.push(trajectory.port)
  for (const checkPort of ports) await available(checkPort)
  shutdown.signal.throwIfAborted()
  control = createDemoControl(root, () => stop()).catch(error => {
    console.warn(`Demo control unavailable. Use Ctrl+C in this window only. ${error.message}`)
  })
  if (await control) console.log('Stop from this window with Ctrl+C or use scripts/demo.ps1 -Action Stop.')
  start('san60', python, [path.join(packageRoot, 'launcher.py'), '--mode', 'manual', '--port', String(port), '--no-browser'], packageRoot)
  if (trajectory.port) {
    if (trajectory.synthetic) console.warn('[trajectory] *** 合成演示模式 (SYNTHETIC) · 使用合成轨迹和测试权重，首次启动可能需要几分钟。***')
    else console.log('[trajectory] 使用本机配置的模型和轨迹。')
    start('trajectory', env.APP_ALGORITHM_PYTHON_COMMAND || 'python.exe', trajectory.args, algorithmDir)
  } else {
    console.log('[trajectory] 使用 TRAJECTORY_SERVICE_URL 指定的已有服务，本次启动不会管理该进程。')
  }
  let online = false
  for (let attempt = 0; attempt < 40; attempt++) {
    try { const response = await fetch(`${serviceUrl}/api/state`, { signal: AbortSignal.timeout(1500) }); if (response.ok) { online = true; break } } catch { /* wait for engine startup */ }
    shutdown.signal.throwIfAborted()
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  if (!online) throw new Error('SAN60 did not start on the configured port')
  await waitForTrajectory(trajectory, shutdown.signal)
  start('backend', 'cmd.exe', ['/d', '/s', '/c', 'npm run dev:backend'])
  await waitForPlatform()
  start('frontend', 'cmd.exe', ['/d', '/s', '/c', 'npm --prefix frontend run dev -- --open'])
  console.log(`\nPlatform: http://127.0.0.1:${frontendPort}/`)
  console.log(`The SAN60 page is at http://127.0.0.1:${frontendPort}/situational-awareness.`)
  console.log(`Trajectory demo: http://127.0.0.1:${frontendPort}/?workspace=simulation&trajectory=1`)
  console.log('Local backend and voice defaults match the previous startup flow; explicit environment settings take precedence.')
  console.log('Ctrl+C stops only this script\'s child processes.\n')
} catch (error) {
  if (!shutdown.signal.aborted) {
    console.error(error.message)
    await stop(1)
  }
}
