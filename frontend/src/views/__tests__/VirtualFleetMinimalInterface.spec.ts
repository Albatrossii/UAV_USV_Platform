import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'

import VirtualFleetConfigView from '@/views/VirtualFleetConfigView.vue'
import ConsoleLayout from '@/components/layout/ConsoleLayout.vue'
import VoiceP0ControlPanel from '@/components/voice/VoiceP0ControlPanel.vue'
import CompactNodeViewBar from '@/components/monitoring/CompactNodeViewBar.vue'
import { simulationRuntime } from '@/composables/simulationRuntime'
import { appendExperimentEvent, appendExperimentFrame, archiveError } from '@/services/experimentArchive'
import { useAuthStore } from '@/stores/auth'
import { useUnityBridgeStore } from '@/stores/unityBridge'
import { confirmIntentResponse, controlAlgorithmRun, prepareAlgorithmRun, setSimulationPlaybackRate } from '@/api/algorithm'
import { routeLocationKey } from 'vue-router'
import { fetchRuntimeNodes } from '@/api/monitoring'
import type { AlgorithmRuntimeFrame } from '@/types/mission'

const { handleUnityPresentationMessage } = vi.hoisted(() => ({ handleUnityPresentationMessage: vi.fn() }))

vi.mock('@/components/layout/ConsoleLayout.vue', () => ({
  default: { props: { hideSidebar: Boolean }, template: '<main><slot /></main>' },
}))
vi.mock('@/components/layout/ConsoleNavigationRail.vue', () => ({
  default: {
    name: 'ConsoleNavigationRail',
    props: { collapsed: Boolean },
    emits: ['toggle'],
    template: '<nav data-test="navigation-rail"><button :aria-label="collapsed ? \'展开总控\' : \'收起总控\'" @click="$emit(\'toggle\')">总控</button></nav>',
  },
}))
vi.mock('@/components/voice/VoiceP0ControlPanel.vue', () => ({
  default: {
    props: { refined: Boolean, compact: Boolean, runtimeHint: Object, frame: Object, unitySession: Object },
    emits: ['presentation-message'],
    data: () => ({ draft: '' }),
    template: '<aside data-test="voice-control"><textarea v-model="draft" aria-label="语音指令草稿测试" /></aside>',
    methods: { handleUnityMessage: vi.fn(), handleUnityPresentationMessage },
  },
}))
vi.mock('@/components/monitoring/NodeCommunicationPanel.vue', () => ({
  default: {
    name: 'NodeCommunicationPanel',
    props: ['deviceCodes', 'selectedDevice', 'targets', 'targetSource', 'defaultOpen'],
    emits: ['select'],
    template: '<section data-test="node-communication-panel" />',
  },
}))
vi.mock('@/components/voice/ExperimentArchive.vue', () => ({
  default: { template: '<section data-test="experiment-archive">实验记录与回放</section>' },
}))
vi.mock('@/services/experimentArchive', async () => {
  const { ref } = await import('vue')
  return {
    archiveError: ref(''),
    appendExperimentFrame: vi.fn(),
    appendExperimentEvent: vi.fn(),
    listExperiments: vi.fn().mockResolvedValue([]),
  }
})
vi.mock('@/api/algorithm', () => ({
  confirmIntentResponse: vi.fn().mockResolvedValue({}),
  prepareAlgorithmRun: vi.fn().mockResolvedValue({}),
  setSimulationPlaybackRate: vi.fn().mockResolvedValue({}),
  controlAlgorithmRun: vi.fn(),
  fetchAlgorithmRunStatus: vi.fn().mockResolvedValue({ state: 'STOPPED', sequence: 0 }),
  fetchAlgorithmFrames: vi.fn().mockResolvedValue([]),
}))
vi.mock('@/api/trajectory', () => ({
  getLabels: vi.fn().mockResolvedValue({
    class_display_zh: { CLASS_08: '类别八' }, preset_display_zh: { PRESET_08: '样本八' }, stage_display_zh: {},
    ui_zh: { simulation_11: '11 类仿真', trajectory_mismatch: '请重新生成场景' },
  }),
}))
vi.mock('@/api/monitoring', () => ({ fetchRuntimeNodes: vi.fn().mockResolvedValue([]) }))

interface ViewSetup {
  state: { algorithm: string; uavCount: number; usvCount: number; uavSpeed: number; usvSpeed: number; runId: number; mission: string; sequence: number }
  currentAlgorithmFrame: AlgorithmRuntimeFrame | null
  initialScenarioPoses: Array<{ deviceCode: string; deviceType?: string; valid?: boolean }>
  plannedScenarioPoses: Array<{ deviceCode: string; deviceType?: string; valid?: boolean }>
  scenarioReadyRunId: number | null
  scenarioLoading: boolean
  unityReady: boolean
  algorithmPrepared: boolean
  buildAlgorithmPrepareConfig: (poses: []) => {
    enemyIntent?: { scenario: string; excludedSessionIds: string[] }
    forwardScout?: boolean
    threatCount: number
  }
  selectedDevice: string
  cameraMode: string
  leftPanelCollapsed: boolean
  applyAlgorithmFrame: (frame: AlgorithmRuntimeFrame) => Promise<void>
}

const wrappers: VueWrapper[] = []
const scenarioSelector = '.vf-scenario-config:not(.vf-voice-config)'

async function createView(embedded = false, trajectory = false) {
  const postToUnity = vi.fn().mockReturnValue('minimal-ui-test-request')
  simulationRuntime.panel.value = {
    postToUnity, postPresentationEnvelope: vi.fn().mockReturnValue(true),
    beginViewportTransition: vi.fn(), endViewportTransition: vi.fn(), syncViewport: vi.fn(), reload: vi.fn(),
  } as unknown as NonNullable<typeof simulationRuntime.panel.value>
  const wrapper = mount(VirtualFleetConfigView, {
    props: { embedded },
    global: {
      stubs: { RouterLink: { template: '<a><slot /></a>' } },
      provide: { [routeLocationKey as symbol]: { query: trajectory ? { workspace: 'simulation', trajectory: '1' } : {} } },
    },
  })
  wrappers.push(wrapper)
  await flushPromises()
  const setup = wrapper.vm.$.setupState as unknown as ViewSetup
  if (!trajectory) Object.assign(setup.state, { algorithm: 'GB_SFLA_CS', runId: 7001, mission: 'RUNNING', uavCount: 3, usvCount: 3, sequence: 0 })
  setup.scenarioReadyRunId = 7001
  await flushPromises()
  return { wrapper, setup, postToUnity }
}

function frame(sequence = 1, terminalStatus: AlgorithmRuntimeFrame['terminalStatus'] = null): AlgorithmRuntimeFrame {
  return {
    runId: 7001, sequence, timestamp: Date.now(), coordinateFrame: 'FLEET_LOCAL_ENU',
    algorithmCode: 'GB_SFLA_CS', phase: 'PURSUIT',
    agents: [], targets: [], route: [], obstacles: [], terminalStatus,
    metrics: { missionStage: 'PURSUIT', missionProgress: .25 },
  }
}

describe('VirtualFleetConfigView minimal simulation interface', () => {
  it('provides a top-level return button and Escape to leave the expanded view', async () => {
    const { wrapper, setup } = await createView()
    const originalRun = setup.state.runId
    vi.mocked(controlAlgorithmRun).mockClear()
    vi.mocked(prepareAlgorithmRun).mockClear()
    await wrapper.get('[aria-label="放大画面"]').trigger('click')
    expect(wrapper.get('.vf-stage-panel').classes()).toContain('expanded')
    const exit = document.querySelector<HTMLButtonElement>('.vf-exit-expanded')!
    expect(exit.textContent).toContain('返回原页面')
    expect(exit.parentElement).toBe(document.body)
    exit.click()
    await flushPromises()
    expect(wrapper.get('.vf-stage-panel').classes()).not.toContain('expanded')
    expect(document.querySelector('.vf-exit-expanded')).toBeNull()
    await wrapper.get('[aria-label="放大画面"]').trigger('click')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(wrapper.get('.vf-stage-panel').classes()).not.toContain('expanded')
    expect(setup.state.runId).toBe(originalRun)
    expect(controlAlgorithmRun).not.toHaveBeenCalled()
    expect(prepareAlgorithmRun).not.toHaveBeenCalled()
  })

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-11T09:00:00.000Z'))
    vi.clearAllMocks()
    vi.mocked(fetchRuntimeNodes).mockResolvedValue([])
    archiveError.value = ''
    sessionStorage.clear()
    setActivePinia(createPinia())
    useAuthStore().user = { username: 'admin', role: 'ADMIN' }
    simulationRuntime.recovering.value = false
  })

  afterEach(() => {
    for (const wrapper of wrappers.splice(0)) wrapper.unmount()
    simulationRuntime.panel.value = null
    simulationRuntime.events = null
    simulationRuntime.recovering.value = false
    archiveError.value = ''
    sessionStorage.clear()
    localStorage.removeItem('virtual-fleet.enemy-intent.v2:admin')
    localStorage.removeItem('virtual-fleet.enemy-intent.v2:admin:replay-history')
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('preserves configuration, Unity viewport, mission controls, and voice controls', async () => {
    const { wrapper } = await createView()
    expect(wrapper.getComponent(ConsoleLayout).props('hideSidebar')).toBe(true)
    expect(wrapper.findAll('.vf-config-drawer')).toHaveLength(1)
    expect(wrapper.find('.vf-inspector-drawer').exists()).toBe(false)
    expect(wrapper.find('.vf-config-drawer [data-test="navigation-rail"]').exists()).toBe(true)
    expect(wrapper.get('.vf-config-panel').attributes('aria-label')).toBe('任务控制台')
    expect(wrapper.get('.vf-config-panel').text()).toContain('场景与任务配置')
    expect(wrapper.get('.vf-config-panel').text()).toContain('生成场景')
    expect(wrapper.get('.vf-config-panel').findAll('input')).toHaveLength(4)
    expect(wrapper.find('.vf-config-panel [data-test="node-communication-panel"]').exists()).toBe(true)
    expect(wrapper.getComponent({ name: 'NodeCommunicationPanel' }).props('defaultOpen')).toBe(true)
    expect(wrapper.get('.vf-voice-config > summary .task-console-section-title').text()).toBe('语音与文本智能控制')
    expect(wrapper.find('.vf-voice-config > summary .task-console-section-arrow').exists()).toBe(true)
    const modules = wrapper.findAll(
      '.vf-config-panel .workspace-console-content > details, '
      + '.vf-config-panel .workspace-console-content > [data-test="node-communication-panel"]',
    )
    expect(modules.map(module => module.element)).toEqual([
      wrapper.get(scenarioSelector).element,
      wrapper.get('.vf-voice-config').element,
      wrapper.get('[data-test="node-communication-panel"]').element,
    ])
    expect((wrapper.get('.vf-voice-config').element as HTMLDetailsElement).open).toBe(false)
    expect((wrapper.get(scenarioSelector).element as HTMLDetailsElement).open).toBe(true)
    expect((wrapper.get('.vf-fleet-parameters').element as HTMLDetailsElement).open).toBe(false)
    expect(wrapper.find('[data-simulation-viewport]').exists()).toBe(true)
    expect(wrapper.findComponent(CompactNodeViewBar).exists()).toBe(true)
    for (const title of ['开始任务', '暂停任务', '停止任务']) {
      expect(wrapper.find(`button[title="${title}"]`).exists()).toBe(true)
    }
    expect(wrapper.findAll('[data-test="voice-control"]')).toHaveLength(1)
    expect(wrapper.find('.vf-voice-config [data-test="voice-control"]').exists()).toBe(true)
    expect(wrapper.getComponent(VoiceP0ControlPanel).props()).toMatchObject({ refined: true, compact: true })
    expect(wrapper.find('[aria-label="全局视角"]').exists()).toBe(true)
  })

  it('keeps the Unity viewport across preset formation stages', async () => {
    const { wrapper, setup } = await createView()
    setup.state.algorithm = 'ESCORT_GUARD'
    setup.unityReady = true
    setup.scenarioLoading = false
    const preset = (sequence: number, stageIndex: number) => {
      const sample = frame(sequence)
      sample.algorithmCode = 'ESCORT_GUARD'
      sample.metrics.enemyIntent = { enabled: true, model: 'double_99', rangeReplay: true,
        status: 'RECOGNIZED', stageIndex, responseActive: true }
      return sample
    }
    const viewport = wrapper.get('[data-simulation-viewport]').element
    for (const stage of [1, 2, 3]) {
      setup.currentAlgorithmFrame = preset(stage, stage)
      await flushPromises()
      expect(wrapper.get('[data-simulation-viewport]').element).toBe(viewport)
      expect(viewport.querySelector('svg')).toBeNull()
      expect(wrapper.find('[aria-label="俯视图"]').exists()).toBe(false)
      expect(wrapper.find('[aria-label="全局视角"]').exists()).toBe(true)
    }
  })

  it('preserves the original algorithm display names and protocol codes', async () => {
    const { wrapper } = await createView()
    expect(wrapper.get('option[value="ESCORT_GUARD"]').text()).toBe('智能粒球仿真护航')
    expect(wrapper.text()).not.toContain('护航版本')
    expect(wrapper.text()).not.toContain('原自适应护航')
    expect(wrapper.get('option[value="GB_SFLA_CS"]').text()).toBe('GB-SFLA-CS 协同围捕')
  })

  it('places the flight controls above the scenario card during escort standby', async () => {
    const { wrapper, setup } = await createView()
    expect(wrapper.find('.vf-flight-preparation').exists()).toBe(false)
    Object.assign(setup.state, { algorithm: 'ESCORT_GUARD', mission: 'STOPPED' })
    setup.currentAlgorithmFrame = {
      ...frame(),
      algorithmCode: 'ESCORT_GUARD',
      metrics: { startupState: 'standby' },
      agents: [{ code: 'UAV-001', type: 'UAV', x: 0, y: 0, z: 3, heading: 0, role: '', status: '' }],
    }
    await flushPromises()
    const preparation = wrapper.get('.vf-flight-preparation')
    expect(preparation.element).toBe(wrapper.get('.simulation-console-content').element.firstElementChild)
    expect(preparation.findAll('.vf-flight-row button')).toHaveLength(9)
    expect(preparation.get('.vf-flight-row').text()).toContain('高度 3.0 m')
    expect(preparation.find('button.primary').exists()).toBe(false)
    expect(wrapper.findAll('button[title="编队护航（H）"]')).toHaveLength(1)
    expect(wrapper.get('.vf-extended-modes .enemy-intent-panel').exists()).toBe(true)
  })

  it('generates a single-target forward scout scene and keeps the escort modes exclusive', async () => {
    const { wrapper, setup } = await createView()
    Object.assign(setup.state, { algorithm: 'ESCORT_GUARD', mission: 'STOPPED' })
    await flushPromises()
    const intent = wrapper.get('.enemy-intent-panel [role="switch"]')
    const scout = wrapper.get('.vf-forward-scout [role="switch"]')
    const count = wrapper.get<HTMLSelectElement>('.vf-target-configuration select')
    await intent.setValue(true)
    expect(count.element.value).toBe('2')
    expect(wrapper.find('.vf-scout-body').exists()).toBe(false)

    await scout.setValue(true)
    await flushPromises()
    expect((intent.element as HTMLInputElement).checked).toBe(false)
    expect(count.element.value).toBe('1')
    expect(count.element.disabled).toBe(true)
    expect(prepareAlgorithmRun).toHaveBeenCalledWith(expect.any(Number), 'ESCORT_GUARD', expect.objectContaining({
      forwardScout: true, threatCount: 1, protectedCount: 1, targetCount: 2, enemyIntent: undefined,
    }))
    expect(wrapper.get('.vf-scout-body').text()).toContain('生成场景后点击「前方探索」')
    expect(wrapper.get('button[title="单 UAV 前方探索"]').text()).toBe('前方探索')

    await intent.setValue(true)
    expect((scout.element as HTMLInputElement).checked).toBe(false)
    expect(count.element.value).toBe('2')
    expect(setup.buildAlgorithmPrepareConfig([]).forwardScout).toBeUndefined()
    expect(setup.buildAlgorithmPrepareConfig([]).enemyIntent).toBeDefined()
  })

  it('renders the scout assignments from runtime frames and binds the Unity target slot', async () => {
    const { wrapper, setup, postToUnity } = await createView()
    setup.state.algorithm = 'ESCORT_GUARD'
    setup.initialScenarioPoses = [
      { deviceCode: 'PROTECTED-001', deviceType: 'TARGET' },
      { deviceCode: 'TARGET-002', deviceType: 'TARGET' },
    ]
    const incoming = frame()
    incoming.algorithmCode = 'ESCORT_GUARD'
    incoming.targets = [
      { code: 'THREAT-001', type: 'THREAT_TARGET', x: -120, y: 0, z: 0, heading: 0, visible: true },
    ]
    incoming.metrics = { forwardScout: {
      enabled: true, state: 'TRACKING', uavCode: 'UAV-003', targetCode: 'THREAT-001', usvCode: 'USV-002',
    } }
    postToUnity.mockClear()
    await setup.applyAlgorithmFrame(incoming)
    await flushPromises()
    expect(wrapper.get('.vf-scout-runtime').text()).toContain('追击中')
    expect(wrapper.findAll('.vf-scout-tags b').map(tag => tag.text())).toEqual(['UAV-003', 'THREAT-001', 'USV-002'])
    expect(wrapper.get('.vf-scout-tags [title]').attributes('title')).toBe('Unity 画面编号 TARGET-002')
    expect(postToUnity).toHaveBeenCalledWith('applyPoseBatch', expect.objectContaining({
      targets: [expect.objectContaining({ deviceCode: 'TARGET-002', eastM: -480, northM: -285 })],
    }))
    expect(incoming.targets[0]?.code).toBe('THREAT-001')
  })

  it('keeps the enemy track chart directly below intent recognition in the task console', async () => {
    const { wrapper, setup } = await createView()
    setup.state.algorithm = 'ESCORT_GUARD'
    const incoming = frame()
    incoming.algorithmCode = 'ESCORT_GUARD'
    incoming.targets = [
      { code: 'THREAT-001', type: 'THREAT_TARGET', x: 8, y: 12, z: 0, heading: 0, visible: true },
    ]
    incoming.metrics = { enemyIntent: { enabled: true, status: 'OBSERVING', observedFrames: 12, windowLength: 32 } }
    setup.currentAlgorithmFrame = incoming
    await flushPromises()
    const modes = wrapper.get('.vf-config-panel .vf-extended-modes')
    const chart = modes.get('[aria-label="敌艇轨迹小图"]')
    expect(chart.element.previousElementSibling).toBe(modes.get('.enemy-intent-panel').element)
    expect(chart.element.nextElementSibling).toBe(modes.get('.vf-forward-scout').element)
    expect(chart.find('[data-track="THREAT-001"]').exists()).toBe(true)
    expect(chart.classes()).toContain('live')
    expect(document.querySelector('.vf-expanded-track-layer .intent-telemetry')).toBeNull()

    setup.state.mission = 'PAUSED'
    await flushPromises()
    expect(chart.classes()).not.toContain('live')
    expect(chart.text()).toContain('演示已暂停')
    expect(chart.find('[data-track="THREAT-001"]').exists()).toBe(true)

    await chart.get('header button').trigger('click')
    expect(chart.find('svg').exists()).toBe(false)
    await wrapper.get('[aria-label="放大画面"]').trigger('click')
    const floating = document.querySelector('.vf-expanded-track-layer [aria-label="敌艇轨迹与意图态势"]')
    expect(floating).toBe(chart.element)
    expect(floating?.querySelector('svg')?.getAttribute('aria-label')).toBe('正北朝上的敌艇轨迹平面图')
    expect(floating?.querySelector('[data-track="THREAT-001"]')).not.toBeNull()
    expect(modes.find('.intent-telemetry').exists()).toBe(false)

    document.querySelector<HTMLButtonElement>('.vf-exit-expanded')!.click()
    await flushPromises()
    expect(modes.get('[aria-label="敌艇轨迹小图"]').element).toBe(chart.element)
    expect(chart.find('svg').exists()).toBe(false)
    expect(document.querySelector('.vf-expanded-track-layer .intent-telemetry')).toBeNull()
    await chart.get('header button').trigger('click')
    expect(chart.find('[data-track="THREAT-001"]').exists()).toBe(true)

    await wrapper.setProps({ active: false })
    expect(wrapper.find('.intent-telemetry').exists()).toBe(false)
  })

  it('shows a scene preparation failure next to the scenario action in the task console', async () => {
    const { wrapper, setup } = await createView()
    Object.assign(setup.state, { algorithm: 'ESCORT_GUARD', mission: 'STOPPED' })
    setup.unityReady = true
    await flushPromises()
    await wrapper.get('.enemy-intent-panel [role="switch"]').setValue(true)
    vi.mocked(prepareAlgorithmRun).mockRejectedValueOnce(new Error('敌艇意图识别依赖未就绪'))

    await wrapper.get('.vf-actions .primary').trigger('click')
    await flushPromises()

    expect(wrapper.get('.vf-scenario-body .vf-error[role="status"]').text()).toContain('敌艇意图识别依赖未就绪')
    expect(wrapper.get('button[title="编队护航（H）"]').attributes('disabled')).toBeDefined()
    expect(controlAlgorithmRun).not.toHaveBeenCalled()
  })

  it.each(['ESCORT', 'GUARD', 'PURSUIT', 'CAPTURE'])('keeps actual command state %s without a synthetic timeline', async mode => {
    const { wrapper, setup } = await createView()
    setup.state.algorithm = 'ESCORT_GUARD'
    setup.currentAlgorithmFrame = {
      ...frame(), algorithmCode: 'ESCORT_GUARD', phase: '算法原生中文阶段',
      metrics: {
        algorithmCommandProfile: 'escort-20261027', algorithmMode: mode,
        captureComplete: mode === 'CAPTURE', deploymentState: 'COMPLETE',
        missionProgress: 1, taskProgress: 1, simulationElapsedSeconds: 1551,
        capturedThreatCount: 2,
      },
    }
    await flushPromises()
    const status = wrapper.get('.vf-live-strip').text()
    expect(status).toContain('算法原生中文阶段')
    expect(status).toContain('已捕获 2/')
    expect(status).not.toMatch(/综合进度|任务进度|仿真时长|%/)
    expect(wrapper.find('.vf-phase-stepper').exists()).toBe(false)
    expect(wrapper.find('.vf-command-bar').exists()).toBe(false)
    expect(setup.state.mission).toBe('RUNNING')
    expect(controlAlgorithmRun).not.toHaveBeenCalled()
  })

  it('shows trajectory tasks and progress beside the range controls in the existing status bar', async () => {
    const { wrapper, setup } = await createView()
    setup.state.algorithm = 'ESCORT_GUARD'
    const viewport = wrapper.get('[data-simulation-viewport]').element
    const recognized = { status: 'RECOGNIZED', class_id: 'CLASS_08', confidence: .9987 }
    const steps = [
      {
        intent: { status: 'WAITING', observedFrames: 0 },
        text: ['编队准备', '0/32 帧', '等待编队就位，完成后开始观测'],
      },
      {
        intent: { status: 'OBSERVING', observedFrames: 18 },
        text: ['轨迹观测', '18/32 帧', '正在观测两艇轨迹'],
      },
      {
        intent: { status: 'CLASSIFYING' },
        text: ['模型判别', '32/32 帧', '观测完成，正在识别意图'],
      },
      {
        intent: { ...recognized, stageIndex: 0, responseActive: false },
        text: ['识别完成', '0/3', '等待确认演示'],
      },
      {
        intent: { ...recognized, stageIndex: 2, responseActive: true, stageName: '协同围捕' },
        text: ['队形演示', '2/3', '正在演示 · 协同围捕'],
      },
      {
        mission: 'PAUSED',
        intent: { ...recognized, stageIndex: 2, responseActive: true, stageName: '协同围捕' },
        text: ['队形演示', '2/3', '演示已暂停 · 协同围捕'],
      },
      {
        intent: { ...recognized, class_id: 'CLASS_09', rangeReplay: true, stageIndex: 3,
          responseActive: true, responseComplete: false, finalFormationReady: false, stageName: '协同围捕' },
        text: ['队形演示', '3/3', '等待设备就位 · 部分设备位置受安全间距限制'],
      },
      {
        intent: { ...recognized, class_id: 'CLASS_09', rangeReplay: true, stageIndex: 3,
          responseActive: true, responseComplete: false, continuousDisplay: true, stageName: '协同围捕' },
        text: ['队形演示', '3/3', '持续演示 · 目标慢速运动'],
      },
      {
        intent: { ...recognized, stageIndex: 3, responseActive: true, responseComplete: true, stageName: '展示围捕结果' },
        text: ['队形演示已完成', '3/3', '展示围捕结果'],
      },
    ]

    for (const [index, step] of steps.entries()) {
      setup.state.mission = step.mission ?? 'RUNNING'
      setup.currentAlgorithmFrame = {
        ...frame(index + 1), algorithmCode: 'ESCORT_GUARD',
        metrics: {
          enemyIntent: {
            enabled: true, model: 'double_99', source: 'DATASET_REPLAY', mode: 'manual',
            observedFrames: 32, windowLength: 32, ...step.intent,
          },
        },
      }
      await flushPromises()

      const footer = wrapper.get('.vf-live-strip')
      const task = footer.get('.vf-trajectory-task')
      expect(task.findAll('strong').map(label => label.text())).toEqual(step.text)
      expect(footer.findAll('.vf-ring-legend input')).toHaveLength(2)
      expect(wrapper.get('[data-simulation-viewport]').element).toBe(viewport)
    }
  })

  it('uses the shared outer shell without adding or removing task-console content', async () => {
    const { wrapper, setup, postToUnity } = await createView(true)
    expect(wrapper.findComponent(ConsoleLayout).exists()).toBe(false)
    expect(wrapper.find('[data-test="navigation-rail"]').exists()).toBe(false)
    expect(wrapper.find('.vf-side-brand').exists()).toBe(false)
    expect(wrapper.find('.vf-app-header').exists()).toBe(false)
    expect(wrapper.findAll('.vf-config-panel')).toHaveLength(1)
    expect(wrapper.findAll('[data-test="voice-control"]')).toHaveLength(1)
    expect(wrapper.find('[data-test="node-communication-panel"]').exists()).toBe(true)
    expect(wrapper.findComponent(CompactNodeViewBar).exists()).toBe(true)
    expect(wrapper.find('[data-simulation-viewport]').exists()).toBe(true)
    expect(wrapper.findAll('.vf-scenario-body input')).toHaveLength(4)
    expect(wrapper.emitted('workspace-status')?.at(-1)?.[0]).toMatchObject({
      deviceCode: '未选择', statuses: [expect.objectContaining({ label: expect.stringContaining('独立仿真') })],
    })

    const mission = { ...setup.state }
    const voice = wrapper.getComponent(VoiceP0ControlPanel).vm
    const inputs = wrapper.findAll('.vf-scenario-body input').map(input => input.element)
    postToUnity.mockClear()
    vi.mocked(controlAlgorithmRun).mockClear()
    await wrapper.get('button[title="收起总控"]').trigger('click')
    expect(wrapper.get('.vf-config-panel').attributes('inert')).toBeDefined()
    await wrapper.get('button[aria-label="展开总控"]').trigger('click')
    expect(wrapper.getComponent(VoiceP0ControlPanel).vm).toBe(voice)
    expect(wrapper.findAll('.vf-scenario-body input').map(input => input.element)).toEqual(inputs)
    expect(setup.state).toEqual(mission)
    expect(controlAlgorithmRun).not.toHaveBeenCalled()
    expect(postToUnity).not.toHaveBeenCalled()
  })

  it('keeps entered parameters and input elements when folding the scenario or the whole sidebar', async () => {
    const { wrapper, setup } = await createView()
    await flushPromises()
    setup.state.mission = 'STOPPED'
    await flushPromises()
    await wrapper.get('.vf-fleet-parameters > summary').trigger('click')
    const inputs = wrapper.findAll('.vf-fleet-parameters input')
    const originalInputs = inputs.map(input => input.element)
    await wrapper.get('.vf-scenario-body select').setValue('ESCORT_GUARD')
    for (const [index, value] of [2, 1, 7.5, 2.5].entries()) await inputs[index]!.setValue(value)
    const details = wrapper.get(scenarioSelector).element as HTMLDetailsElement
    const summary = wrapper.get(`${scenarioSelector} > summary`)
    await summary.trigger('click')
    expect(details.open).toBe(false)
    expect(summary.text()).toContain('3 UAV · 3 USV')
    await wrapper.get('button[title="收起总控"]').trigger('click')
    expect(wrapper.get('.vf-config-drawer').classes()).toContain('collapsed')
    await wrapper.get('button[aria-label="展开总控"]').trigger('click')
    expect(details.open).toBe(false)
    await summary.trigger('click')
    expect(details.open).toBe(true)
    expect(wrapper.findAll('.vf-fleet-parameters input').map(input => input.element)).toEqual(originalInputs)
    expect(setup.state).toMatchObject({ algorithm: 'ESCORT_GUARD', uavCount: 3, usvCount: 3, uavSpeed: 7.5, usvSpeed: 2.5 })
  })

  it('folds voice and scenario modules independently without changing the running mission', async () => {
    const { wrapper, setup, postToUnity } = await createView()
    await wrapper.get('.vf-voice-config > summary').trigger('click')
    const voiceDetails = wrapper.get('.vf-voice-config').element as HTMLDetailsElement
    const scenarioDetails = wrapper.get(scenarioSelector).element as HTMLDetailsElement
    const monitoring = wrapper.getComponent({ name: 'NodeCommunicationPanel' }).vm
    const mission = { ...setup.state }
    postToUnity.mockClear()
    vi.mocked(controlAlgorithmRun).mockClear()

    await wrapper.get('.vf-voice-config > summary').trigger('click')
    expect(voiceDetails.open).toBe(false)
    expect(scenarioDetails.open).toBe(true)
    await wrapper.get(`${scenarioSelector} > summary`).trigger('click')
    expect(scenarioDetails.open).toBe(false)
    await wrapper.get('.vf-voice-config > summary').trigger('click')
    expect(voiceDetails.open).toBe(true)
    expect(scenarioDetails.open).toBe(false)
    expect(wrapper.getComponent({ name: 'NodeCommunicationPanel' }).vm).toBe(monitoring)
    expect(setup.state).toEqual(mission)
    expect(postToUnity).not.toHaveBeenCalled()
    expect(controlAlgorithmRun).not.toHaveBeenCalled()
  })

  it('keeps the voice instance, draft, runtime props, and message bindings while the whole console is folded', async () => {
    const { wrapper, setup, postToUnity } = await createView()
    await wrapper.get('.vf-voice-config > summary').trigger('click')
    const voice = wrapper.getComponent(VoiceP0ControlPanel)
    const voiceInstance = voice.vm
    const draft = voice.get('textarea')
    await draft.setValue('让 UAV-001 悬停')
    const mission = { ...setup.state }
    const panel = simulationRuntime.panel.value!
    postToUnity.mockClear()
    vi.mocked(controlAlgorithmRun).mockClear()

    await wrapper.get('[data-test="navigation-rail"] button').trigger('click')
    expect(wrapper.get('.vf-config-drawer').classes()).toContain('collapsed')
    expect(wrapper.get('.vf-config-panel').attributes()).toHaveProperty('inert')
    expect(wrapper.getComponent({ name: 'ConsoleNavigationRail' }).props('collapsed')).toBe(true)
    expect(wrapper.get('[data-test="navigation-rail"]').element.closest('[inert]')).toBeNull()
    expect(wrapper.getComponent(VoiceP0ControlPanel).vm).toBe(voiceInstance)
    expect(wrapper.get('[data-simulation-viewport]').exists()).toBe(true)
    expect(setup.state).toEqual(mission)
    expect(postToUnity).not.toHaveBeenCalled()
    expect(controlAlgorithmRun).not.toHaveBeenCalled()

    const sample = frame(3)
    setup.currentAlgorithmFrame = sample
    setup.state.sequence = sample.sequence
    await flushPromises()
    expect(voice.props('frame')).toEqual(sample)
    expect(voice.props('runtimeHint')).toMatchObject({ state: 'RUNNING', latestFrameSequence: 3 })
    expect(voice.props('unitySession')).toHaveProperty('connected')
    const ready = { type: 'PRESENTATION_READY', payload: { scenarioReady: true } }
    simulationRuntime.events!.message(ready)
    expect(handleUnityPresentationMessage).toHaveBeenCalledWith(ready)
    const hello = {
      type: 'PRESENTATION_HELLO', protocolVersion: 'unity.presentation.v1',
      runtimeRef: 'runtime-ref', runtimeGeneration: 'runtime-generation', bindingId: 'binding-id',
      unityInstanceId: 'unity-instance', sceneRevision: 1,
    }
    voice.vm.$emit('presentation-message', hello)
    expect(panel.postPresentationEnvelope).toHaveBeenCalledWith(hello)

    await wrapper.get('button[aria-label="展开总控"]').trigger('click')
    expect(wrapper.get('.vf-config-drawer').classes()).not.toContain('collapsed')
    expect(wrapper.get('.vf-config-panel').attributes()).not.toHaveProperty('inert')
    expect(wrapper.getComponent(VoiceP0ControlPanel).vm).toBe(voiceInstance)
    expect(voice.get('textarea').element).toBe(draft.element)
    expect((draft.element as HTMLTextAreaElement).value).toBe('让 UAV-001 悬停')
    expect(setup.state).toEqual({ ...mission, sequence: sample.sequence })
    expect(postToUnity).not.toHaveBeenCalled()
    expect(controlAlgorithmRun).not.toHaveBeenCalled()
  })

  it('settles Unity viewport resizing when a folded console emits no CSS transition event', async () => {
    const { wrapper } = await createView()
    const panel = simulationRuntime.panel.value!
    await wrapper.get('button[title="收起总控"]').trigger('click')
    expect(panel.beginViewportTransition).toHaveBeenCalledOnce()
    expect(wrapper.get('.vf-workbench').classes()).toContain('panel-transitioning')
    await vi.advanceTimersByTimeAsync(300)
    expect(panel.endViewportTransition).toHaveBeenCalledOnce()
    expect(wrapper.get('.vf-workbench').classes()).not.toContain('panel-transitioning')
  })

  it('requests Unity position tracking after collapsing and reopening without ResizeObserver support', async () => {
    vi.stubGlobal('ResizeObserver', undefined)
    const { wrapper, setup } = await createView()
    const collapsedStates: boolean[] = []
    const track = vi.fn(() => collapsedStates.push(setup.leftPanelCollapsed))
    window.addEventListener('unity-runtime-track', track)
    try {
      await wrapper.get('button[title="收起总控"]').trigger('click')
      expect(track).toHaveBeenCalledOnce()
      expect(collapsedStates).toEqual([true])
      await wrapper.get('button[aria-label="展开总控"]').trigger('click')
      expect(track).toHaveBeenCalledTimes(2)
      expect(collapsedStates).toEqual([true, false])
    } finally {
      window.removeEventListener('unity-runtime-track', track)
    }
  })

  it('tracks control drawer resizing only while active and disconnects its observer on unmount', async () => {
    const observers: Array<{ notify: () => void; observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = []
    vi.stubGlobal('ResizeObserver', class {
      observe = vi.fn()
      disconnect = vi.fn()
      constructor(notify: () => void) { observers.push({ notify, observe: this.observe, disconnect: this.disconnect }) }
    })
    const host = mount({
      components: { VirtualFleetConfigView },
      data: () => ({ visible: true }),
      template: '<KeepAlive><VirtualFleetConfigView v-if="visible" /></KeepAlive>',
    }, { global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } } })
    wrappers.push(host)
    await flushPromises()
    const originalViewId = host.getComponent(VirtualFleetConfigView).vm.$.uid
    const drawerObserver = observers.find(observer => observer.observe.mock.calls.some(
      ([element]) => element === host.get('.vf-config-drawer').element,
    ))!
    const { notify: notifyResize, observe, disconnect } = drawerObserver
    expect(observe).toHaveBeenCalledTimes(2)
    expect(observe).toHaveBeenCalledWith(host.get('.vf-main-column').element)

    const track = vi.fn()
    window.addEventListener('unity-runtime-track', track)
    try {
      notifyResize()
      expect(track).toHaveBeenCalledOnce()
      await host.setData({ visible: false })
      notifyResize()
      expect(track).toHaveBeenCalledOnce()
      expect(disconnect).not.toHaveBeenCalled()
      await host.setData({ visible: true })
      expect(host.getComponent(VirtualFleetConfigView).vm.$.uid).toBe(originalViewId)
      notifyResize()
      expect(track).toHaveBeenCalledTimes(2)
      expect(observe).toHaveBeenCalledTimes(2)

      host.unmount()
      wrappers.splice(wrappers.indexOf(host), 1)
      expect(disconnect).toHaveBeenCalledOnce()
    } finally {
      window.removeEventListener('unity-runtime-track', track)
    }
  })

  it('preserves control disabled conditions and resets the scene without resetting configuration', async () => {
    const { wrapper, setup, postToUnity } = await createView()
    await flushPromises()
    const inputs = wrapper.findAll('.vf-scenario-body input')
    expect(inputs.every(input => (input.element as HTMLInputElement).disabled)).toBe(true)
    expect((wrapper.get('.vf-scenario-body select').element as HTMLSelectElement).disabled).toBe(true)
    expect((wrapper.get('.vf-actions .primary').element as HTMLButtonElement).disabled).toBe(true)
    expect((wrapper.get('.vf-actions button:not(.primary)').element as HTMLButtonElement).disabled).toBe(true)
    setup.unityReady = true
    setup.algorithmPrepared = true
    Object.assign(setup.state, { algorithm: 'ESCORT_GUARD', uavCount: 2, usvCount: 1, uavSpeed: 6.5, usvSpeed: 2.2 })
    setup.initialScenarioPoses = [{ deviceCode: 'UAV-001', deviceType: 'UAV' }]
    setup.selectedDevice = 'UAV-001'
    await flushPromises()
    await wrapper.get('.vf-actions button:not(.primary)').trigger('click')
    await flushPromises()
    expect(controlAlgorithmRun).toHaveBeenCalledWith(7001, 'cancel')
    expect(postToUnity).toHaveBeenCalledWith('missionReset', expect.objectContaining({ runId: 7001 }))
    expect(simulationRuntime.panel.value?.reload).toHaveBeenCalledOnce()
    expect(setup.state).toMatchObject({ algorithm: 'ESCORT_GUARD', uavCount: 2, usvCount: 1, uavSpeed: 6.5, usvSpeed: 2.2, mission: 'STOPPED', sequence: 0 })
    expect(setup.initialScenarioPoses).toEqual([])
    expect(setup.selectedDevice).toBe('')
    expect(inputs.slice(0, 2).every(input => (input.element as HTMLInputElement).disabled)).toBe(true)
    expect(inputs.slice(2).every(input => !(input.element as HTMLInputElement).disabled)).toBe(true)
    setup.scenarioLoading = true
    await flushPromises()
    expect((wrapper.get('.vf-actions .primary').element as HTMLButtonElement).disabled).toBe(true)
  })

  it('uses configuration only before generation and keeps actual scene devices separate from targets', async () => {
    const { wrapper, setup } = await createView()
    await flushPromises()
    const panel = wrapper.getComponent({ name: 'NodeCommunicationPanel' })
    const compactNodes = wrapper.getComponent(CompactNodeViewBar)
    expect(panel.props('deviceCodes')).toEqual(['UAV-001', 'UAV-002', 'UAV-003', 'USV-001', 'USV-002', 'USV-003'])
    expect(compactNodes.props('rows').map((row: { code: string }) => row.code)).toEqual(panel.props('deviceCodes'))
    setup.state.uavCount = 1
    setup.state.usvCount = 2
    await flushPromises()
    expect(panel.props('deviceCodes')).toEqual(['UAV-001', 'USV-001', 'USV-002'])
    setup.plannedScenarioPoses = [{ deviceCode: 'UAV-003', deviceType: 'UAV' }]
    setup.initialScenarioPoses = [
      { deviceCode: 'UAV-002', deviceType: 'UAV' },
      { deviceCode: 'USV-001', deviceType: 'USV' },
      { deviceCode: 'USV-002', deviceType: 'USV', valid: false },
      { deviceCode: 'TARGET-001', deviceType: 'TARGET' },
      { deviceCode: 'UAV-099', deviceType: 'TARGET' },
    ]
    await flushPromises()
    expect(panel.props('deviceCodes')).toEqual(['UAV-002', 'USV-001'])
    expect(compactNodes.props('rows').map((row: { code: string }) => row.code)).toEqual(['UAV-002', 'USV-001'])
    expect(panel.props('targets')).toEqual([])
    const sample = frame()
    sample.targets = [
      { code: 'ESCORT-001', type: 'ESCORT_TARGET', state: 'GUARDING', x: 1, y: 2, z: 0, heading: 0, visible: true },
      { code: 'THREAT-001', type: 'THREAT_TARGET', state: 'CAPTURED', x: 3, y: 4, z: 0, heading: 0, visible: false },
      { code: 'THREAT-002', type: 'THREAT_TARGET', state: 'APPROACHING', x: 300, y: 4, z: 0, heading: 0, visible: false },
    ]
    setup.currentAlgorithmFrame = sample
    await flushPromises()
    expect(panel.props('targets')).toEqual([
      { id: 'ESCORT-001', label: '护航目标', state: 'GUARDING' },
      { id: 'THREAT-001', label: '敌船', state: 'CAPTURED' },
    ])
    expect(panel.props('targetSource')).toBe('算法仿真 · 当前场景')
    expect(panel.props('deviceCodes')).toEqual(['UAV-002', 'USV-001'])
    expect(compactNodes.props('rows').map((row: { code: string }) => row.code)).toEqual(['UAV-002', 'USV-001'])
  })

  it('selects a node without issuing a task or changing the camera', async () => {
    const { wrapper, setup, postToUnity } = await createView()
    const panel = wrapper.getComponent({ name: 'NodeCommunicationPanel' })
    setup.cameraMode = 'overview'
    postToUnity.mockClear()
    vi.mocked(controlAlgorithmRun).mockClear()
    panel.vm.$emit('select', 'USV-002')
    await flushPromises()
    expect(setup.selectedDevice).toBe('USV-002')
    expect(panel.props('selectedDevice')).toBe('USV-002')
    expect(setup.cameraMode).toBe('overview')
    expect(postToUnity).not.toHaveBeenCalled()
    expect(controlAlgorithmRun).not.toHaveBeenCalled()
    panel.vm.$emit('select', 'TARGET-001')
    await flushPromises()
    expect(setup.selectedDevice).toBe('USV-002')
  })

  it('does not render experiment archive, replay, or archive errors', async () => {
    const { wrapper } = await createView()
    archiveError.value = 'archive-disabled-sentinel'
    await flushPromises()
    expect(wrapper.find('[data-test="experiment-archive"]').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/实验记录|回放|archive-disabled-sentinel/)
  })

  it('does not reinterpret algorithm wireless metrics as measured node telemetry', async () => {
    const { wrapper, setup } = await createView()
    const sample = frame()
    sample.metrics.communicationLinks = {
      'UAV-001': { type: '5G', qualityPercent: 96, connectionState: 'ONLINE' },
      'USV-001': { type: 'SEMANTIC', bearer: '4G', qualityPercent: 72 },
    }
    setup.currentAlgorithmFrame = sample
    await flushPromises()
    expect(wrapper.text()).not.toMatch(/通信链路|语义通讯|4G|5G|质量|待上报|96%|72%/)
  })

  it('keeps one header connection status without a redundant badge over the scene', async () => {
    const { wrapper } = await createView()
    const bridge = useUnityBridgeStore()
    expect(wrapper.get('.vf-instance-status').text()).toContain('CONNECTING')
    expect(wrapper.find('.vf-unity-state').exists()).toBe(false)
    bridge.channels.VIRTUAL_FLEET.connected = true
    bridge.channels.VIRTUAL_FLEET.platformReady = true
    await flushPromises()
    expect(wrapper.get('.vf-instance-status').text()).toContain('ONLINE')
    expect(wrapper.find('.vf-unity-state').exists()).toBe(false)
    bridge.channels.VIRTUAL_FLEET.connected = false
    await flushPromises()
    expect(wrapper.get('.vf-instance-status').classes()).toContain('offline')
    expect(wrapper.find('.vf-unity-state').exists()).toBe(false)
  })

  it('continues applying live and terminal algorithm frames without writing experiment records', async () => {
    const { wrapper, setup, postToUnity } = await createView()
    const bridge = useUnityBridgeStore()
    bridge.channels.VIRTUAL_FLEET.connected = true
    bridge.channels.VIRTUAL_FLEET.platformReady = true
    await flushPromises()
    await setup.applyAlgorithmFrame(frame())
    await flushPromises()
    expect(setup.state.sequence).toBe(1)
    expect(setup.currentAlgorithmFrame?.sequence).toBe(1)
    expect(wrapper.get('.vf-live-strip').text()).toContain('协同追击')
    expect(postToUnity).toHaveBeenCalledWith('applyPoseBatch', expect.objectContaining({ runId: 7001 }))
    await setup.applyAlgorithmFrame(frame(2, 'COMPLETED'))
    await flushPromises()
    expect(setup.state.sequence).toBe(2)
    expect(setup.state.mission).toBe('COMPLETING')
    expect(appendExperimentFrame).not.toHaveBeenCalled()
  })

  it('changes playback on the existing run without preparing another scene', async () => {
    const { wrapper, setup } = await createView()
    const rate = wrapper.get('[aria-label="仿真演示速度"]')
    expect((rate.element as HTMLSelectElement).value).toBe('8')
    expect(rate.attributes('disabled')).toBeUndefined()
    setup.algorithmPrepared = true
    vi.mocked(prepareAlgorithmRun).mockClear()
    await rate.setValue('32')
    expect(setSimulationPlaybackRate).toHaveBeenCalledWith(setup.state.runId, 32)
    expect(prepareAlgorithmRun).not.toHaveBeenCalled()
    setup.state.mission = 'STOPPED'
    await flushPromises()
    expect(rate.attributes('disabled')).toBeUndefined()
    setup.currentAlgorithmFrame = frame(9)
    await flushPromises()
    expect(simulationRuntime.frame.value?.sequence).toBe(9)
    setup.currentAlgorithmFrame = null
    await flushPromises()
    expect(simulationRuntime.frame.value).toBeNull()
  })

  it('sends used random replay sessions and remembers the cycle after remounting', async () => {
    const initial = await createView()
    Object.assign(initial.setup.state, { algorithm: 'ESCORT_GUARD', mission: 'STOPPED' })
    await flushPromises()
    expect(initial.wrapper.get('.intent-badge').text()).toBe('11 类仿真')
    await initial.wrapper.get('.enemy-intent-panel input[type="checkbox"]').setValue(true)
    const first = frame(1)
    first.metrics.enemyIntent = { source: 'DATASET_REPLAY', scenario: 'random', sessionId: 'sample-a' }
    initial.setup.currentAlgorithmFrame = first
    await flushPromises()
    const second = frame(2)
    second.metrics.enemyIntent = { source: 'DATASET_REPLAY', scenario: 'random', sessionId: 'sample-b' }
    initial.setup.currentAlgorithmFrame = second
    await flushPromises()
    expect(initial.setup.buildAlgorithmPrepareConfig([]).enemyIntent).toMatchObject({
      scenario: 'random', excludedSessionIds: ['sample-a', 'sample-b'],
    })
    initial.wrapper.unmount()
    wrappers.splice(wrappers.indexOf(initial.wrapper), 1)
    sessionStorage.clear()
    const restored = await createView()
    Object.assign(restored.setup.state, { algorithm: 'ESCORT_GUARD', mission: 'STOPPED' })
    await flushPromises()
    expect(restored.setup.buildAlgorithmPrepareConfig([]).enemyIntent?.excludedSessionIds).toEqual(['sample-a', 'sample-b'])
  })

  it('sends imported CSV and JSON frames with the scene configuration and restores the preset on removal', async () => {
    const view = await createView()
    Object.assign(view.setup.state, { algorithm: 'ESCORT_GUARD', mission: 'STOPPED' })
    await flushPromises()
    await view.wrapper.get('.enemy-intent-panel input[type="checkbox"]').setValue(true)
    const frames = Array.from({ length: 32 }, (_, timestamp) => ({
      timestamp, boat_1_x: timestamp, boat_1_y: 1, boat_2_x: timestamp + 2, boat_2_y: 3,
      reference_x: 0, reference_y: 0,
    }))
    const headers = Object.keys(frames[0]!)
    const csv = [headers.join(','), ...frames.map(frame => Object.values(frame).join(','))].join('\r\n')
    const input = view.wrapper.get('input[type="file"]')
    for (const [name, content] of [['tracks.csv', csv], ['tracks.json', JSON.stringify(frames)]] as const) {
      const file = new File([content], name)
      Object.defineProperty(file, 'text', { value: async () => content })
      Object.defineProperty(input.element, 'files', { configurable: true, value: [file] })
      await input.trigger('change')
      await flushPromises()
      await view.wrapper.get('[aria-label="意图识别处置方式"]').setValue('automatic')
      expect(view.setup.buildAlgorithmPrepareConfig([]).enemyIntent).toMatchObject({
        mode: 'automatic', importedTrajectory: { fileName: name, frames },
      })
      expect(view.wrapper.text()).toContain(`${name} · 32 帧`)
    }

    const invalid = new File([], 'unsorted.json')
    Object.defineProperty(invalid, 'text', { value: async () => JSON.stringify([...frames].reverse()) })
    Object.defineProperty(input.element, 'files', { configurable: true, value: [invalid] })
    await input.trigger('change')
    await flushPromises()
    expect(view.wrapper.get('.enemy-intent-panel [role="alert"]').text()).toContain('timestamp 必须大于上一帧')
    expect(view.setup.buildAlgorithmPrepareConfig([]).enemyIntent).toMatchObject({
      importedTrajectory: { fileName: 'tracks.json', frames },
    })

    await view.wrapper.get('.trajectory-reset').trigger('click')
    expect(view.setup.buildAlgorithmPrepareConfig([]).enemyIntent?.importedTrajectory).toBeUndefined()
    expect(view.wrapper.get('[aria-label="预设轨迹选择"]').attributes('disabled')).toBeUndefined()
  })

  it('displays and records the imported response once after frame 32 without issuing a command', async () => {
    const { wrapper, setup, postToUnity } = await createView()
    setup.state.algorithm = 'ESCORT_GUARD'
    const replayFrame = (sequence: number, observedFrames: number, source = 'IMPORTED_REPLAY', replayEnded = false) => {
      const sample = frame(sequence)
      sample.algorithmCode = 'ESCORT_GUARD'
      sample.metrics.enemyIntent = {
        enabled: true, source, status: 'RECOGNIZED', observedFrames, windowLength: 32,
        replayEnded, replayedFrames: replayEnded ? 64 : observedFrames, totalReplayFrames: 64,
        intent: 'assembly', intentName: '集结', confidence: .9, mode: 'automatic', responseAction: 'escort',
      }
      return sample
    }

    await setup.applyAlgorithmFrame(replayFrame(1, 32, 'DATASET_REPLAY'))
    const observing = replayFrame(2, 31)
    Object.assign(observing.metrics.enemyIntent as object, { status: 'OBSERVING' })
    await setup.applyAlgorithmFrame(observing)
    await flushPromises()
    expect(wrapper.get('.vf-live-strip').text()).toContain('轨迹观测 31/32 帧')
    expect(wrapper.find('.vf-imported-replay').exists()).toBe(false)
    expect(appendExperimentEvent).not.toHaveBeenCalled()

    postToUnity.mockClear()
    await setup.applyAlgorithmFrame(replayFrame(3, 32))
    await setup.applyAlgorithmFrame(replayFrame(4, 32))
    await flushPromises()
    expect(appendExperimentEvent).toHaveBeenCalledTimes(2)
    expect(appendExperimentEvent).toHaveBeenNthCalledWith(1, 'admin', 7001, expect.objectContaining({
      id: 'imported-replay-recognized', at: expect.any(String),
      detail: { intent: '集结', observedFrames: 32, sequence: 3, frameTimestamp: expect.any(Number) },
    }))
    expect(appendExperimentEvent).toHaveBeenNthCalledWith(2, 'admin', 7001, expect.objectContaining({
      id: 'imported-replay-response', kind: '识别时的仿真处置状态', at: expect.any(String),
      detail: { intent: '集结', response: '自动处置 · 护航监视', observedFrames: 32, sequence: 3, frameTimestamp: expect.any(Number) },
    }))
    expect(wrapper.get('[data-test="experiment-archive"]').text()).toContain('实验记录')
    expect(controlAlgorithmRun).not.toHaveBeenCalled()
    expect(postToUnity.mock.calls.map(([type]) => type)).toEqual(['applyPoseBatch', 'applyPoseBatch'])

    const replayStatus = wrapper.get('.vf-live-strip .vf-imported-replay')
    expect(wrapper.get('[data-simulation-viewport]').element.contains(replayStatus.element)).toBe(false)
    expect(replayStatus.text()).toContain('自动处置 · 护航监视')
    expect(replayStatus.get('.vf-imported-replay-progress').text()).toContain('32/64 帧')
    expect(replayStatus.text()).not.toContain('轨迹回放已结束')

    setup.currentAlgorithmFrame = replayFrame(5, 32, 'IMPORTED_REPLAY', true)
    await flushPromises()
    expect(replayStatus.text()).toContain('轨迹回放已结束')
    expect(replayStatus.get('.vf-imported-replay-progress').text()).toContain('64/64 帧')
    expect(appendExperimentEvent).toHaveBeenLastCalledWith('admin', 7001, expect.objectContaining({
      id: 'imported-replay-complete', kind: '外部轨迹回放结束', at: expect.any(String),
      detail: { replayedFrames: 64, sequence: 5, frameTimestamp: expect.any(Number) },
    }))
    setup.currentAlgorithmFrame = replayFrame(6, 32, 'IMPORTED_REPLAY', true)
    expect(appendExperimentEvent).toHaveBeenCalledTimes(3)
    setup.currentAlgorithmFrame = null
    await flushPromises()
    expect(wrapper.find('.vf-imported-replay').exists()).toBe(false)
  })

  it('remembers the chosen intent sample without depending on a recoverable algorithm frame', async () => {
    const initial = await createView()
    Object.assign(initial.setup.state, { algorithm: 'ESCORT_GUARD', mission: 'STOPPED' })
    await flushPromises()
    await initial.wrapper.get('.enemy-intent-panel input[type="checkbox"]').setValue(true)
    await initial.wrapper.get('[aria-label="预设轨迹选择"]').setValue('PRESET_11')
    initial.wrapper.unmount()
    wrappers.splice(wrappers.indexOf(initial.wrapper), 1)
    sessionStorage.clear()

    const restored = await createView()
    Object.assign(restored.setup.state, { algorithm: 'ESCORT_GUARD', mission: 'STOPPED' })
    await flushPromises()
    expect((restored.wrapper.get('.enemy-intent-panel input[type="checkbox"]').element as HTMLInputElement).checked).toBe(true)
    expect((restored.wrapper.get('[aria-label="预设轨迹选择"]').element as HTMLSelectElement).value).toBe('PRESET_11')
  })

  it('opens the main 11-class simulation from the deep link without starting a mission', async () => {
    const { wrapper, setup } = await createView(false, true)
    expect(setup.state.algorithm).toBe('ESCORT_GUARD')
    expect(setup.buildAlgorithmPrepareConfig([]).enemyIntent).toMatchObject({
      enabled: true, model: 'double_99', mode: 'automatic', trajectorySource: 'preset', scenario: 'PRESET_01',
    })
    expect(wrapper.get('option[value="PRESET_08"]').text()).toBe('样本八')
    expect(controlAlgorithmRun).not.toHaveBeenCalled()
  })

  it('uses the larger decorative reference circles only for the strike preset', async () => {
    const { wrapper, setup } = await createView(false, true)
    const preset = wrapper.get('[aria-label="预设轨迹选择"]')
    expect(setup.buildAlgorithmPrepareConfig([]).enemyIntent).toMatchObject({
      referenceRings: { outerM: 168, innerM: 32 },
    })
    await preset.setValue('PRESET_09')
    expect(setup.buildAlgorithmPrepareConfig([]).enemyIntent).toMatchObject({
      referenceRings: { outerM: 180, innerM: 90 },
    })
    await preset.setValue('PRESET_08')
    expect(setup.buildAlgorithmPrepareConfig([]).enemyIntent).toMatchObject({
      referenceRings: { outerM: 168, innerM: 32 },
    })
  })

  it('displays the original preset reference circle in Unity', async () => {
    const { wrapper, setup, postToUnity } = await createView(false, true)
    await wrapper.get('[aria-label="预设轨迹选择"]').setValue('PRESET_09')
    setup.state.runId = 7001
    setup.scenarioReadyRunId = 7001
    setup.scenarioLoading = false
    setup.unityReady = true
    const sample = frame(1)
    sample.algorithmCode = 'ESCORT_GUARD'
    sample.metrics.enemyIntent = { enabled: true, model: 'double_99', rangeReplay: true,
      status: 'WAITING', scenario: 'PRESET_09', referenceRings: { outerM: 180, innerM: 90 } }
    setup.currentAlgorithmFrame = sample
    await flushPromises()
    expect(postToUnity).toHaveBeenCalledWith('referenceRings', expect.objectContaining({ outerM: 180, innerM: 90 }))
    expect((wrapper.get('.vf-ring-legend .outer input').element as HTMLInputElement).value).toBe('180')
    expect(setup.buildAlgorithmPrepareConfig([]).enemyIntent).toMatchObject({
      referenceRings: { outerM: 180, innerM: 90 },
    })
  })

  it('requires regeneration after switching source and confirms the current predicted response only once', async () => {
    const { wrapper, setup } = await createView(false, true)
    setup.unityReady = true
    const sample = frame(1)
    sample.algorithmCode = 'ESCORT_GUARD'
    sample.metrics.enemyIntent = {
      enabled: true, status: 'WAITING', mode: 'automatic', scenario: 'PRESET_01',
      model: 'double_99', source: 'DATASET_REPLAY', trajectorySource: 'preset',
    }
    setup.currentAlgorithmFrame = sample
    await flushPromises()
    const start = wrapper.get<HTMLButtonElement>('button[title="编队护航（H）"]')
    expect(start.element.disabled).toBe(false)
    await wrapper.get('[aria-label="预设轨迹选择"]').setValue('PRESET_08')
    expect(start.element.disabled).toBe(true)
    await wrapper.get('[aria-label="意图识别处置方式"]').setValue('manual')
    await wrapper.get('input[value="sensor"]').setValue()
    expect(setup.buildAlgorithmPrepareConfig([]).enemyIntent).toMatchObject({
      enabled: true, model: 'double_99', mode: 'manual', trajectorySource: 'sensor', scenario: 'PRESET_08',
    })
    setup.state.mission = 'RUNNING'
    setup.currentAlgorithmFrame = {
      ...sample, sequence: 2, metrics: { enemyIntent: {
        enabled: true, status: 'RECOGNIZED', mode: 'manual', scenario: 'PRESET_08',
        model: 'double_99', source: 'SIMULATED_SENSOR', trajectorySource: 'sensor',
        class_id: 'CLASS_08', confidence: .87, responseAction: 'converge', responseActive: false,
      } },
    }
    await flushPromises()
    expect(confirmIntentResponse).not.toHaveBeenCalled()
    await wrapper.get('.confirm-response').trigger('click')
    await wrapper.get('.confirm-response').trigger('click')
    expect(confirmIntentResponse).toHaveBeenCalledExactlyOnceWith(7001)
  })

  it('keeps an active imported run on deep link refresh and permits manual confirmation without reupload', async () => {
    const sample = frame(42)
    sample.algorithmCode = 'ESCORT_GUARD'
    sample.metrics.enemyIntent = {
      enabled: true, model: 'double_99', source: 'IMPORTED_REPLAY', fileName: 'pair.csv',
      trajectorySource: 'preset', scenario: 'PRESET_04', status: 'RECOGNIZED', mode: 'manual',
      class_id: 'CLASS_08', confidence: .87, responseAction: 'converge', responseActive: false,
      observedFrames: 32, windowLength: 32, replayEnded: true,
    }
    sessionStorage.setItem('virtual-fleet.runtime-recovery.v1:admin', JSON.stringify({
      version: 1, userScope: 'admin', savedAt: new Date().toISOString(),
      state: { algorithm: sample.algorithmCode, runId: 7001, mission: 'RUNNING',
        uavCount: 3, usvCount: 3, uavSpeed: 5, usvSpeed: 3, sequence: 42 },
      savedScenario: { runId: 7001 }, currentAlgorithmFrame: sample,
      initialScenarioPoses: [], plannedScenarioPoses: [], cameraMode: 'overview',
    }))
    const { wrapper, setup } = await createView(false, true)
    const setEscortRanges = vi.fn()
    Object.assign(simulationRuntime.panel.value!, { setEscortRanges })
    useUnityBridgeStore().channels.VIRTUAL_FLEET.capabilities = ['escort-ranges']
    setup.unityReady = true
    await flushPromises()
    expect(setEscortRanges).toHaveBeenLastCalledWith(false)
    const ringToggle = wrapper.get('.vf-ring-toggle')
    const ringInput = wrapper.get('.vf-ring-legend .outer input')
    const send = simulationRuntime.panel.value!.postToUnity
    expect(ringToggle.attributes('aria-pressed')).toBe('true')
    await ringInput.setValue('200')
    expect(send).toHaveBeenCalledWith('referenceRings', expect.objectContaining({ outerM: 200, innerM: 32 }))
    await wrapper.get('.vf-ring-legend .inner button').trigger('click')
    expect(send).toHaveBeenCalledWith('referenceRings', expect.objectContaining({ inner: false, outer: true }))
    await ringToggle.trigger('click')
    expect(send).toHaveBeenCalledWith('referenceRings', expect.objectContaining({ enabled: false }))
    expect(ringInput.attributes('disabled')).toBeDefined()
    expect(wrapper.find('[aria-label="护航范围"]').exists()).toBe(false)
    expect(wrapper.get('.enemy-intent-result').text()).toContain('pair.csv')
    expect(prepareAlgorithmRun).not.toHaveBeenCalled()
    await wrapper.get('.confirm-response').trigger('click')
    expect(confirmIntentResponse).toHaveBeenCalledExactlyOnceWith(7001)
  })
})
