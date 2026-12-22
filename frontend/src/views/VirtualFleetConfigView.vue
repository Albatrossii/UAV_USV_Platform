<script setup lang="ts">
import { computed, inject, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, provide, reactive, ref, shallowRef, watch } from 'vue'
import { routeLocationKey } from 'vue-router'
import {
  AudioLines,
  ChevronRight,
  CircleStop,
  Eye,
  Globe2,
  CircleDashed,
  LayoutGrid,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RefreshCw,
  PlaneTakeoff,
} from '@lucide/vue'

import ConsoleLayout from '@/components/layout/ConsoleLayout.vue'
import ConsoleNavigationRail from '@/components/layout/ConsoleNavigationRail.vue'
import type { WorkspaceHeaderState } from '@/components/layout/workspaceHeader'
import TaskConsoleShell from '@/components/workspace/TaskConsoleShell.vue'
import NodeCommunicationPanel from '@/components/monitoring/NodeCommunicationPanel.vue'
import CompactNodeViewBar from '@/components/monitoring/CompactNodeViewBar.vue'
import CommandGroupSummary from '@/components/monitoring/CommandGroupSummary.vue'
import EnemyIntentPanel, { type EnemyIntentConfig } from '@/components/monitoring/EnemyIntentPanel.vue'
import EnemyIntentTelemetry from '@/components/monitoring/EnemyIntentTelemetry.vue'
import {
  appendEnemyTracks, emptyEnemyTracks, importedReplayStatus, intentClassName, intentDisplay, intentStageName,
  isIntentScenario, showsEnemyTracks,
} from '@/utils/enemyIntentPresentation'
import { getLabels, type Labels } from '@/api/trajectory'
import { nodeMonitoringKey, useNodeMonitoring } from '@/composables/useNodeMonitoring'
import { buildNodeCommunicationRows } from '@/utils/nodeCommunication'
import { ApiClientError } from '@/api/http'
import { interpretVoiceText } from '@/api/voiceIntelligence'
import { fetchVoiceContexts, createVoiceProposal, confirmVoiceProposal, fetchVoiceExecution } from '@/api/voiceControl'
import VoiceP0ControlPanel from '@/components/voice/VoiceP0ControlPanel.vue'
import ExperimentArchive from '@/components/voice/ExperimentArchive.vue'
import { appendExperimentEvent } from '@/services/experimentArchive'
import {
  simulationRuntime,
  enqueueTacticalNotices,
  acknowledgeTacticalFrame,
  resetTacticalNotices,
  type SimulationTacticalNotice,
} from '@/composables/simulationRuntime'
import {
  confirmIntentResponse,
  controlAlgorithmRun,
  fetchAlgorithmFrames,
  fetchAlgorithmRunStatus,
  prepareAlgorithmRun,
  setSimulationPlaybackRate,
} from '@/api/algorithm'
import { useAuthStore } from '@/stores/auth'
import { useUnityBridgeStore } from '@/stores/unityBridge'
import { useVoiceControlStore } from '@/stores/voiceControl'
import type { AlgorithmRuntimeFrame } from '@/types/mission'
import type { UnityPresentationOutgoing, VoiceMockRuntimeHint, VoiceRuntimeState } from '@/types/voiceControl'
import {
  adaptVirtualAlgorithmFrame,
  usesResponseOverview,
  type EnuOrigin,
  type VirtualPoseStateMap,
} from '@/utils/virtualAlgorithmFrameAdapter'
import {
  buildVirtualFleetGridLayout,
  type GridScenarioPose,
} from '@/utils/virtualFleetGridLayout'
import { deriveAdaptiveScenarioPlan } from '@/utils/adaptiveScenarioPlan'
import { createSingleDeviceCameraDirector } from '@/utils/singleDeviceCameraDirector'
import { buildReturnInfrastructure, moveTargetsTowardShore, placeFleetAtShore, TARGET_SHORE_DISTANCE_RATIO, toGlobalReturnInfrastructure } from '@/utils/virtualReturnInfrastructure'

type UnityMessage = {
  type: string
  requestId?: string
  timestamp?: number
  payload?: Record<string, unknown>
}

type ScenarioInitialPose = {
  deviceCode: string
  deviceType?: string
  eastM: number
  northM: number
  upM: number
  headingDeg: number
  speedMps?: number
  state?: string
  valid?: boolean
}

type TacticalEvent = SimulationTacticalNotice

const props = withDefaults(defineProps<{
  embedded?: boolean
  sharedShell?: boolean
  active?: boolean
}>(), { embedded: false, sharedShell: false, active: true })
const emit = defineEmits<{ 'workspace-status': [state: WorkspaceHeaderState] }>()

type VirtualFleetRecoverySnapshot = {
  version: 1
  userScope: string
  savedAt: string
  state: {
    algorithm: string
    uavCount: number
    usvCount: number
    uavSpeed: number
    usvSpeed: number
    mission: string
    runId: number
    sequence: number
  }
  savedScenario: Record<string, unknown>
  latestPoseBatch: Record<string, unknown> | null
  initialScenarioPoses: ScenarioInitialPose[]
  plannedScenarioPoses: GridScenarioPose[]
  currentAlgorithmFrame: AlgorithmRuntimeFrame | null
  selectedDevice: string
  cameraMode: string
  cameraFollowDevice?: string
  missionElapsedMs: number
}

const authStore = useAuthStore()
const runtimeRecoveryUser = authStore.user?.username ?? ''
const runtimeRecoveryKey = `virtual-fleet.runtime-recovery.v1:${runtimeRecoveryUser}`

function loadRuntimeRecovery(): VirtualFleetRecoverySnapshot | null {
  if (!runtimeRecoveryUser) return null
  try {
    const raw = sessionStorage.getItem(runtimeRecoveryKey)
    if (!raw) return null
    const snapshot = JSON.parse(raw) as VirtualFleetRecoverySnapshot
    // The retired synthetic port is not rendered anymore. Replaying its poses
    // would leave parked vehicles floating over empty water. Do not translate
    // an old running/final frame into a different physical scene or auto-start it.
    const returnLayouts = [
      snapshot.savedScenario?.returnInfrastructure,
      snapshot.latestPoseBatch?.returnInfrastructure,
      snapshot.currentAlgorithmFrame?.metrics?.returnInfrastructure,
    ]
    if (returnLayouts.some(layout => (layout as { version?: string } | null)?.version === 'fixed-shore-v1')) return null
    const active = ['RUNNING', 'PAUSED', 'COMPLETING', 'COMPLETED', 'STOPPED', 'FAILED', 'CANCELLED'].includes(snapshot.state?.mission)
    const fresh = Date.now() - Date.parse(snapshot.savedAt) < 12 * 60 * 60 * 1000
    return snapshot.version === 1
      && snapshot.userScope === runtimeRecoveryUser
      && active
      && fresh
      && Number.isSafeInteger(snapshot.state.runId)
      && snapshot.state.runId > 0
      && !!snapshot.savedScenario
      ? snapshot
      : null
  } catch {
    return null
  }
}

const route = inject(routeLocationKey, null)
const recovery = loadRuntimeRecovery()
const restoredIntentLocked = ['RUNNING', 'PAUSED', 'COMPLETING'].includes(recovery?.state.mission ?? '')
const openTrajectory = route?.query.workspace === 'simulation' && route.query.trajectory === '1' && !restoredIntentLocked
// A deep link may replace a stopped preview, never a running simulation.
const restoredRuntime = openTrajectory ? null : recovery

const unityPanel = simulationRuntime.panel
const recoveringScene = simulationRuntime.recovering
let savedScenario: Record<string, unknown> | null = restoredRuntime?.savedScenario ?? null
let latestPoseBatch: Record<string, unknown> | null = restoredRuntime?.latestPoseBatch ?? null
let recoveryTimer: number | undefined
let scenarioAckTimer: number | undefined
let recoveryPoseSequence: number | null = null
let restoredCamera = { mode: 'overview', deviceCode: '' }
const unityReady = ref(false)
const unityBridge = useUnityBridgeStore()
// The iframe outlives this view. Rehydrate readiness from its validated channel
// instead of requiring a second one-shot unityReady event after a view remount.
// This only updates availability: never replay initialization or mission actions.
watch(
  () => unityBridge.channels.VIRTUAL_FLEET.connected
    && unityBridge.channels.VIRTUAL_FLEET.platformReady,
  ready => { unityReady.value = ready },
  { immediate: true },
)
const selectedDevice = ref(restoredRuntime?.selectedDevice ?? '')
const cameraMode = ref(restoredRuntime?.cameraMode ?? 'overview')
// Selection in the network list is inspection only; it must not claim that
// Unity followed that node until an actual camera request/ack changes target.
const cameraFollowDevice = ref(restoredRuntime?.cameraFollowDevice ??
  (cameraMode.value === 'device-follow' ? selectedDevice.value : ''))
const cameraViewActive = ref(true)
const commandFocusActive = ref(false)
const automaticCameraRequests = new Set<string>()
const issuedCameraRequests = new Set<string>()
const cameraFeedback = ref('')
let latestCameraRequestId = ''
let cameraInteractionRevision = 0
let initialCameraTimer: number | undefined
let confirmedCamera = { mode: cameraMode.value, deviceCode: cameraFollowDevice.value || selectedDevice.value }
let commandReturnCamera: { mode: string; deviceCode: string; followDevice: string } | null = null
const scenarioReadyRunId = ref<number | null>(null)
const scenarioLoading = ref(false)
const algorithmPrepared = ref(restoredRuntime !== null)
// A local preview ID is not evidence that the backend registered a runtime.
// Retain known identity after stop/completion so its receipt remains inspectable.
const registeredVoiceRunId = ref<number | null>(restoredRuntime?.state.runId ?? null)
const algorithmPrepareError = ref('')
const algorithmPreparing = ref(false)
const missionStarting = ref(false)
const missionActionMessage = ref('')
const sceneSetupError = ref('')
const webglExpanded = ref(false)
const expandedTrackLayer = ref<HTMLDivElement | null>(null)
const expandButton = ref<HTMLButtonElement | null>(null)
const leftPanelCollapsed = ref(false)
const panelTransitioning = ref(false)
let panelTransitionTimer: number | undefined
const controlDrawer = ref<HTMLElement | null>(null)
const simulationMain = ref<HTMLElement | null>(null)
const simulationAvailableHeight = ref(700)
let controlDrawerObserver: ResizeObserver | null = null
const nodeMonitor = useNodeMonitoring()
provide(nodeMonitoringKey, nodeMonitor)
const logEntries = ref<string[]>([])
const voiceControlPanel = ref<InstanceType<typeof VoiceP0ControlPanel> | null>(null)
const voiceControlStore = useVoiceControlStore()
const presentationUnityInstanceId = ref(crypto.randomUUID().toLowerCase())
const presentationSceneRevision = ref(0)
const currentAlgorithmFrame = ref<AlgorithmRuntimeFrame | null>(restoredRuntime?.currentAlgorithmFrame ?? null)
const frameConnectionError = ref('')
const frameFailures = ref(0)
let nextFramePollAt = 0
const tacticalHistory = simulationRuntime.tacticalHistory
const consumedTacticalEventIds = new Set<string>()
const initialScenarioPoses = ref<ScenarioInitialPose[]>(restoredRuntime?.initialScenarioPoses ?? [])
const plannedScenarioPoses = ref<GridScenarioPose[]>(restoredRuntime?.plannedScenarioPoses ?? [])
const sceneLocked = computed(() => (
  state.mission === 'RUNNING'
  || state.mission === 'PAUSED'
))
const commandTargetCount = ref(restoredRuntime?.currentAlgorithmFrame?.metrics?.threatCount === 1 ? 1 : 2)
const restoredForwardScout = restoredRuntime?.currentAlgorithmFrame?.metrics?.forwardScout as ForwardScoutMetrics | undefined
const forwardScoutEnabled = ref(restoredForwardScout?.enabled === true)
const restoredEnemyIntent = restoredRuntime?.currentAlgorithmFrame?.metrics?.enemyIntent as Record<string, unknown> | undefined
// File contents stay out of browser storage. A live recovered run already owns its input.
const restoredImportRunId = restoredIntentLocked && restoredEnemyIntent?.source === 'IMPORTED_REPLAY'
  ? restoredRuntime?.state.runId : undefined
const intentPreferenceKey = `virtual-fleet.enemy-intent.v2:${runtimeRecoveryUser}`
function loadIntentPreference(): EnemyIntentConfig | null {
  if (!runtimeRecoveryUser) return null
  try {
    const raw = localStorage.getItem(intentPreferenceKey)
    if (!raw) return null
    const stored = JSON.parse(raw) as Partial<EnemyIntentConfig> | null
    if (!stored || typeof stored.enabled !== 'boolean'
      || (stored.mode !== 'automatic' && stored.mode !== 'manual')
      || !isIntentScenario(stored.scenario)
      || (stored.trajectorySource !== 'preset' && stored.trajectorySource !== 'sensor')) return null
    return { enabled: stored.enabled, mode: stored.mode, scenario: stored.scenario, trajectorySource: stored.trajectorySource }
  } catch {
    return null
  }
}
const enemyIntentConfig = ref<EnemyIntentConfig>(openTrajectory
  ? { enabled: true, mode: 'automatic', scenario: 'PRESET_01', trajectorySource: 'preset' }
  : (restoredIntentLocked ? null : loadIntentPreference()) ?? {
  enabled: restoredEnemyIntent?.enabled === true,
  mode: restoredEnemyIntent?.mode === 'automatic' ? 'automatic' : 'manual',
  scenario: isIntentScenario(restoredEnemyIntent?.scenario) ? restoredEnemyIntent.scenario : 'random',
  trajectorySource: restoredEnemyIntent?.trajectorySource === 'sensor' ? 'sensor' : 'preset',
})
const intentPanel = ref<HTMLElement>()
const intentLabels = shallowRef<Labels>()
const labelsFailed = ref(false)
const intentUi = (key: string) => intentDisplay(intentLabels.value, 'ui_zh', key)
const importingEnemyTrajectory = ref(false)
const sceneImportedTrajectory = shallowRef<EnemyIntentConfig['importedTrajectory']>()
const selectedEnemyTrajectory = computed(() => isEscortAlgorithm.value && enemyIntentConfig.value.enabled
  && enemyIntentConfig.value.trajectorySource !== 'sensor'
  ? enemyIntentConfig.value.importedTrajectory : undefined)

function matchesIntentConfig(frame: AlgorithmRuntimeFrame) {
  const config = enemyIntentConfig.value
  const intent = frame.metrics.enemyIntent as Record<string, unknown> | undefined
  if (!config.enabled) return !intent?.enabled
  const imported = selectedEnemyTrajectory.value || (frame.runId === restoredImportRunId && sceneLocked.value)
  const source = config.trajectorySource === 'sensor' ? 'SIMULATED_SENSOR' :
    imported ? 'IMPORTED_REPLAY' : 'DATASET_REPLAY'
  return intent?.enabled === true && intent.model === 'double_99' && intent.source === source
    && intent.mode === config.mode && intent.scenario === config.scenario
    && intent.trajectorySource === config.trajectorySource
}

const enemyTrajectoryNeedsReload = computed(() => {
  if (!isEscortAlgorithm.value) return false
  if (selectedEnemyTrajectory.value !== sceneImportedTrajectory.value) return true
  const frame = currentAlgorithmFrame.value
  return !!frame && frame.runId === state.runId && !matchesIntentConfig(frame)
})
const enemyTrajectoryStartBlock = computed(() => {
  if (importingEnemyTrajectory.value) return '正在读取轨迹文件，请稍候。'
  if (enemyTrajectoryNeedsReload.value) return intentUi('trajectory_mismatch')
  return ''
})
if (forwardScoutEnabled.value) {
  enemyIntentConfig.value = { ...enemyIntentConfig.value, enabled: false }
  commandTargetCount.value = 1
}
const replayHistoryKey = `${intentPreferenceKey}:replay-history`
const replaySessionHistory = ref<string[]>((() => {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(replayHistoryKey) ?? '[]')
    return Array.isArray(saved) && saved.every(id => typeof id === 'string') ? [...new Set(saved)].slice(-11) : []
  } catch { return [] }
})())
watch(() => currentAlgorithmFrame.value?.metrics.enemyIntent, value => {
  const sample = value as Record<string, unknown> | undefined
  if (sample?.source !== 'DATASET_REPLAY' || sample.scenario !== 'random' || typeof sample.sessionId !== 'string') return
  const used = replaySessionHistory.value
  if (used[used.length - 1] === sample.sessionId) return
  replaySessionHistory.value = used.includes(sample.sessionId) ? [sample.sessionId] : [...used, sample.sessionId].slice(-11)
  try { localStorage.setItem(replayHistoryKey, JSON.stringify(replaySessionHistory.value)) } catch { /* best-effort */ }
}, { immediate: true, flush: 'sync' })
watch(enemyIntentConfig, ({ enabled, mode, scenario, trajectorySource }) => {
  if (!runtimeRecoveryUser || authStore.user?.username !== runtimeRecoveryUser) return
  try { localStorage.setItem(intentPreferenceKey, JSON.stringify({ enabled, mode, scenario, trajectorySource })) } catch { /* best-effort */ }
}, { flush: 'sync' })
watch(() => enemyIntentConfig.value.enabled, enabled => {
  if (!enabled) return
  forwardScoutEnabled.value = false
  commandTargetCount.value = 2
}, { flush: 'sync' })
watch(forwardScoutEnabled, enabled => {
  if (!enabled) return
  enemyIntentConfig.value = { ...enemyIntentConfig.value, enabled: false }
  commandTargetCount.value = 1
}, { flush: 'sync' })
const scenarioPlan = computed(() => {
  const plan = deriveAdaptiveScenarioPlan(state.uavCount, state.usvCount)
  return isEscortAlgorithm.value
    ? { ...plan, protectedCount: 1, threatCount: commandTargetCount.value, targetCount: commandTargetCount.value + 1, simultaneousThreats: commandTargetCount.value } : plan
})
const returnInfrastructure = computed(() => buildReturnInfrastructure({
  uavCount: state.uavCount, usvCount: state.usvCount, worldHeight: scenarioPlan.value.worldHeight,
  fleetOrigin: fleetOriginEnu,
}))
const isCaptureAlgorithm = computed(() => state.algorithm.startsWith('GB_SFLA_CS'))
const isEscortAlgorithm = computed(() => state.algorithm.startsWith('ESCORT_GUARD'))
const forwardScoutActive = computed(() => isEscortAlgorithm.value && forwardScoutEnabled.value)
const isSingleDeviceAlgorithm = computed(() => isCaptureAlgorithm.value || isEscortAlgorithm.value)
// Preserve the identity of an already running legacy session while displaying two choices.
const algorithmSelection = computed({
  get: () => state.algorithm.replace(/_SINGLE_DEVICE$/, ''),
  set: (value: string) => {
    state.algorithm = value
    if (value.startsWith('ESCORT_GUARD')) state.uavCount = state.usvCount = 3
  },
})
const configuredTargetCount = computed(() => (
  isCaptureAlgorithm.value
    ? scenarioPlan.value.threatCount
    : scenarioPlan.value.targetCount
))
const stageCompositionLabel = computed(() => isCaptureAlgorithm.value
  ? `${state.uavCount} UAV · ${state.usvCount} USV · ${scenarioPlan.value.threatCount} 敌船`
  : `${state.uavCount} UAV · ${state.usvCount} USV · ${scenarioPlan.value.protectedCount} 护航目标 · ${scenarioPlan.value.threatCount} 敌船`)
const departurePhase = computed(() => {
  const deployment = String(currentAlgorithmFrame.value?.metrics?.deploymentState ?? '')
  if (deployment === 'PARKED' || deployment === 'DEPLOYING') return deployment
  if (!currentAlgorithmFrame.value && state.sequence === 0
    && initialScenarioPoses.value.some(pose => pose.state === 'PARKED')) return 'PARKED'
  return ''
})
// missionStage describes the inner threat response, which can still be
// GUARDING while the physical guard pair is en route from the shore.
const escortAssemblyPending = computed(() => isEscortAlgorithm.value
  && !currentAlgorithmFrame.value?.terminalStatus
  && (currentAlgorithmFrame.value?.phase === 'ASSEMBLING_ESCORT'
    || currentAlgorithmFrame.value?.metrics?.escortAssemblyState === 'ASSEMBLING'))
const algorithmMissionPhase = computed(() => String(
  departurePhase.value
  || (escortAssemblyPending.value ? 'ASSEMBLING_ESCORT' : '')
  || currentAlgorithmFrame.value?.metrics?.missionStage
  || currentAlgorithmFrame.value?.phase
  || (state.mission === 'RUNNING' ? 'TRANSIT' : 'READY'),
).toUpperCase())
const missionMetrics = computed(() => currentAlgorithmFrame.value?.metrics ?? {})
interface ForwardScoutMetrics {
  enabled?: boolean
  state?: string
  uavCode?: string
  targetCode?: string
  usvCode?: string
  message?: string
}
const forwardScoutMetrics = computed(() => missionMetrics.value.forwardScout as ForwardScoutMetrics | undefined)
const forwardScoutModeMismatch = computed(() => currentAlgorithmFrame.value?.runId === state.runId
  && (forwardScoutMetrics.value?.enabled === true) !== forwardScoutActive.value)
const forwardScoutStatus = computed(() => ({
  READY: '等待启动',
  WAITING: missionMetrics.value.startupState === 'forming' ? '编队就位中' : '等待前出',
  SEARCHING: '前出搜索',
  TRACKING: '追击中',
  ARRIVED: '追击艇已到位',
})[forwardScoutMetrics.value?.state ?? ''] ?? '等待运行反馈')

function sceneTargetAlias(targetCode: string) {
  const targetNumber = Number(targetCode.match(/^THREAT-(\d+)$/)?.[1])
  if (!Number.isInteger(targetNumber) || targetNumber < 1) return ''
  const sceneTargets = initialScenarioPoses.value.filter(pose => pose.deviceType === 'TARGET')
  if (sceneTargets.some(pose => pose.deviceCode === targetCode)) return ''
  // Older Unity builds fill the slot after the protected vessel with TARGET-002.
  const sceneCode = `TARGET-${String(1 + targetNumber).padStart(3, '0')}`
  return sceneTargets.some(pose => pose.deviceCode === sceneCode) ? sceneCode : ''
}
const forwardScoutSceneTargetAlias = computed(() => sceneTargetAlias(forwardScoutMetrics.value?.targetCode ?? ''))

function adaptScenarioFrame(frame: AlgorithmRuntimeFrame, previous: VirtualPoseStateMap) {
  const scout = frame.metrics.forwardScout as ForwardScoutMetrics | undefined
  const targetCode = scout?.enabled ? scout.targetCode : undefined
  const alias = targetCode ? sceneTargetAlias(targetCode) : ''
  return adaptVirtualAlgorithmFrame(frame, previous, {
    fleetOrigin: fleetOriginEnu,
    targetCodeAliases: targetCode && alias ? { [targetCode]: alias } : undefined,
  })
}
const restoredPlaybackRate = Number(restoredRuntime?.currentAlgorithmFrame?.metrics?.simulationPlaybackRate)
const simulationPlaybackRate = ref([1, 2, 4, 8, 16, 32].includes(restoredPlaybackRate) ? restoredPlaybackRate : 8)
const playbackRateUpdating = ref(false)
async function changePlaybackRate(event: Event) {
  const selected = Number((event.target as HTMLSelectElement).value)
  const previous = simulationPlaybackRate.value
  if (![1, 2, 4, 8, 16, 32].includes(selected) || playbackRateUpdating.value) return
  simulationPlaybackRate.value = selected
  if (!algorithmPrepared.value) return
  const runId = state.runId
  playbackRateUpdating.value = true
  try {
    await setSimulationPlaybackRate(runId, selected)
  } catch (error) {
    if (state.runId === runId) {
      simulationPlaybackRate.value = previous
      missionActionMessage.value = `演示速度更新失败：${error instanceof Error ? error.message : String(error)}`
    }
  } finally {
    playbackRateUpdating.value = false
  }
}
watch(currentAlgorithmFrame, frame => {
  simulationRuntime.enemyTracks.value = frame && showsEnemyTracks(frame)
    ? appendEnemyTracks(simulationRuntime.enemyTracks.value, frame) : emptyEnemyTracks()
  simulationRuntime.frame.value = frame
}, { immediate: true, flush: 'sync' })
// A child algorithm can finish while the single-device wrapper still waits
// for an operator decision, a return, or the final presentation receipt. Only
// the committed runtime terminal state completes all three display elements.
const missionCompletionCommitted = computed(() => state.mission === 'COMPLETED')
const missionCompletionPending = computed(() => (
  !missionCompletionCommitted.value && algorithmMissionPhase.value === 'COMPLETED'
))
const missionPhase = computed(() => missionCompletionCommitted.value
  ? 'COMPLETED'
  : missionCompletionPending.value ? 'STABLE_CONTAINMENT' : algorithmMissionPhase.value)
const missionCompletionPendingReason = computed(() => {
  if (!missionCompletionPending.value) return ''
  const reasons: Record<string, string> = {
    OPERATOR_OVERRIDE: '等待人工处理',
    WAITING_FOR_RETURN: '等待返航',
    INSUFFICIENT_ACTIVE_FORCE: '等待编组恢复',
  }
  return reasons[String(missionMetrics.value.completionBlocker ?? '')]
    ?? (state.mission === 'COMPLETING' ? '等待画面同步' : isCaptureAlgorithm.value ? '等待闭环确认' : '等待收尾确认')
})
const stageSubjectThreatCode = computed(() => String(
  missionMetrics.value.stageSubjectThreatCode ?? '',
))
const missionStageLabels: Record<string, string> = {
  PARKED: '岸边待命', DEPLOYING: '安全起飞 / 离泊',
  PREVIEW: '预演', READY: '就绪', ASSEMBLING_ESCORT: '近护动态就位', GUARDING: '编队护航', ESCORTING: '编队护航',
  THREAT_DETECTION: '意图识别', GUARD_RECONFIGURATION: '分向守卫', INTERCEPT: '加速拦截', BLOCKING: '阻断攻击',
  ESCAPE: '目标逃逸', PURSUIT: '协同追击', ENCIRCLEMENT: '动态围捕',
  GAP_REPAIR: '动态围捕', STABLE_CONTAINMENT: '稳定闭环',
  SAFE_GATE_TRANSIT: '通过安全门', COMPLETED: '完成',
}
const missionPhaseLabel = computed(() => {
  const label = missionStageLabels[missionPhase.value] ?? missionPhase.value
  if (departurePhase.value || missionPhase.value === 'ASSEMBLING_ESCORT') return label
  if (missionCompletionPendingReason.value) return `${label} · ${missionCompletionPendingReason.value}`
  return stageSubjectThreatCode.value && missionPhase.value !== 'COMPLETED'
    ? `${label} · ${stageSubjectThreatCode.value}`
    : label
})
const visibleTargetCount = computed(() => currentAlgorithmFrame.value?.targets.filter(target => target.visible !== false).length ?? configuredTargetCount.value)
const showingDeploymentProgress = computed(() => Boolean(departurePhase.value) && !missionCompletionCommitted.value)
const showingEscortAssembly = computed(() => isEscortAlgorithm.value && !showingDeploymentProgress.value
  && !missionCompletionCommitted.value && missionPhase.value === 'ASSEMBLING_ESCORT')
const escortProtectionCounts = computed(() => {
  const count = (value: unknown, fallback: number) => {
    const numeric = Number(value)
    return Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : fallback
  }
  const required = Math.max(1, count(missionMetrics.value.escortProtectionRequiredCount ?? 2, 2))
  return { required, ready: Math.min(required, count(missionMetrics.value.escortProtectionReadyCount ?? 0, 0)) }
})
const postMissionFormationReadyCount = computed(() => Number(
  missionMetrics.value.postMissionFormationReadyCount ?? 0,
))
const postMissionFormationRequiredCount = computed(() => Number(
  missionMetrics.value.postMissionFormationRequiredCount ?? 0,
))
const missionElapsedMs = ref(restoredRuntime?.missionElapsedMs ?? 0)
const missionClockNow = ref(Date.now())
const missionClockStartedAt = ref<number | null>(null)
let missionClockTimer: number | null = null
const pendingTerminalSequence = ref<number | null>(null)
const pendingTerminalStatus = ref<string | null>(null)

function setLeftPanelCollapsed(collapsed: boolean) {
  if (collapsed === leftPanelCollapsed.value) return
  window.clearTimeout(panelTransitionTimer)
  panelTransitioning.value = true
  unityPanel.value?.beginViewportTransition()
  leftPanelCollapsed.value = collapsed
  window.dispatchEvent(new CustomEvent('unity-runtime-track'))
  // Stacked/mobile and reduced-motion layouts may not emit a grid transition.
  panelTransitionTimer = window.setTimeout(finishPanelTransition, 280)
}

function finishPanelTransition() {
  window.clearTimeout(panelTransitionTimer)
  panelTransitionTimer = undefined
  if (!panelTransitioning.value) return
  panelTransitioning.value = false
  unityPanel.value?.endViewportTransition()
}

function handleWorkbenchTransitionEnd(event: TransitionEvent) {
  if (event.propertyName !== 'grid-template-columns') return
  finishPanelTransition()
}

function handleWorkbenchTransitionCancel(event: TransitionEvent) {
  if (event.propertyName !== 'grid-template-columns') return
  finishPanelTransition()
}
const singleDeviceRuntimeNotice = computed(() => {
  if (!isSingleDeviceAlgorithm.value) return ''
  if (departurePhase.value === 'PARKED') return '无人机在原停机坪待命，无人艇在岸边泊位待命；开始任务后起飞、离泊并前往任务区域。'
  if (departurePhase.value === 'DEPLOYING') {
    const remaining = Number(missionMetrics.value.deployingDeviceCount ?? 0)
    const total = Number(missionMetrics.value.deploymentTotalCount ?? 0)
    const ready = Number(missionMetrics.value.deploymentReadyCount ?? 0)
    const withdrawn = Number(missionMetrics.value.deploymentWithdrawnCount ?? 0)
    const deferred = Number(missionMetrics.value.deploymentDeferredCount ?? 0)
    const summary = total > 0
      ? `已就位 ${ready}/${total} 台${withdrawn > 0 ? `，${withdrawn} 台已返航退出集结` : ''}${deferred > 0 ? `，${deferred} 台由人工接管` : ''}；`
      : ''
    const safeRelease = String(missionMetrics.value.deploymentMode ?? '') === 'SAFE_RELEASE'
    return summary + (remaining > 0
      ? safeRelease
        ? `${remaining} 台设备正在完成安全起飞或离泊；抵达近岸释放点后立即开始任务。`
        : `${remaining} 台设备正在起飞、离泊或前往集结点；集结完成后推进任务。`
      : safeRelease
        ? '设备正在完成安全离岸，随后立即进入任务阶段。'
        : '设备正在完成出发集结，随后进入任务阶段。')
  }
  const deferredCodes = Array.isArray(missionMetrics.value.deploymentDeferredDeviceCodes)
    ? missionMetrics.value.deploymentDeferredDeviceCodes.map(String).filter(Boolean)
    : []
  const deferred = Number(missionMetrics.value.deploymentDeferredCount ?? deferredCodes.length)
  if (deferred > 0) {
    const subject = deferredCodes.length ? deferredCodes.join('、') : `${deferred} 台设备`
    return `${subject} 已由人工接管并保持当前位置；其余设备继续执行任务，发送“归队”后自动重新加入。`
  }
  if (showingEscortAssembly.value) {
    const { ready, required } = escortProtectionCounts.value
    return `近护设备已就位 ${ready}/${required} 台；保护形成前我方船保持待航，其余设备继续动态入列。`
  }
  const blocker = String(missionMetrics.value.completionBlocker ?? '')
  if (blocker === 'INSUFFICIENT_ACTIVE_FORCE') {
    const deficit = Math.max(1, Number(missionMetrics.value.activeMissionDeviceDeficit ?? 1))
    const missingTypes = Array.isArray(missionMetrics.value.missingActiveDeviceTypes)
      ? missionMetrics.value.missingActiveDeviceTypes.join(' / ')
      : ''
    return missingTypes
      ? `剩余编组缺少 ${missingTypes}，任务保持运行；请让对应类型设备安全归队。`
      : `剩余兵力低于最低要求，任务保持运行；请让至少 ${deficit} 台设备安全归队。`
  }
  const returning = Number(missionMetrics.value.returningDeviceCount ?? 0)
  const returned = Number(missionMetrics.value.returnedDeviceCount ?? 0)
  if (returning > 0) {
    return `等待 ${returning} 台设备抵达返航点；返航尚未完成。`
  }
  if (returned > 0) {
    return `${returned} 台设备已返航并退出任务编组，不再阻塞任务成功。`
  }
  if (blocker === 'OPERATOR_OVERRIDE') {
    return '存在人工接管设备，请选择安全归队或独立返航。'
  }
  return ''
})
let previousAlgorithmPoses: VirtualPoseStateMap = new Map()
let algorithmPollTimer: number | null = null
let algorithmPollInFlight = false
let algorithmPreparePromise: Promise<boolean> | null = null

function startMissionClock(resume: boolean) {
  if (!resume) missionElapsedMs.value = 0
  missionClockStartedAt.value = Date.now()
  missionClockNow.value = missionClockStartedAt.value
  if (missionClockTimer !== null) window.clearInterval(missionClockTimer)
  missionClockTimer = window.setInterval(() => {
    missionClockNow.value = Date.now()
  }, 250)
}

function pauseMissionClock() {
  if (missionClockStartedAt.value !== null) {
    missionElapsedMs.value += Date.now() - missionClockStartedAt.value
    missionClockStartedAt.value = null
  }
  if (missionClockTimer !== null) {
    window.clearInterval(missionClockTimer)
    missionClockTimer = null
  }
}

function resetMissionClock() {
  pauseMissionClock()
  missionElapsedMs.value = 0
  missionClockNow.value = Date.now()
}
const fleetOriginEnu: EnuOrigin = {
  // Centre the experiment in open water instead of beside the island base.
  // The capture target occupies this origin and both containment rings are
  // generated around it, so the complete mission moves as one formation.
  eastM: -360,
  northM: -285,
  upM: 0,
}

const state = reactive(restoredRuntime?.state ?? {
  algorithm: 'ESCORT_GUARD',
  uavCount: 3,
  usvCount: 3,
  uavSpeed: 5,
  usvSpeed: 3,
  mission: 'STOPPED',
  runId: 7001,
  sequence: 0,
})
watch(() => state.mission, mission => { simulationRuntime.missionState.value = mission }, { immediate: true, flush: 'sync' })

watch([() => props.active, isEscortAlgorithm, () => enemyIntentConfig.value.enabled], async ([active, escort, enabled], _, cleanup) => {
  if (!active || !escort || (!enabled && intentLabels.value)) return
  const controller = new AbortController()
  cleanup(() => controller.abort())
  labelsFailed.value = false
  try {
    const labels = await getLabels(controller.signal)
    if (!controller.signal.aborted) intentLabels.value = labels
  } catch {
    if (!controller.signal.aborted) labelsFailed.value = true
  }
}, { immediate: true })

const intentState = computed(() => currentAlgorithmFrame.value?.runId === state.runId
  ? currentAlgorithmFrame.value.metrics.enemyIntent as Record<string, unknown> | undefined : undefined)
const intentResponsePending = ref<number | null>(null)
const intentResponseError = ref('')
const canConfirmResponse = computed(() => {
  const intent = intentState.value
  return props.active && unityReady.value && scenarioReadyRunId.value === state.runId
    && !recoveringScene.value && !enemyTrajectoryNeedsReload.value && state.mission === 'RUNNING'
    && intent?.model === 'double_99' && intent.status === 'RECOGNIZED' && intent.mode === 'manual'
    && !intent.responseActive && !intent.operatorOverride
})
watch(() => state.runId, () => {
  intentResponsePending.value = null
  intentResponseError.value = ''
})
watch(() => intentState.value?.responseActive, active => {
  if (active) intentResponsePending.value = null
})
async function applyIntentResponse() {
  if (!canConfirmResponse.value || intentResponsePending.value !== null) return
  const runId = state.runId
  intentResponsePending.value = runId
  intentResponseError.value = ''
  try {
    // The runner chooses the recommended formation. Only its frames advance the UI.
    await confirmIntentResponse(runId)
  } catch {
    if (state.runId !== runId) return
    intentResponsePending.value = null
    intentResponseError.value = intentUi('response_failed')
  }
}

const importedObservation = computed(() => {
  const info = intentState.value
  if (info?.enabled !== true || info.source !== 'IMPORTED_REPLAY') return ''
  if (info.status === 'CLASSIFYING') return intentUi('classifying')
  if (info.status === 'RECOGNIZED' && info.class_id) {
    const stage = info.responseActive ? intentStageName(info, intentLabels.value) : ''
    return [intentClassName(info, intentLabels.value), stage].filter(Boolean).join(' · ')
  }
  if (info.status === 'WAITING') return '等待编队就位'
  const count = info.observedFrames
  if (info.status !== 'OBSERVING' || info.windowLength !== 32 || typeof count !== 'number'
    || !Number.isInteger(count) || count < 0 || count > 32) return ''
  return count === 32 ? '观测完成 · 等待识别' : `轨迹观测 ${count}/32 帧`
})
const trajectoryTask = computed(() => {
  const intent = intentState.value
  if (intent?.model !== 'double_99' || intent.enabled !== true) return null

  const observed = Number(intent.observedFrames) || 0
  const windowLength = Number(intent.windowLength) || 32
  const frames = `${observed}/${windowLength} 帧`
  const paused = state.mission === 'PAUSED'
  switch (intent.status) {
    case 'WAITING':
      return { phase: '编队准备', detail: '等待编队就位，完成后开始观测', progress: frames }
    case 'OBSERVING':
      return { phase: '轨迹观测', detail: paused ? '两艇轨迹观测已暂停' : '正在观测两艇轨迹', progress: frames }
    case 'CLASSIFYING':
      return { phase: '模型判别', detail: '观测完成，正在识别意图', progress: frames }
    case 'RECOGNIZED': {
      const stages = Array.isArray(intent.stages) ? intent.stages : []
      const index = Number(intent.stageIndex) || 0
      const progress = `${index}/${stages.length || 3}`
      const stage = intentStageName(intent, intentLabels.value)
        || intentDisplay(intentLabels.value, 'stage_display_zh', stages[index - 1])
      if (intent.operatorOverride) return { phase: '队形演示已取消', detail: '人工接管', progress }
      if (intent.responseComplete) return { phase: '队形演示已完成', detail: stage, progress }
      if (!intent.responseActive) {
        const detail = intent.mode === 'manual' ? '等待确认演示' : '正在准备队形演示'
        return { phase: '识别完成', detail, progress }
      }
      const detail = paused ? ['演示已暂停', stage].filter(Boolean).join(' · ')
        : stage ? `正在演示 · ${stage}` : '正在演示队形'
      return { phase: '队形演示', detail, progress }
    }
    case 'CANCELLED':
      return { phase: '意图识别已取消', detail: '', progress: '' }
    case 'ERROR':
      return { phase: '识别未完成', detail: '模型判别失败', progress: frames }
    default:
      return null
  }
})
const importedStatus = computed(() => {
  const frame = currentAlgorithmFrame.value
  return frame?.runId === state.runId ? importedReplayStatus(frame.metrics.enemyIntent, intentLabels.value) : null
})
watch([() => importedStatus.value ? currentAlgorithmFrame.value?.runId : undefined,
  () => importedStatus.value?.ended === true], ([runId, ended], [previousRunId]) => {
  const frame = currentAlgorithmFrame.value
  const replay = importedStatus.value
  if (!runId || !frame || !replay || !runtimeRecoveryUser || authStore.user?.username !== runtimeRecoveryUser) return
  const at = new Date().toISOString()
  if (runId !== previousRunId) {
    appendExperimentEvent(runtimeRecoveryUser, runId, {
      id: 'imported-replay-recognized', at,
      kind: '外部轨迹识别结果已接收',
      detail: { intent: replay.intentName, observedFrames: 32, sequence: frame.sequence, frameTimestamp: frame.timestamp },
    })
    appendExperimentEvent(runtimeRecoveryUser, runId, {
      id: 'imported-replay-response', at,
      kind: '识别时的仿真处置状态',
      detail: { intent: replay.intentName, response: replay.label, observedFrames: 32, sequence: frame.sequence, frameTimestamp: frame.timestamp },
    })
  }
  if (ended) {
    appendExperimentEvent(runtimeRecoveryUser, runId, {
      id: 'imported-replay-complete', at,
      kind: '外部轨迹回放结束',
      detail: { replayedFrames: replay.progress?.current, sequence: frame.sequence, frameTimestamp: frame.timestamp },
    })
  }
}, { immediate: true, flush: 'sync' })

let runtimeRecoveryWriteTimer: number | undefined

function clearRuntimeRecovery() {
  window.clearTimeout(runtimeRecoveryWriteTimer)
  runtimeRecoveryWriteTimer = undefined
  if (!runtimeRecoveryUser) return
  try { sessionStorage.removeItem(runtimeRecoveryKey) } catch { /* recovery is best-effort */ }
}

function persistRuntimeRecovery() {
  runtimeRecoveryWriteTimer = undefined
  if (!runtimeRecoveryUser || authStore.user?.username !== runtimeRecoveryUser || !savedScenario
    || !['RUNNING', 'PAUSED', 'COMPLETING', 'COMPLETED', 'STOPPED', 'FAILED', 'CANCELLED'].includes(state.mission)) {
    clearRuntimeRecovery()
    return
  }
  const snapshot: VirtualFleetRecoverySnapshot = {
    version: 1,
    userScope: runtimeRecoveryUser,
    savedAt: new Date().toISOString(),
    state: { ...state },
    savedScenario,
    latestPoseBatch,
    initialScenarioPoses: initialScenarioPoses.value,
    plannedScenarioPoses: plannedScenarioPoses.value,
    currentAlgorithmFrame: currentAlgorithmFrame.value,
    selectedDevice: selectedDevice.value,
    // A brief command close-up is presentation only, not a sticky follow preference.
    cameraMode: commandFocusActive.value ? commandReturnCamera?.mode ?? 'overview' : cameraMode.value,
    cameraFollowDevice: commandFocusActive.value ? commandReturnCamera?.followDevice ?? '' : cameraFollowDevice.value,
    missionElapsedMs: missionElapsedMs.value + (missionClockStartedAt.value === null
      ? 0
      : Date.now() - missionClockStartedAt.value),
  }
  try { sessionStorage.setItem(runtimeRecoveryKey, JSON.stringify(snapshot)) } catch { /* best-effort */ }
}

function scheduleRuntimeRecovery() {
  if (runtimeRecoveryWriteTimer !== undefined) return
  runtimeRecoveryWriteTimer = window.setTimeout(persistRuntimeRecovery, 500)
}

watch(
  () => [
    state.algorithm, state.uavCount, state.usvCount, state.uavSpeed, state.usvSpeed,
    state.mission, state.runId, state.sequence, selectedDevice.value, cameraMode.value, cameraFollowDevice.value,
  ],
  scheduleRuntimeRecovery,
)

const voiceRuntimeHint = computed<VoiceMockRuntimeHint>(() => {
  const stateMap: Record<string, VoiceRuntimeState> = {
    STOPPED: algorithmPrepared.value ? 'PREPARED' : 'PREVIEW',
    RUNNING: 'RUNNING',
    PAUSED: 'PAUSED',
    COMPLETING: 'RUNNING',
    COMPLETED: 'COMPLETED',
    FAILED: 'FAILED',
  }
  // Match the backend's frame.agents membership: scene targets remain visible
  // in Unity but must not enter the frozen fleet used by voice commands.
  const deviceCodes = plannedScenarioPoses.value
    .filter(pose => pose.deviceType === 'UAV' || pose.deviceType === 'USV')
    .map(pose => pose.deviceCode)
    .filter((code): code is string => Boolean(code))
  return {
    algorithmRunId: registeredVoiceRunId.value === state.runId ? String(state.runId) : '',
    state: stateMap[state.mission] ?? 'PREVIEW',
    sceneReady: unityReady.value && scenarioReadyRunId.value === state.runId,
    deviceCodes,
    latestFrameSequence: state.sequence,
  }
})
const voiceUnitySession = computed(() => ({
  connected: unityReady.value,
  unityInstanceId: presentationUnityInstanceId.value,
  sceneRevision: presentationSceneRevision.value,
}))

const algorithmDescription = computed(() => {
  return isCaptureAlgorithm.value
    ? '协同分配目标，规划围捕航点。'
    : '支持编队护航与单设备临时接管。'
})

const speedValid = computed(() =>
  state.uavSpeed >= 0
  && state.uavSpeed <= 15
  && state.usvSpeed >= 0
  && state.usvSpeed <= 4)
const missionActionDisabled = computed(() => {
  if (
    ['RUNNING', 'COMPLETING', 'COMPLETED', 'FAILED', 'CANCELLED'].includes(state.mission)
    || !speedValid.value
    || algorithmPreparing.value || missionStarting.value
  ) return true
  // Resuming uses the still-paused algorithm process. Unity can recover its
  // renderer independently and will catch up from the latest cached frame.
  if (state.mission === 'PAUSED') return !algorithmPrepared.value
  return !unityReady.value || scenarioLoading.value || scenarioReadyRunId.value !== state.runId
    || forwardScoutModeMismatch.value || !!enemyTrajectoryStartBlock.value
})
const sceneSetupStatus = computed(() => {
  if (sceneSetupError.value) return sceneSetupError.value
  if (recoveringScene.value) return '正在恢复 Unity 场景…'
  if (scenarioLoading.value) {
    return algorithmPrepared.value || !isEscortAlgorithm.value
      ? '正在等待 Unity 校验场景…'
      : enemyIntentConfig.value.enabled ? '正在加载意图模型与回放首帧…' : '正在准备算法首帧…'
  }
  if (algorithmPreparing.value) return '正在启动算法运行器…'
  return ''
})

function failSceneSetup(message: string) {
  clearTimeout(scenarioAckTimer)
  scenarioLoading.value = false
  scenarioReadyRunId.value = null
  sceneSetupError.value = message
  addLog(message)
}

function addLog(message: string) {
  const time = new Date().toLocaleTimeString('zh-CN', { hour12: false })
  logEntries.value = [`${time}  ${message}`, ...logEntries.value].slice(0, 80)
}

function clearTacticalNotices() {
  resetTacticalNotices()
  consumedTacticalEventIds.clear()
}

function consumeTacticalEvents(frame: AlgorithmRuntimeFrame) {
  const fresh: TacticalEvent[] = []
  const events = Array.isArray(frame.metrics.tacticalEvents)
    ? frame.metrics.tacticalEvents as Array<Record<string, unknown>>
    : []
  for (const raw of events) {
    const eventId = String(raw.eventId ?? '').trim()
    if (!eventId || consumedTacticalEventIds.has(eventId)) continue
    consumedTacticalEventIds.add(eventId)
    const notice: TacticalEvent = {
      eventId,
      type: String(raw.type ?? 'TACTICAL_UPDATE'),
      threatCode: String(raw.threatCode ?? '') || undefined,
      title: String(raw.title ?? '态势决策更新'),
      message: String(raw.message ?? ''),
      confidence: Number(raw.confidence ?? 0),
      sequence: Number(raw.sequence ?? frame.sequence),
    }
    fresh.push(notice)
    tacticalHistory.value = [notice, ...tacticalHistory.value].slice(0, 40)
    addLog(`${notice.title}${notice.threatCode ? ` / ${notice.threatCode}` : ''}: ${notice.message}`)
  }
  enqueueTacticalNotices(fresh)
}

function send(type: string, payload: Record<string, unknown> = {}) {
  if (type === 'loadScenario') {
    presentationSceneRevision.value += 1
    savedScenario = JSON.parse(JSON.stringify(payload))
    // Recreating only the renderer must not erase its final authoritative
    // positions. In particular, a completed run no longer polls new frames.
    if (!recoveringScene.value || Number(latestPoseBatch?.runId) !== Number(payload.runId)) {
      latestPoseBatch = null
    }
  }
  if (type === 'applyPoseBatch') {
    latestPoseBatch = JSON.parse(JSON.stringify(payload))
    scheduleRuntimeRecovery()
    // An in-flight HTTP frame can arrive during an iframe reload. Cache it,
    // but don't send it into an unacknowledged scene or advance Unity blindly.
    if (recoveringScene.value || scenarioReadyRunId.value !== state.runId) return
  }
  const requestId = unityPanel.value?.postToUnity(type, payload)
  addLog(`${type}${requestId ? ` / ${requestId}` : ''}`)
  return requestId
}

function sendPresentationMessage(message: UnityPresentationOutgoing) {
  const sent = unityPanel.value?.postPresentationEnvelope(message) === true
  addLog(`${message.type}: ${sent ? 'sent' : 'Unity bridge unavailable'}`)
}

function finalizeTerminalMission(status: string, sequence: number) {
  if (pendingTerminalSequence.value !== sequence) return
  pendingTerminalSequence.value = null
  pendingTerminalStatus.value = null
  state.mission = status
  pauseMissionClock()
  stopAlgorithmPolling()
  algorithmPrepared.value = false
  persistRuntimeRecovery()
  algorithmPreparePromise = null
  addLog(`mission terminal applied by Unity: ${status} sequence=${sequence}`)
  send('missionStop', {
    runtimeMode: 'VIRTUAL_SIMULATION',
    runId: state.runId,
    terminalStatus: status,
    appliedSequence: sequence,
  })
}

function onUnityLoading() {
  clearTimeout(scenarioAckTimer)
  clearTimeout(initialCameraTimer)
  latestCameraRequestId = ''
  cameraFeedback.value = ''
  if (commandFocusActive.value) cameraMode.value = 'overview'
  commandCameraDirector.cancel()
  commandReturnCamera = null
  unityReady.value = false
  presentationUnityInstanceId.value = crypto.randomUUID().toLowerCase()
  presentationSceneRevision.value = 0
  scenarioReadyRunId.value = null
  clearTimeout(recoveryTimer)
  recoveryPoseSequence = null
  if (!recoveringScene.value) {
    restoredCamera = { mode: cameraMode.value, deviceCode: cameraMode.value === 'device-follow'
      ? cameraFollowDevice.value : selectedDevice.value }
  }
  recoveringScene.value = savedScenario !== null
  scenarioLoading.value = recoveringScene.value
  simulationRuntime.recoveryError.value = ''
  if (recoveringScene.value) {
    recoveryTimer = window.setTimeout(() => failSceneRecovery('WebGL 加载超时，请重试恢复。原任务未重置。'), 120000)
  }
}

function failSceneRecovery(message: string) {
  clearTimeout(recoveryTimer)
  scenarioReadyRunId.value = null
  simulationRuntime.recoveryError.value = message
  missionActionMessage.value = message
  addLog(message)
}

function finishSceneRecovery() {
  clearTimeout(recoveryTimer)
  recoveryPoseSequence = null
  recoveringScene.value = false
  scenarioLoading.value = false
  sceneSetupError.value = ''
  scenarioReadyRunId.value = state.runId
  simulationRuntime.recoveryError.value = ''
  if (restoredCamera.deviceCode) send('selectDevice', { deviceCode: restoredCamera.deviceCode })
  send('setCameraMode', restoredCamera)
  missionActionMessage.value = ''
  frameConnectionError.value = ''
  frameFailures.value = 0
  unityPanel.value?.syncViewport()
  algorithmPrepared.value = !isTerminalMissionState(state.mission)
  if (state.mission === 'RUNNING' || state.mission === 'COMPLETING') {
    startMissionClock(true)
    startAlgorithmPolling()
  } else {
    pauseMissionClock()
  }
  scheduleRuntimeRecovery()
  addLog(`场景恢复完成：原 runId=${state.runId}，序列=${state.sequence}`)
}

function restoreLatestPose() {
  if (latestPoseBatch) {
    // Recovery snapshots from older builds have no camera cue.
    const frame = currentAlgorithmFrame.value
    if (frame && latestPoseBatch.responseOverview == null && frame.runId === latestPoseBatch.runId
      && frame.sequence === latestPoseBatch.sequence && usesResponseOverview(frame)) {
      latestPoseBatch = { ...latestPoseBatch, responseOverview: true }
    }
    const targetCode = forwardScoutMetrics.value?.targetCode
    const alias = forwardScoutSceneTargetAlias.value
    if (alias && Array.isArray(latestPoseBatch.targets)) {
      latestPoseBatch = {
        ...latestPoseBatch,
        targets: latestPoseBatch.targets.map((pose: { deviceCode?: string }) => (
          pose.deviceCode === targetCode ? { ...pose, deviceCode: alias } : pose
        )),
      }
    }
    recoveryPoseSequence = Number(latestPoseBatch.sequence)
    unityPanel.value?.postToUnity('applyPoseBatch', latestPoseBatch)
  } else {
    finishSceneRecovery()
  }
}

function isTerminalMissionState(mission: string) {
  return ['COMPLETED', 'FAILED', 'CANCELLED', 'STOPPED'].includes(mission)
}

function restoreAuthoritativeTerminalSnapshot() {
  const frame = currentAlgorithmFrame.value
  if (!isTerminalMissionState(state.mission)
    || Number(savedScenario?.runId) !== state.runId
    || frame?.runId !== state.runId || frame.sequence <= 0
    || frame.terminalStatus !== state.mission) return false
  // A finished process may disappear from the backend while its final frame
  // remains valid. Restore only that exact run's authoritative final picture;
  // this does not make the expired runtime controllable or prepared again.
  latestPoseBatch = { ...adaptScenarioFrame(frame, new Map()).payload }
  algorithmPrepared.value = false
  addLog(`终态只读画面恢复：${state.mission} runId=${state.runId} sequence=${frame.sequence}`)
  return true
}

async function onUnityReady() {
  unityReady.value = true
  addLog('platformBridgeReady: Unity WebGL 已连接')
  send('initializePlatform', {
    runtimeMode: 'VIRTUAL_SIMULATION',
    protocolVersion: '2.0',
    buildId: 'vue-virtual-fleet-v2-compatible',
  })
  if (recoveringScene.value && savedScenario) {
    try {
      const runtime = await fetchAlgorithmRunStatus(state.runId)
      let runtimeState = runtime.state.toUpperCase()
      if (runtimeState === 'LOST') {
        // A standalone run can be replaced by another tab or a newly generated
        // scenario while this tab still has a recovery snapshot. Keeping that
        // snapshot leaves voice commands correctly parsed but permanently
        // blocked against the dead runtime. Discard it and build a fresh preview.
        if (restoreAuthoritativeTerminalSnapshot()) {
          runtimeState = state.mission
        } else {
          algorithmPrepared.value = false
          addLog(`原算法运行已失效（LOST），清理恢复记录并重新生成仿真预览 runId=${state.runId}`)
          await resetMission()
          return
        }
      }
      // PREVIEW is a valid prepared algorithm runtime. The scene can be
      // restored while still in preview; the user can start it afterward.
      if (!['RUNNING', 'PAUSED', 'PREPARED', 'PREVIEW', 'STOPPED', 'COMPLETED', 'FAILED', 'CANCELLED'].includes(runtimeState)) {
        failSceneRecovery(`算法运行状态为 ${runtimeState}，不能恢复原运行场景。`)
        clearRuntimeRecovery()
        return
      }
      state.mission = runtimeState
      algorithmPrepared.value = !isTerminalMissionState(runtimeState)
      if (!latestPoseBatch || Number(latestPoseBatch.runId) !== state.runId) {
        latestPoseBatch = null
        const frame = currentAlgorithmFrame.value
        if (frame?.runId === state.runId && frame.sequence > 0) {
          // Also recover snapshots written by older clients that discarded
          // the pose batch while retaining the same run's algorithm frame.
          latestPoseBatch = { ...adaptScenarioFrame(frame, new Map()).payload }
        }
      }
      addLog(`algorithm runtime recovered: ${runtimeState} runId=${state.runId}`)
    } catch (error) {
      if (error instanceof ApiClientError && error.status === 404) {
        // An expired server runtime cannot be recovered by reloading WebGL.
        // Recreate the preview only; starting a mission remains an explicit action.
        if (!restoreAuthoritativeTerminalSnapshot()) {
          algorithmPrepared.value = false
          addLog('原算法运行已不存在，清理恢复记录并重新生成仿真预览')
          await resetMission()
          return
        }
      } else {
        failSceneRecovery(`无法核对原算法运行：${error instanceof Error ? error.message : String(error)}`)
        return
      }
    }
    clearTimeout(recoveryTimer)
    recoveryTimer = window.setTimeout(() => failSceneRecovery('场景或设备位置未确认，不能将连接在线视为恢复成功。请重试。'), 45000)
    // Restore only the renderer, never prepare/start a second algorithm run.
    send('loadScenario', savedScenario)
    return
  }
  // The page should open with a real, validated default preview instead of
  // exposing Unity's bootstrap placeholders or leaving an empty ocean.  Use
  // the same loadScenario path as the Generate button so the default 3+3
  // fleet, target and island obey the current safety/layout validation.
  window.setTimeout(() => {
    if (
      unityReady.value
      && !scenarioLoading.value
      && scenarioReadyRunId.value === null
      && plannedScenarioPoses.value.length === 0
    ) {
      generateScenario()
    }
  }, 0)
}

function onUnityError(message: string) {
  unityReady.value = false
  if (recoveringScene.value) failSceneRecovery(message)
  else failSceneSetup(`Unity 场景加载失败：${message}`)
  addLog(`Unity 错误: ${message}`)
}

function onUnityMessage(message: UnityMessage) {
  if (message.type.startsWith('PRESENTATION_')) {
    void voiceControlPanel.value?.handleUnityPresentationMessage(message)
  }
  if (message.type === 'vueCommandReceived' && message.payload?.type === 'loadScenario') {
    addLog(
      `bridge loadScenario: sent=${message.payload.bridgeSent === true}`
      + ` queued=${message.payload.queued === true}`
      + ` fallback=${String(message.payload.fallback ?? '') || '-'}`,
    )
  }
  if (message.type === 'unityBridgeError') {
    addLog(
      `Unity bridge error: ${String(message.payload?.message ?? 'unknown')}`
      + ` type=${String(message.payload?.requestedType ?? '-')}`,
    )
  }
  if (message.type === 'scenarioReady' || message.type === 'scenarioLoaded') {
    const readyRunId = Number(message.payload?.runId ?? 0)
    const success = message.payload?.success === true
    // Some compatible Unity builds omit runId from scenarioReady. Accept a
    // missing id for the currently loading scenario, but never accept a
    // positive id belonging to an older scenario.
    const runIdMatches = readyRunId === state.runId || readyRunId === 0
    if (!runIdMatches) return
    if (recoveringScene.value) {
      if (!success) failSceneRecovery('Unity 场景恢复失败，请重试；原任务未重置。')
      else if (recoveryPoseSequence === null) restoreLatestPose()
      return
    }
    clearTimeout(scenarioAckTimer)
    if (!success) {
      failSceneSetup(String(message.payload?.message ?? 'Unity 未通过场景校验，请重新生成场景。'))
      return
    }
    // Both scenarioLoaded and scenarioReady may acknowledge the same scene.
    if (success && scenarioReadyRunId.value === state.runId && !scenarioLoading.value) return
    scenarioReadyRunId.value = success && runIdMatches
      ? (readyRunId || state.runId)
      : null
    if (success && runIdMatches) {
      const returnedPoses = Array.isArray(message.payload?.initialPoses)
        ? message.payload.initialPoses
          .filter((pose): pose is ScenarioInitialPose => (
            typeof pose === 'object'
            && pose !== null
            && typeof (pose as Record<string, unknown>).deviceCode === 'string'
          ))
          .map(pose => ({
            deviceCode: pose.deviceCode,
            deviceType: pose.deviceType,
            eastM: Number(pose.eastM),
            northM: Number(pose.northM),
            upM: Number(pose.upM),
            headingDeg: Number(pose.headingDeg ?? 0),
            speedMps: Number(pose.speedMps ?? 0),
            state: pose.state,
            valid: pose.valid !== false,
          }))
          .filter(pose => (
            Number.isFinite(pose.eastM)
            && Number.isFinite(pose.northM)
            && Number.isFinite(pose.upM)
            && Number.isFinite(pose.headingDeg)
          ))
        : []
      try {
        initialScenarioPoses.value = reconcileInitialScenePoses(returnedPoses)
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        failSceneSetup(text)
        return
      }
      sceneSetupError.value = ''
      addLog(`scenario initial poses: ${initialScenarioPoses.value.length}`)
      // Frame the validated preview only after Unity has created every
      // scenario object. Sending overview while loadScenario is still in
      // flight can focus the bootstrap origin and produce an empty/default
      // view depending on machine timing.
      const cameraRevision = cameraInteractionRevision
      const cameraRunId = state.runId
      clearTimeout(initialCameraTimer)
      initialCameraTimer = window.setTimeout(() => {
        if (cameraRevision === cameraInteractionRevision && cameraRunId === state.runId
          && unityReady.value && !scenarioLoading.value && !recoveringScene.value) showOverviewCamera()
      }, 80)
    }
    if (runIdMatches) scenarioLoading.value = false
    if (success && runIdMatches) void prepareExternalAlgorithm()
    addLog(
      `${message.type}: ${success ? 'success' : 'failed'}`
      + ` runId=${readyRunId || '-'}`,
    )
  }
  if (message.type === 'poseFrameApplied') {
    const success = message.payload?.success === true
    const appliedSequence = Number(message.payload?.sequence ?? -1)
    const appliedRunId = Number(message.payload?.runId ?? state.runId)
    if (appliedRunId !== state.runId) return
    if (success) acknowledgeTacticalFrame(appliedSequence)
    if (recoveringScene.value && recoveryPoseSequence !== null) {
      if (appliedSequence !== recoveryPoseSequence) return
      if (!success) {
        failSceneRecovery('恢复位置帧被 Unity 拒绝，请重试。')
        return
      }
      const expectedCount = [latestPoseBatch?.vehicles, latestPoseBatch?.targets]
        .reduce<number>((count, poses) => count + (Array.isArray(poses) ? poses.length : 0), 0)
      if (Number(message.payload?.appliedCount ?? expectedCount) < expectedCount
        || (Array.isArray(message.payload?.missingDeviceCodes) && message.payload.missingDeviceCodes.length > 0)
        || (Array.isArray(message.payload?.unknownDeviceCodes) && message.payload.unknownDeviceCodes.length > 0)) {
        failSceneRecovery('恢复帧中有设备缺失，不能视为恢复成功，请重试。')
        return
      }
      if (latestPoseBatch && Number(latestPoseBatch.sequence) > appliedSequence) {
        restoreLatestPose()
        return
      }
      finishSceneRecovery()
    }
    if (
      success
      && pendingTerminalSequence.value !== null
      && appliedSequence === pendingTerminalSequence.value
    ) {
      finalizeTerminalMission(
        pendingTerminalStatus.value ?? 'COMPLETED',
        appliedSequence,
      )
    }
    const code = String(message.payload?.code ?? '')
    const trackedDeviceCode = String(message.payload?.trackedDeviceCode ?? '')
    const unityPosition = trackedDeviceCode
      ? ` ${trackedDeviceCode} unity=(${Number(message.payload?.unityPositionX ?? 0).toFixed(2)},`
        + `${Number(message.payload?.unityPositionY ?? 0).toFixed(2)},`
        + `${Number(message.payload?.unityPositionZ ?? 0).toFixed(2)})`
        + ` heading=${Number(message.payload?.unityHeadingDeg ?? 0).toFixed(1)}`
        + ` model=(${Number(message.payload?.transformPositionX ?? 0).toFixed(2)},`
        + `${Number(message.payload?.transformPositionY ?? 0).toFixed(2)},`
        + `${Number(message.payload?.transformPositionZ ?? 0).toFixed(2)})`
        + ` heading=${Number(message.payload?.transformHeadingDeg ?? 0).toFixed(1)}`
      : ''
    addLog(
      `poseFrameApplied: sequence=${message.payload?.sequence ?? '-'}`
      + ` ${success ? 'success' : code || 'failed'}`
      + trackedDeviceCode
      + unityPosition,
    )
  }
  if (message.type === 'cameraChanged') {
    if (recoveringScene.value) return
    const requestId = message.requestId ?? ''
    // A late acknowledgment for a previous automatic close-up must not make
    // a newer manual global/follow choice appear to switch back.
    if (issuedCameraRequests.has(requestId) && requestId !== latestCameraRequestId) return
    if (!issuedCameraRequests.has(requestId)) latestCameraRequestId = ''
    if (message.payload?.success === false) {
      commandCameraDirector.cancel()
      commandReturnCamera = null
      cameraMode.value = confirmedCamera.mode
      selectedDevice.value = confirmedCamera.deviceCode
      cameraFollowDevice.value = confirmedCamera.mode === 'device-follow' ? confirmedCamera.deviceCode : ''
      cameraFeedback.value = `视角切换失败：${String(message.payload.status ?? message.payload.message ?? '请重新选择设备后重试')}`
      return
    }
    const mode = String(message.payload?.mode ?? '').trim().toLowerCase()
    const deviceCode = String(message.payload?.deviceCode ?? '').trim()
    // User camera controls take precedence over the pending automatic return.
    if (!automaticCameraRequests.has(requestId)) {
      commandReturnCamera = null
      cameraInteractionRevision += 1
      commandCameraDirector.cancel()
    }
    if (mode) cameraMode.value = mode
    if (deviceCode) selectedDevice.value = deviceCode
    cameraFollowDevice.value = cameraMode.value === 'device-follow'
      ? deviceCode || cameraFollowDevice.value || selectedDevice.value : ''
    confirmedCamera = { mode: cameraMode.value, deviceCode: cameraFollowDevice.value || selectedDevice.value }
    cameraFeedback.value = ''
    addLog(`cameraChanged: ${deviceCode || '-'} / ${mode || '-'}`)
  }
}

function reconcileInitialScenePoses(returnedPoses: ScenarioInitialPose[]): ScenarioInitialPose[] {
  if (returnedPoses.length === 0) return plannedScenarioPoses.value
  if (savedScenario?.startFromShore !== true) return returnedPoses
  const parked = plannedScenarioPoses.value.filter(pose => (
    (pose.deviceType === 'UAV' || pose.deviceType === 'USV') && pose.state === 'PARKED'
  ))
  const plannedByCode = new Map(parked.map(pose => [pose.deviceCode, pose]))
  for (const planned of parked) {
    const reported = returnedPoses.find(pose => pose.deviceCode === planned.deviceCode)
    if (!reported || reported.valid === false || reported.state === 'SAFETY_HOLD'
      || Math.hypot(reported.eastM - planned.eastM, reported.northM - planned.northM) > 0.1) {
      throw new Error(`${planned.deviceCode} 的岸边待命位置未通过场景校验，请重新生成场景；任务尚未启动。`)
    }
  }
  if (savedScenario?.escortStartAtBerth === true) {
    for (const planned of plannedScenarioPoses.value.filter(pose => pose.deviceType === 'TARGET')) {
      const reported = returnedPoses.find(pose => pose.deviceCode === planned.deviceCode)
      if (!reported || reported.valid === false || reported.state === 'SAFETY_HOLD'
        || Math.hypot(reported.eastM - planned.eastM, reported.northM - planned.northM) > 0.1) {
        throw new Error(`${planned.deviceCode} 的护航初始位置未通过场景校验，请重新生成场景；任务尚未启动。`)
      }
      // Keep the authoritative sea-level pose instead of feeding rendered
      // model pivot offsets back into the route planner.
      plannedByCode.set(planned.deviceCode, planned)
    }
  }
  // Unity reports the rendered model pivot (including landing-foot clearance)
  // and model-facing yaw. Keep the validated contact anchor / ENU heading as
  // the algorithm input; feeding the pivot back would lift UAVs off the pad.
  return returnedPoses.map(pose => ({ ...(plannedByCode.get(pose.deviceCode) ?? pose) }))
}

function validateSpeed(value: number, max: number) {
  return Math.max(0, Math.min(max, Number.isFinite(value) ? value : 0))
}

function validateFleetCount(value: number) {
  return Math.max(1, Math.min(128, Math.trunc(Number.isFinite(value) ? value : 1)))
}

async function generateScenario() {
  if (sceneLocked.value || scenarioLoading.value || importingEnemyTrajectory.value || missionStarting.value) return
  // Every newly generated escort run uses the latest six-craft command profile,
  // including when restoring settings from an older session.
  if (isEscortAlgorithm.value) state.uavCount = state.usvCount = 3
  if (isEscortAlgorithm.value && enemyIntentConfig.value.enabled) commandTargetCount.value = 2
  if (forwardScoutActive.value) commandTargetCount.value = 1
  if (state.uavCount > 3 || state.usvCount > 3) {
    missionActionMessage.value = '原场景提供 3 个停机坪和 3 个岸边泊位；岸边出发模式下，无人机和无人艇数量各不得超过 3 台。'
    return
  }
  commandCameraDirector.cancel()
  commandReturnCamera = null
  state.uavSpeed = validateSpeed(state.uavSpeed, 15)
  state.usvSpeed = validateSpeed(state.usvSpeed, 4)
  state.uavCount = validateFleetCount(state.uavCount)
  state.usvCount = validateFleetCount(state.usvCount)
  // The Unity scene has a verified open-water operating box southwest of
  // Catalina.  Keep the algorithm's complete local safety domain inside it:
  // global east [-510,-210], north [-435,-135]. The escort adapter also owns
  // the validated near-berth departure corridor; retain this same origin
  // for both domains rather than shifting it with UI "world size".
  fleetOriginEnu.eastM = -360
  fleetOriginEnu.northM = -285
  // Standalone virtual simulation uses one isolated ID across Unity and the
  // algorithm process. It does not require a MissionRun database record.
  state.runId = Date.now()
  state.sequence = 0
  state.mission = 'STOPPED'
  frameConnectionError.value = ''
  frameFailures.value = 0
  pendingTerminalSequence.value = null
  pendingTerminalStatus.value = null
  missionActionMessage.value = ''
  sceneSetupError.value = ''
  algorithmPrepared.value = false
  algorithmPreparePromise = null
  stopAlgorithmPolling()
  clearTacticalNotices()
  previousAlgorithmPoses = new Map()
  currentAlgorithmFrame.value = null
  plannedScenarioPoses.value = moveTargetsTowardShore(placeFleetAtShore(buildVirtualFleetGridLayout({
    uavCount: state.uavCount,
    usvCount: state.usvCount,
    fleetOrigin: fleetOriginEnu,
    uavSpeedMps: state.uavSpeed,
    usvSpeedMps: state.usvSpeed,
    captureMode: isCaptureAlgorithm.value,
    scenarioId: state.runId,
  }), returnInfrastructure.value, fleetOriginEnu), returnInfrastructure.value, fleetOriginEnu)
  initialScenarioPoses.value = plannedScenarioPoses.value
  scenarioReadyRunId.value = null
  sceneImportedTrajectory.value = undefined
  scenarioLoading.value = true
  const generationRunId = state.runId
  const generationTrajectory = selectedEnemyTrajectory.value

  if (isEscortAlgorithm.value) {
    addLog(`authoritative escort preview pending: runId=${state.runId}`)
    const prepared = await prepareExternalAlgorithm(true, [])
    if (state.runId !== generationRunId) return
    if (!prepared) {
      failSceneSetup(algorithmPrepareError.value
        ? `护航权威首帧准备失败：${algorithmPrepareError.value}`
        : '护航权威首帧未就绪，本次场景未加载。')
      return
    }
    try {
      const preparedFrame = currentAlgorithmFrame.value as AlgorithmRuntimeFrame | null
      const frames = preparedFrame?.runId === state.runId && preparedFrame.sequence > 0
        ? [preparedFrame] : await fetchAlgorithmFrames(state.runId, 0)
      if (state.runId !== generationRunId) return
      const firstFrame = [...frames]
        .filter(frame => frame.runId === generationRunId && frame.sequence > 0)
        .sort((left, right) => left.sequence - right.sequence)[0]
      if (!firstFrame) throw new Error('算法未返回初始帧')
      if (generationTrajectory && !usesImportedEnemyTrajectory(firstFrame, generationTrajectory)) {
        throw new Error(`算法未加载所选外部轨迹「${generationTrajectory.fileName}」。`)
      }
      if (!matchesIntentConfig(firstFrame)) throw new Error(intentUi('trajectory_mismatch'))
      const adapted = adaptScenarioFrame(firstFrame, new Map())
      plannedScenarioPoses.value = [
        ...adapted.payload.vehicles.map(pose => ({ ...pose, deviceType: pose.deviceType ?? 'UAV' })),
        ...adapted.payload.targets.map(pose => ({ ...pose, deviceType: 'TARGET' as const })),
      ] as GridScenarioPose[]
      initialScenarioPoses.value = plannedScenarioPoses.value
      previousAlgorithmPoses = adapted.nextState
      currentAlgorithmFrame.value = firstFrame
      sceneImportedTrajectory.value = generationTrajectory
      // Keep polling anchored at zero until mission start. The exact same
      // sequence-one coordinates are loaded into Unity now and re-applied as
      // an idempotent synchronization check before execution.
      state.sequence = 0
      consumeTacticalEvents(firstFrame)
      addLog(`authoritative escort preview ready: sequence=${firstFrame.sequence}`)
    } catch (error) {
      if (state.runId !== generationRunId) return
      algorithmPrepared.value = false
      algorithmPrepareError.value = error instanceof Error ? error.message : String(error)
      failSceneSetup(`护航权威首帧获取失败：${algorithmPrepareError.value}`)
      return
    }
  }
  addLog(`loadScenario pending: runId=${state.runId}`)
  clearTimeout(scenarioAckTimer)
  scenarioAckTimer = window.setTimeout(() => {
    if (state.runId === generationRunId && scenarioLoading.value) {
      failSceneSetup('Unity 场景校验超过 20 秒，请重新生成场景。')
    }
  }, 20_000)
  send('loadScenario', {
    runtimeMode: 'VIRTUAL_SIMULATION',
    startFromShore: true,
    escortStartAtBerth: isEscortAlgorithm.value,
    targetShoreDistanceRatio: TARGET_SHORE_DISTANCE_RATIO,
    algorithmCode: state.algorithm,
    runId: state.runId,
    uavCount: state.uavCount,
    usvCount: state.usvCount,
    targetCount: configuredTargetCount.value,
    layoutVersion: isEscortAlgorithm.value ? 'ADAPTIVE_MULTI_TARGET_V2' : 'ADAPTIVE_MULTI_CAPTURE_V2',
    initialPosesCoordinateFrame: 'GLOBAL_ENU',
    initialPoses: plannedScenarioPoses.value,
    returnInfrastructure: toGlobalReturnInfrastructure(returnInfrastructure.value, fleetOriginEnu),
    initialSpeedMps: 0,
  })
}

function buildAlgorithmPrepareConfig(initialPoses: ScenarioInitialPose[]) {
  return {
    uavCount: state.uavCount,
    usvCount: state.usvCount,
    targetCount: configuredTargetCount.value,
    protectedCount: isEscortAlgorithm.value ? scenarioPlan.value.protectedCount : 0,
    threatCount: scenarioPlan.value.threatCount,
    simultaneousThreats: scenarioPlan.value.simultaneousThreats,
    worldWidth: scenarioPlan.value.worldWidth,
    worldHeight: scenarioPlan.value.worldHeight,
    adaptiveMultiTarget: isEscortAlgorithm.value,
    algorithmCommandProfile: isEscortAlgorithm.value ? 'escort-20261027' : undefined,
    enemyIntent: isEscortAlgorithm.value && enemyIntentConfig.value.enabled
      ? {
        enabled: true, model: 'double_99', mode: enemyIntentConfig.value.mode,
        scenario: enemyIntentConfig.value.scenario, trajectorySource: enemyIntentConfig.value.trajectorySource,
        importedTrajectory: selectedEnemyTrajectory.value,
        excludedSessionIds: [...replaySessionHistory.value],
      } : undefined,
    ...(forwardScoutActive.value ? { forwardScout: true } : {}),
    singleDeviceControlEnabled: isSingleDeviceAlgorithm.value,
    startFromShore: true,
    escortStartAtBerth: isEscortAlgorithm.value,
    targetShoreDistanceRatio: TARGET_SHORE_DISTANCE_RATIO,
    uavSpeedMps: state.uavSpeed,
    usvSpeedMps: state.usvSpeed,
    coordinateFrame: 'FLEET_LOCAL_ENU',
    initialPosesCoordinateFrame: 'GLOBAL_ENU',
    fleetOrigin: fleetOriginEnu,
    initialPoses,
    targetBehavior: 'MOVING',
    previewEnabled: true,
    threatMinDistanceM: isCaptureAlgorithm.value ? 90 : 170,
    standaloneVirtualSimulation: true,
    simulationPlaybackRate: simulationPlaybackRate.value,
    returnInfrastructure: returnInfrastructure.value,
  }
}

function prepareExternalAlgorithm(
  allowWhileScenarioLoading = false,
  initialPoses: ScenarioInitialPose[] = initialScenarioPoses.value,
): Promise<boolean> {
  if (algorithmPrepared.value) return Promise.resolve(true)
  if (scenarioLoading.value && !allowWhileScenarioLoading) return Promise.resolve(false)
  if (algorithmPreparePromise) return algorithmPreparePromise

  const prepareRunId = state.runId
  algorithmPreparing.value = true
  algorithmPrepareError.value = ''
  algorithmPreparePromise = (async () => {
    try {
      const prepared = await prepareAlgorithmRun(
        prepareRunId,
        state.algorithm,
        buildAlgorithmPrepareConfig(initialPoses),
      )
      if (state.runId !== prepareRunId) return false
      if (prepared.latestFrame?.runId === prepareRunId && prepared.latestFrame.sequence > 0) {
        currentAlgorithmFrame.value = prepared.latestFrame
      }
      algorithmPrepared.value = true
      registeredVoiceRunId.value = prepareRunId
      // PREVIEW keeps producing frames after prepare. Start at zero so the
      // first poll applies the authoritative ambient positions instead of
      // skipping directly to the latest sequence number reported by status.
      state.sequence = 0
      addLog(`algorithm prepared: ${state.algorithm} runId=${prepareRunId}`)
      startAlgorithmPolling()
      return true
    } catch (error) {
      algorithmPrepared.value = false
      algorithmPrepareError.value = error instanceof Error ? error.message : String(error)
      addLog(`algorithm prepare failed: ${algorithmPrepareError.value}`)
      return false
    } finally {
      algorithmPreparing.value = false
      algorithmPreparePromise = null
    }
  })()
  return algorithmPreparePromise
}

const flightCommandBusy = ref(false)
const flightCommandMessage = ref('')
const flightLabels = ['起飞', '悬停', '降落']
const flightStandby = computed(() => missionMetrics.value.startupState === 'standby')
const flightPreparationRows = computed(() => [1, 2, 3].map(number => {
  const code = `UAV-00${number}`
  const altitude = currentAlgorithmFrame.value?.agents.find(agent => agent.code === code)?.z
  return {
    number,
    code,
    status: typeof altitude === 'number' && Number.isFinite(altitude)
      ? `高度 ${altitude.toFixed(1)} m`
      : '待命 · 等待遥测',
  }
}))
async function prepareFlightCommand(uav: number, action: number) {
  if (flightCommandBusy.value || !props.active || !isEscortAlgorithm.value) return
  flightCommandBusy.value = true
  flightCommandMessage.value = ''
  try {
    if (!algorithmPrepared.value && !await prepareExternalAlgorithm()) throw new Error('算法尚未准备就绪')
    const runtime = (await fetchVoiceContexts()).find(item => String(item.algorithmRunId) === String(state.runId))
    if (!runtime) throw new Error('未找到当前运行实例')
    const requestId = crypto.randomUUID()
    const parsed = await interpretVoiceText({ requestId, text: `执行第${21 + (uav - 1) * 3 + action}号指令`, locale: 'zh-CN',
      allowedActions: ['START', 'PAUSE', 'RESUME', 'STOP'], availableDeviceCodes: ['UAV-001', 'UAV-002', 'UAV-003', 'USV-001', 'USV-002', 'USV-003'],
      runtimeContext: { runtimeRef: runtime.runtimeRef, runtimeGeneration: runtime.runtimeGeneration, contextVersion: runtime.contextVersion } })
    if (parsed.status !== 'CANDIDATE' || parsed.action !== 'ALGORITHM_PRESET') throw new Error('飞行准备指令解析失败')
    const proposal = await createVoiceProposal({ runtimeRef: runtime.runtimeRef, runtimeGeneration: runtime.runtimeGeneration,
      expectedContextVersion: runtime.contextVersion, intent: 'ALGORITHM_PRESET' }, crypto.randomUUID(), requestId)
    const confirmation = await confirmVoiceProposal(proposal.proposalId,
      { expectedPlanVersion: proposal.planVersion, expectedPlanHash: proposal.planHash }, crypto.randomUUID())
    for (let attempt = 0; attempt < 40; attempt++) {
      const execution = await fetchVoiceExecution(confirmation.execution.executionId)
      if (execution.state === 'SUCCEEDED') { flightCommandMessage.value = `UAV-00${uav} ${flightLabels[action]}指令已执行`; return }
      if (['FAILED', 'REJECTED', 'INVALIDATED', 'EXPIRED'].includes(execution.state)) throw new Error(execution.errorCode ?? '指令执行失败')
      await new Promise(resolve => window.setTimeout(resolve, 200))
    }
    throw new Error('回执等待超时，请核对当前状态')
  } catch (error) { flightCommandMessage.value = error instanceof Error ? error.message : String(error) }
  finally { flightCommandBusy.value = false }
}
function handleEscortKey(event: KeyboardEvent) {
  const target = event.target as HTMLElement | null
  if (!props.active || !isEscortAlgorithm.value || forwardScoutActive.value || event.repeat || event.ctrlKey || event.metaKey || event.altKey
    || target?.closest('input, textarea, select, [contenteditable="true"]')) return
  if (event.key.toLowerCase() === 'h' && !missionActionDisabled.value && !flightCommandBusy.value) { event.preventDefault(); void startMission() }
}
function handleEscortFrameKey(event: MessageEvent) {
  if (event.origin !== window.location.origin || event.data?.type !== 'escortHotkey') return
  const frame = document.querySelector<HTMLIFrameElement>('iframe[src*="/unity-virtual-fleet/index.html"]')
  if (event.source !== frame?.contentWindow || !props.active || !isEscortAlgorithm.value
    || forwardScoutActive.value || missionActionDisabled.value || flightCommandBusy.value) return
  void startMission()
}

async function startMission() {
  if (missionStarting.value) return
  missionActionMessage.value = ''
  const resuming = state.mission === 'PAUSED'
  const startRunId = state.runId
  if (!resuming && enemyTrajectoryStartBlock.value) {
    missionActionMessage.value = enemyTrajectoryStartBlock.value
    return
  }
  if (!resuming && forwardScoutModeMismatch.value) {
    missionActionMessage.value = '任务模式已切换，请重新生成场景。'
    return
  }
  if (!speedValid.value) {
    missionActionMessage.value = '速度配置无效，请修正后再启动。'
    addLog(`missionStart blocked: ${missionActionMessage.value} runId=${state.runId}`)
    return
  }
  if (!resuming && (
    !unityReady.value
    || scenarioLoading.value
    || scenarioReadyRunId.value !== state.runId
  )) {
    missionActionMessage.value = scenarioLoading.value || scenarioReadyRunId.value !== state.runId
      ? '场景仍在等待 Unity 确认，请重新生成场景后再试。'
      : 'Unity WebGL 尚未就绪，暂时不能启动新任务。'
    addLog(`missionStart blocked: ${missionActionMessage.value} runId=${state.runId}`)
    return
  }
  if (resuming && !algorithmPrepared.value) {
    missionActionMessage.value = '原暂停算法实例已不可用；为避免清零进度，没有自动创建新任务。请恢复运行实例或重新生成场景。'
    addLog(`missionResume blocked: paused algorithm runtime unavailable runId=${state.runId}`)
    return
  }
  if (!algorithmPrepared.value) {
    addLog(`missionStart: preparing algorithm runId=${state.runId}`)
    if (!(await prepareExternalAlgorithm())) {
      missionActionMessage.value = algorithmPrepareError.value
        ? `算法准备失败：${algorithmPrepareError.value}`
        : '算法准备失败，请稍后重试。'
      return
    }
  }
  const initialFrameSynced = await synchronizeInitialAlgorithmFrame()
  if (state.runId !== startRunId || missionStarting.value) return
  if (!initialFrameSynced) {
    missionActionMessage.value ||= '算法首帧未返回，任务未启动，请稍后重试。'
    addLog(`missionStart blocked: ${missionActionMessage.value}`)
    return
  }
  if (!resuming && enemyTrajectoryStartBlock.value) {
    missionActionMessage.value = enemyTrajectoryStartBlock.value
    return
  }
  missionStarting.value = true
  try {
    await controlAlgorithmRun(state.runId, resuming ? 'resume' : 'start')
    state.mission = 'RUNNING'
    startMissionClock(resuming)
    missionActionMessage.value = !unityReady.value && resuming
      ? '算法已继续；Unity 展示恢复后会同步最新画面。'
      : '算法已启动。'
    addLog(
      `algorithm coordinates: FLEET_LOCAL_ENU`
      + ` origin=(${fleetOriginEnu.eastM},${fleetOriginEnu.northM},${fleetOriginEnu.upM})`,
    )
    send('missionStart', { runtimeMode: 'VIRTUAL_SIMULATION', runId: state.runId })
    startAlgorithmPolling()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!resuming && /停止|stop|not found|不存在/i.test(message)) {
      algorithmPrepared.value = false
      algorithmPreparePromise = null
      addLog(`algorithm process unavailable, rebuilding runId=${state.runId}`)
      if (await prepareExternalAlgorithm() && state.runId === startRunId) {
        const retryInitialFrameSynced = await synchronizeInitialAlgorithmFrame()
        if (!retryInitialFrameSynced) {
          addLog(`missionStart retry blocked: algorithm sequence=1 is not available`)
          return
        }
        try {
          await controlAlgorithmRun(state.runId, 'start')
          state.mission = 'RUNNING'
          startMissionClock(resuming)
          send('missionStart', { runtimeMode: 'VIRTUAL_SIMULATION', runId: state.runId })
          startAlgorithmPolling()
          return
        } catch (retryError) {
          addLog(
            `missionStart retry failed: ${
              retryError instanceof Error ? retryError.message : String(retryError)
            }`,
          )
          return
        }
      }
    }
    missionActionMessage.value = `启动失败：${message}`
    addLog(`missionStart failed: ${message}`)
  } finally {
    missionStarting.value = false
  }
}

async function pauseMission() {
  if (state.mission !== 'RUNNING') return
  try {
    await controlAlgorithmRun(state.runId, 'pause')
    state.mission = 'PAUSED'
    pauseMissionClock()
    stopAlgorithmPolling()
    send('missionPause', { runtimeMode: 'VIRTUAL_SIMULATION', runId: state.runId })
  } catch (error) {
    addLog(`missionPause failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function toggleWebglExpanded() {
  webglExpanded.value = !webglExpanded.value
}

function exitExpandedView() {
  webglExpanded.value = false
  void nextTick(() => expandButton.value?.focus())
}

function handleExpandedEscape(event: KeyboardEvent) {
  if (event.key === 'Escape' && webglExpanded.value && props.active) {
    event.preventDefault()
    exitExpandedView()
  }
}

async function stopMission() {
  pendingTerminalSequence.value = null
  pendingTerminalStatus.value = null
  try {
    if (algorithmPrepared.value) await controlAlgorithmRun(state.runId, 'stop')
    state.mission = 'STOPPED'
    pauseMissionClock()
    algorithmPrepared.value = false
    clearRuntimeRecovery()
    algorithmPreparePromise = null
    stopAlgorithmPolling()
    currentAlgorithmFrame.value = null
    send('missionStop', { runtimeMode: 'VIRTUAL_SIMULATION', runId: state.runId })
  } catch (error) {
    addLog(`missionStop failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function resetMission() {
  commandCameraDirector.cancel()
  commandReturnCamera = null
  clearTimeout(recoveryTimer)
  clearTimeout(scenarioAckTimer)
  clearTacticalNotices()
  savedScenario = null
  latestPoseBatch = null
  clearRuntimeRecovery()
  recoveringScene.value = false
  simulationRuntime.recoveryError.value = ''
  stopAlgorithmPolling()
  if (algorithmPrepared.value) {
    try {
      await controlAlgorithmRun(state.runId, 'cancel')
    } catch (error) {
      addLog(`algorithm reset warning: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  state.mission = 'STOPPED'
  resetMissionClock()
  pendingTerminalSequence.value = null
  pendingTerminalStatus.value = null
  state.sequence = 0
  algorithmPrepared.value = false
  algorithmPreparePromise = null
  previousAlgorithmPoses = new Map()
  currentAlgorithmFrame.value = null
  plannedScenarioPoses.value = []
  registeredVoiceRunId.value = null
  initialScenarioPoses.value = []
  scenarioReadyRunId.value = null
  sceneImportedTrajectory.value = undefined
  scenarioLoading.value = false
  sceneSetupError.value = ''
  selectedDevice.value = ''
  cameraFollowDevice.value = ''
  addLog('missionReset: 清理算法、轨迹和 Unity 运行实例')
  send('missionReset', { runtimeMode: 'VIRTUAL_SIMULATION', runId: state.runId })
  unityPanel.value?.reload()
}

async function applyAlgorithmFrame(
  frame: AlgorithmRuntimeFrame,
  force = false,
) {
  if (!force && frame.sequence <= state.sequence) return
  const adapted = adaptScenarioFrame(frame, previousAlgorithmPoses)
  previousAlgorithmPoses = adapted.nextState
  currentAlgorithmFrame.value = frame
  consumeTacticalEvents(frame)
  state.sequence = frame.sequence
  const trackedPose = adapted.payload.vehicles.find((pose) => pose.deviceCode === 'UAV-001')
  const targetPose = adapted.payload.targets[0]
  addLog(
    `algorithm frame: sequence=${frame.sequence}`
    + (trackedPose
      ? ` UAV-001 pos=(${trackedPose.eastM.toFixed(2)},`
        + `${trackedPose.northM.toFixed(2)},${trackedPose.upM.toFixed(2)})`
        + ` heading=${trackedPose.headingDeg.toFixed(1)}`
      : '')
    + (targetPose
      ? ` ${targetPose.deviceCode} pos=(${targetPose.eastM.toFixed(2)},`
        + `${targetPose.northM.toFixed(2)},${targetPose.upM.toFixed(2)})`
      : ''),
  )
  send('applyPoseBatch', { ...adapted.payload, runId: state.runId })
  if (frame.terminalStatus) {
    const terminal = frame.terminalStatus.toUpperCase()
    const confirmedTerminal = terminal === 'COMPLETED'
      ? 'COMPLETED'
      : terminal === 'FAILED'
        ? 'FAILED'
        : terminal
    if (state.mission === confirmedTerminal) {
      // The voice/runtime context can confirm the backend terminal state before
      // this in-flight frame finishes applying. Never move the page backwards
      // from that authoritative terminal state into COMPLETING.
      pendingTerminalSequence.value = null
      pendingTerminalStatus.value = null
      algorithmPrepared.value = false
      stopAlgorithmPolling()
      addLog(`mission terminal already confirmed: ${terminal} sequence=${frame.sequence}`)
    } else {
      pendingTerminalSequence.value = frame.sequence
      pendingTerminalStatus.value = terminal
      state.mission = 'COMPLETING'
      stopAlgorithmPolling()
      addLog(
        `mission terminal pending Unity apply: ${terminal}`
        + ` sequence=${frame.sequence}`
        + ` ${String(frame.metrics.terminalReason ?? '')}`,
      )
    }
  }
}

function usesImportedEnemyTrajectory(frame: AlgorithmRuntimeFrame, file: { fileName: string }) {
  const intent = frame.metrics.enemyIntent as Record<string, unknown> | undefined
  return intent?.source === 'IMPORTED_REPLAY' && intent.fileName === file.fileName
    && intent.mode === enemyIntentConfig.value.mode
}

async function synchronizeInitialAlgorithmFrame(): Promise<boolean> {
  const runId = state.runId
  try {
    const frames = await fetchAlgorithmFrames(runId, 0)
    if (state.runId !== runId) return false
    const firstFrame = [...frames]
      .filter(frame => frame.runId === runId && frame.sequence > 0)
      .sort((left, right) => right.sequence - left.sequence)[0]

    if (!firstFrame) {
      addLog(`algorithm initial frame unavailable: runId=${state.runId}`)
      return false
    }
    const trajectory = sceneImportedTrajectory.value
    if (trajectory && !usesImportedEnemyTrajectory(firstFrame, trajectory)) {
      missionActionMessage.value = `当前算法未使用「${trajectory.fileName}」，请重新生成场景。`
      return false
    }

    await applyAlgorithmFrame(firstFrame, true)
    const targetPose = adaptScenarioFrame(firstFrame, new Map()).payload.targets[0]
    addLog(
      `latest preview pose synchronized before missionStart`
      + (targetPose
        ? ` ${targetPose.deviceCode}=(${targetPose.eastM.toFixed(2)},${targetPose.northM.toFixed(2)},${targetPose.upM.toFixed(2)})`
        : ' mission target=missing'),
    )
    return true
  } catch (error) {
    addLog(
      `algorithm initial frame failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
    return false
  }
}

async function pollAlgorithmFrame() {
  if (
    algorithmPollInFlight
    || Date.now() < nextFramePollAt
    || (
      state.mission !== 'RUNNING'
      && !(state.mission === 'STOPPED')
    )
    || !algorithmPrepared.value
    || !unityReady.value
    || scenarioLoading.value
    || recoveringScene.value
  ) return
  algorithmPollInFlight = true
  const polledRunId = state.runId
  try {
    const frames = await fetchAlgorithmFrames(polledRunId, state.sequence)
    if (polledRunId !== state.runId) return
    frameFailures.value = 0
    frameConnectionError.value = ''
    nextFramePollAt = 0
    for (const frame of frames) {
      await applyAlgorithmFrame(frame)
    }
  } catch (error) {
    if (polledRunId !== state.runId) return
    frameFailures.value++
    const delay = Math.min(10000, 500 * 2 ** Math.min(frameFailures.value - 1, 5))
    nextFramePollAt = Date.now() + delay
    frameConnectionError.value = `仿真帧连接异常，画面保留最后状态；${delay / 1000} 秒后重试，不会重发控制指令。`
    if (frameFailures.value === 1) addLog(`algorithm frame failed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    algorithmPollInFlight = false
  }
}

function startAlgorithmPolling() {
  stopAlgorithmPolling()
  nextFramePollAt = 0
  frameFailures.value = 0
  frameConnectionError.value = ''
  void pollAlgorithmFrame()
  algorithmPollTimer = window.setInterval(() => {
    void pollAlgorithmFrame()
  }, 100)
}

function stopAlgorithmPolling() {
  if (algorithmPollTimer !== null) {
    window.clearInterval(algorithmPollTimer)
    algorithmPollTimer = null
  }
}

const cameraDeviceCodes = computed(() => [...new Set(
  (initialScenarioPoses.value.length ? initialScenarioPoses.value : plannedScenarioPoses.value)
    .filter(pose => pose.valid !== false && /^(UAV|USV)-\d+$/i.test(pose.deviceCode))
    .map(pose => pose.deviceCode),
)])
const sceneDeviceCodes = computed(() => {
  // Keep the generated scene membership while the next configuration is edited.
  // Targets are scene objects, but never communication nodes.
  if (initialScenarioPoses.value.length || plannedScenarioPoses.value.length) {
    return [...new Set((initialScenarioPoses.value.length ? initialScenarioPoses.value : plannedScenarioPoses.value)
      .filter(pose => pose.valid !== false
        && (!pose.deviceType || pose.deviceType === 'UAV' || pose.deviceType === 'USV')
        && /^(UAV|USV)-\d+$/i.test(pose.deviceCode))
      .map(pose => pose.deviceCode))]
  }
  if (currentAlgorithmFrame.value) {
    return [...new Set(currentAlgorithmFrame.value.agents
      .filter(agent => agent.type === 'UAV' || agent.type === 'USV')
      .map(agent => agent.code))]
  }
  const previewCodes = (type: 'UAV' | 'USV', count: number) => Array.from(
    { length: Number.isFinite(count) ? Math.max(0, Math.min(3, Math.trunc(count))) : 0 },
    (_, index) => `${type}-${String(index + 1).padStart(3, '0')}`,
  )
  return [...previewCodes('UAV', state.uavCount), ...previewCodes('USV', state.usvCount)]
})
const simulationTargets = computed(() => (currentAlgorithmFrame.value?.targets ?? [])
  .filter(target => target.visible !== false || target.state === 'CAPTURED')
  .map(target => ({
    id: target.code,
    label: target.type === 'ESCORT_TARGET' ? '护航目标' : '敌船',
    state: target.state || '未上报',
  })))
const compactNodeRows = computed(() => buildNodeCommunicationRows(
  sceneDeviceCodes.value, nodeMonitor.nodes.value, nodeMonitor.now.value,
  nodeMonitor.observedAt.value, nodeMonitor.available.value,
))
const observedDeviceLabel = computed(() => (cameraMode.value === 'device-follow' ? cameraFollowDevice.value : '')
  || selectedDevice.value || cameraTargetDevice.value || '未选择')
const observedDeviceType = computed(() => observedDeviceLabel.value.startsWith('UAV') ? '无人机'
  : observedDeviceLabel.value.startsWith('USV') ? '无人艇' : '')
function selectMonitoringDevice(deviceCode: string) {
  if (sceneDeviceCodes.value.includes(deviceCode)) selectedDevice.value = deviceCode
}
const cameraTargetDevice = computed(() => cameraDeviceCodes.value.includes(selectedDevice.value)
  ? selectedDevice.value : cameraDeviceCodes.value[0] ?? '')
const cameraControlsReady = computed(() => unityReady.value && !scenarioLoading.value
  && !recoveringScene.value && scenarioReadyRunId.value === state.runId)
const escortRanges = ref(true)
const ringMaster = ref(true)
const ringVisible = reactive({ outer: true, inner: true })
// Display metres. The two synthetic convergence examples span radii of 31–32 m.
const ringRadius = reactive({ outer: 168, inner: 32 })
// Keep a partially typed radius across incoming pose frames until the edit is committed.
const ringDraft = reactive<Record<'inner' | 'outer', number | string>>({ ...ringRadius })
const ringKeys = ['outer', 'inner'] as const
const ringNames = computed(() => ({
  toggle: intentLabels.value?.ui_zh?.range_rings_toggle?.trim() || '范围参考圈',
  outer: intentLabels.value?.ui_zh?.outer_ring_label?.trim() || '外层范围',
  inner: intentLabels.value?.ui_zh?.inner_ring_label?.trim() || '内层范围',
}))
function changeRingRadius(key: typeof ringKeys[number], event: Event) {
  const input = event.target as HTMLInputElement
  if (input.validity.valid && Number.isFinite(input.valueAsNumber)) ringRadius[key] = input.valueAsNumber
  ringDraft[key] = ringRadius[key]
  input.value = String(ringRadius[key])
}
const referenceScene = computed(() => intentState.value?.model === 'double_99')
watch([cameraControlsReady, referenceScene, unityPanel, () => state.runId, ringMaster,
  () => ringVisible.outer, () => ringVisible.inner, () => ringRadius.outer, () => ringRadius.inner],
([ready, active, panel, runId, enabled, outer, inner, outerM, innerM]) => {
  if (ready && active) panel?.postToUnity?.('referenceRings', { runId, enabled, outer, inner, outerM, innerM })
}, { immediate: true })
const showEscortRanges = computed(() => escortRanges.value && intentState.value?.model !== 'double_99')
const supportsEscortRanges = computed(() => isEscortAlgorithm.value &&
  unityBridge.channels.VIRTUAL_FLEET.capabilities?.includes('escort-ranges'))
watch([cameraControlsReady, showEscortRanges, supportsEscortRanges, unityPanel], ([ready, visible, escort, panel]) => {
  if (ready && escort) panel?.setEscortRanges?.(visible)
}, { immediate: true })
const cameraStatus = computed(() => {
  if (cameraFeedback.value) return cameraFeedback.value
  if (!unityReady.value) return '等待画面连接'
  if (!cameraControlsReady.value) return '等待场景就绪'
  if (commandFocusActive.value) return cameraMode.value === 'device-follow'
    ? `指令定位 ${cameraFollowDevice.value} · 5 秒后恢复视角`
    : '指令节点 · 5 秒后恢复视角'
  if (cameraMode.value === 'device-follow') return `持续跟随 ${cameraFollowDevice.value}`
  if (supportsEscortRanges.value && showEscortRanges.value) return '内圈 · 打击范围 56 m　外圈 · 攻击范围 168 m'
  return cameraDeviceCodes.value.length ? '全局视角' : '全局视角 · 暂无可跟随设备'
})

function requestCamera(mode: 'overview' | 'device-follow', deviceCode = '', automatic = false) {
  const requestId = mode === 'overview'
    ? send('setCameraMode', { mode })
    : send('selectDevice', { deviceCode })
  if (!requestId) {
    cameraFeedback.value = '视角切换未发送，请等待画面连接后重试'
    return
  }
  cameraInteractionRevision += 1
  latestCameraRequestId = requestId
  issuedCameraRequests.add(requestId)
  if (issuedCameraRequests.size > 128) issuedCameraRequests.delete(issuedCameraRequests.values().next().value!)
  if (automatic) {
    automaticCameraRequests.add(requestId)
    if (automaticCameraRequests.size > 64) {
      automaticCameraRequests.delete(automaticCameraRequests.values().next().value!)
    }
  }
  cameraFeedback.value = ''
  cameraMode.value = mode
  cameraFollowDevice.value = mode === 'device-follow' ? deviceCode : ''
  if (deviceCode) selectedDevice.value = deviceCode
}

function showOverviewCamera() {
  requestCamera('overview', '', true)
}

const commandCameraDirector = createSingleDeviceCameraDirector({
  focusDurationMs: 5000,
  onFocusChange: active => { commandFocusActive.value = active },
  focus: deviceCode => requestCommandCamera('focusCommand', [deviceCode]),
  focusGroup: deviceCodes => requestCommandCamera('focusCommand', deviceCodes),
  overview: () => requestCommandCamera('restoreCommandCamera'),
})

function requestCommandCamera(type: 'focusCommand' | 'restoreCommandCamera', deviceCodes: string[] = []) {
  const requestId = send(type, { deviceCodes })
  if (!requestId) return
  if (type === 'focusCommand') {
    commandReturnCamera ??= { mode: cameraMode.value, deviceCode: selectedDevice.value, followDevice: cameraFollowDevice.value }
    cameraMode.value = deviceCodes.length === 1 ? 'device-follow' : 'overview'
    cameraFollowDevice.value = deviceCodes.length === 1 ? deviceCodes[0]! : ''
    if (deviceCodes.length === 1) selectedDevice.value = deviceCodes[0]!
  } else if (commandReturnCamera) {
    cameraMode.value = commandReturnCamera.mode
    selectedDevice.value = commandReturnCamera.deviceCode
    cameraFollowDevice.value = commandReturnCamera.followDevice
    commandReturnCamera = null
  }
  latestCameraRequestId = requestId
  issuedCameraRequests.add(requestId)
  automaticCameraRequests.add(requestId)
  cameraInteractionRevision += 1
  if (issuedCameraRequests.size > 128) issuedCameraRequests.delete(issuedCameraRequests.values().next().value!)
  if (automaticCameraRequests.size > 64) automaticCameraRequests.delete(automaticCameraRequests.values().next().value!)
}

function setOverviewCamera() {
  if (!cameraControlsReady.value) return
  commandCameraDirector.cancel()
  commandReturnCamera = null
  requestCamera('overview')
}

function followSelectedDevice() {
  if (!cameraControlsReady.value || !cameraTargetDevice.value) return
  commandCameraDirector.cancel()
  commandReturnCamera = null
  requestCamera('device-follow', cameraTargetDevice.value)
}

function followNodeDevice(deviceCode: string) {
  if (!cameraControlsReady.value || !cameraDeviceCodes.value.includes(deviceCode)) return
  selectedDevice.value = deviceCode
  followSelectedDevice()
}

function trackNodeBarResize() {
  if (cameraViewActive.value) window.dispatchEvent(new CustomEvent('unity-runtime-track'))
}

function endNodeBarResize() {
  unityPanel.value?.endViewportTransition()
  trackNodeBarResize()
}

function chooseCameraDevice(event: Event) {
  const deviceCode = (event.target as HTMLSelectElement).value
  if (!cameraControlsReady.value || !cameraDeviceCodes.value.includes(deviceCode)) return
  selectedDevice.value = deviceCode
  followSelectedDevice()
}

watch(() => ({
  execution: voiceControlStore.execution,
  proposal: voiceControlStore.proposal,
  context: voiceControlStore.context,
  algorithmRunId: String(state.runId),
  deviceCodes: plannedScenarioPoses.value.map(pose => pose.deviceCode),
  sceneKey: `${presentationUnityInstanceId.value}:${presentationSceneRevision.value}`,
  ready: cameraViewActive.value && isSingleDeviceAlgorithm.value && unityReady.value
    && scenarioReadyRunId.value === state.runId && !scenarioLoading.value && !recoveringScene.value,
}), input => {
  if (!input.ready && commandFocusActive.value) cameraMode.value = 'overview'
  commandCameraDirector.observe(input)
}, { deep: true, immediate: true })

onActivated(() => { cameraViewActive.value = true })
onDeactivated(() => {
  webglExpanded.value = false
  // Do not leave a temporary close-up active in the cached Unity renderer.
  if (commandFocusActive.value && unityReady.value) requestCommandCamera('restoreCommandCamera')
  cameraViewActive.value = false
  commandCameraDirector.cancel()
  commandReturnCamera = null
})

// Registration lasts as long as the cached business view, not its activation.
const runtimeEvents = { ready: onUnityReady, loading: onUnityLoading, message: onUnityMessage, error: onUnityError }
simulationRuntime.events = runtimeEvents
simulationRuntime.requested.value = true
watch(webglExpanded, () => window.dispatchEvent(new CustomEvent('unity-runtime-track')))
let lastVoiceVisualStateVersion = -1
watch(
  () => [
    voiceControlStore.context?.algorithmRunId ?? '',
    voiceControlStore.context?.stateVersion ?? -1,
    voiceControlStore.context?.state ?? '',
  ] as const,
  async ([algorithmRunId, stateVersion, runtimeState]) => {
    if (algorithmRunId !== String(state.runId) || stateVersion === lastVoiceVisualStateVersion) return
    lastVoiceVisualStateVersion = stateVersion
    if (runtimeState === 'LOST') {
      if (restoreAuthoritativeTerminalSnapshot()) return
      algorithmPrepared.value = false
      state.mission = 'STOPPED'
      pauseMissionClock()
      stopAlgorithmPolling()
      frameFailures.value = 0
      frameConnectionError.value = '算法运行进程已结束，已保留最后画面。请点击“生成场景”创建新运行；未自动恢复或重发指令。'
      send('missionStop', { runtimeMode: 'VIRTUAL_SIMULATION', runId: state.runId })
      addLog(`voice runtime synchronized: LOST stateVersion=${stateVersion}; last picture preserved`)
    } else if (runtimeState === 'RUNNING') {
      const resuming = state.mission === 'PAUSED'
      state.mission = 'RUNNING'
      algorithmPrepared.value = true
      await synchronizeInitialAlgorithmFrame()
      startMissionClock(resuming)
      send('missionStart', { runtimeMode: 'VIRTUAL_SIMULATION', runId: state.runId })
      startAlgorithmPolling()
      addLog(`voice runtime synchronized: RUNNING stateVersion=${stateVersion}`)
    } else if (runtimeState === 'PAUSED') {
      state.mission = 'PAUSED'
      pauseMissionClock()
      stopAlgorithmPolling()
      send('missionPause', { runtimeMode: 'VIRTUAL_SIMULATION', runId: state.runId })
      addLog(`voice runtime synchronized: PAUSED stateVersion=${stateVersion}`)
    } else if (['STOPPED', 'COMPLETED', 'FAILED'].includes(runtimeState)) {
      state.mission = runtimeState === 'COMPLETED' ? 'COMPLETED' : runtimeState === 'FAILED' ? 'FAILED' : 'STOPPED'
      pendingTerminalSequence.value = null
      pendingTerminalStatus.value = null
      algorithmPrepared.value = false
      pauseMissionClock()
      stopAlgorithmPolling()
      send('missionStop', { runtimeMode: 'VIRTUAL_SIMULATION', runId: state.runId })
      addLog(`voice runtime synchronized: ${runtimeState} stateVersion=${stateVersion}`)
    }
  },
  { immediate: true },
)
window.addEventListener('pagehide', persistRuntimeRecovery)

onMounted(() => {
  if (openTrajectory) {
    void nextTick(() => intentPanel.value?.scrollIntoView?.({ block: 'start' }))
  }
  window.addEventListener('keydown', handleEscortKey)
  window.addEventListener('keydown', handleExpandedEscape)
  window.addEventListener('message', handleEscortFrameKey)
  if (!controlDrawer.value || typeof ResizeObserver === 'undefined') return
  // In the stacked layout, controls can move the stage without resizing it.
  // Observe the whole console so folded cards and new voice receipts both align the persistent renderer.
  controlDrawerObserver = new ResizeObserver(() => {
    if (simulationMain.value) simulationAvailableHeight.value = Math.max(0, simulationMain.value.clientHeight - 54)
    if (cameraViewActive.value) window.dispatchEvent(new CustomEvent('unity-runtime-track'))
  })
  controlDrawerObserver.observe(controlDrawer.value)
  if (simulationMain.value) controlDrawerObserver.observe(simulationMain.value)
})

onBeforeUnmount(() => {
  clearTimeout(scenarioAckTimer)
  window.removeEventListener('keydown', handleEscortKey)
  window.removeEventListener('keydown', handleExpandedEscape)
  window.removeEventListener('message', handleEscortFrameKey)
  window.removeEventListener('pagehide', persistRuntimeRecovery)
  window.clearTimeout(panelTransitionTimer)
  controlDrawerObserver?.disconnect()
  persistRuntimeRecovery()
  commandCameraDirector.dispose()
  clearTimeout(initialCameraTimer)
  clearTimeout(recoveryTimer)
  // A replaced view must not detach a newer owner's persistent renderer.
  if (simulationRuntime.events === runtimeEvents) {
    clearTacticalNotices()
    simulationRuntime.events = null
    simulationRuntime.requested.value = false
    recoveringScene.value = false
  }
  stopAlgorithmPolling()
  pauseMissionClock()
})

watch((): WorkspaceHeaderState => ({
  deviceCode: observedDeviceLabel.value,
  deviceContext: observedDeviceType.value,
  statuses: [{ label: `独立仿真 WebGL · ${unityReady.value ? 'ONLINE' : 'CONNECTING'}`, tone: unityReady.value ? 'online' : 'offline' }],
}), status => emit('workspace-status', status), { immediate: true })
</script>

<template>
  <component
    :is="props.embedded ? 'div' : ConsoleLayout"
    :class="{
      'workspace-embedded-root': props.embedded,
      'workspace-shared-content-root': props.sharedShell,
    }"
    v-bind="props.embedded ? {} : {
      title: '算法仿真',
      eyebrow: 'VIRTUAL FLEET / UNITY BRIDGE V3',
      showRefresh: false,
      defaultSidebarCollapsed: true,
      hideSidebar: true,
      immersive: true,
    }"
  >
    <div class="virtual-fleet-page vf-balanced-page" :class="{ 'vf-embedded-page': props.embedded }">
      <div
        class="vf-workbench vf-unified-workbench"
        :class="{
          'left-collapsed': leftPanelCollapsed,
          'panel-transitioning': panelTransitioning,
        }"
        @transitionend="handleWorkbenchTransitionEnd"
        @transitioncancel="handleWorkbenchTransitionCancel"
      >
        <aside ref="controlDrawer" class="vf-config-drawer" :class="{ collapsed: leftPanelCollapsed }">
          <div v-if="!props.embedded" class="vf-side-brand"><strong>UAV-USV 协同仿真平台</strong><span>算法仿真</span></div>
          <ConsoleNavigationRail
            v-if="!props.embedded"
            :collapsed="leftPanelCollapsed"
            @toggle="setLeftPanelCollapsed(!leftPanelCollapsed)"
          />
          <TaskConsoleShell
            :collapsed="leftPanelCollapsed"
            @collapse="setLeftPanelCollapsed(true)"
            @expand="setLeftPanelCollapsed(false)"
          >
            <Teleport defer to="#shared-workspace-console-content" :disabled="!props.sharedShell">
              <div v-show="props.active || !props.sharedShell" class="workspace-console-content simulation-console-content">
                <section v-if="isEscortAlgorithm && flightStandby" class="vf-flight-preparation" aria-label="无人机飞行准备">
                  <header>
                    <span class="task-console-section-title"><PlaneTakeoff :size="15" />无人机飞行准备</span>
                    <span class="vf-flight-badge">待命</span>
                  </header>
                  <div class="vf-flight-body">
                    <div v-for="uav in flightPreparationRows" :key="uav.code" class="vf-flight-row">
                      <span class="vf-flight-device"><strong>{{ uav.code }}</strong><small>{{ uav.status }}</small></span>
                      <button v-for="(label, action) in flightLabels" :key="label" class="vf-button" type="button"
                        :aria-label="`${uav.code} ${label}`" :disabled="flightCommandBusy"
                        @click="prepareFlightCommand(uav.number, action)">{{ label }}</button>
                    </div>
                    <p v-if="flightCommandMessage" role="status">{{ flightCommandMessage }}</p>
                  </div>
                </section>

                <details class="vf-scenario-config task-console-section" open>
                  <summary>
                    <span class="task-console-section-title"><LayoutGrid :size="15" />场景与任务配置</span>
                    <span class="task-console-section-meta">
                      <span>{{ state.uavCount }} UAV · {{ state.usvCount }} USV</span>
                      <ChevronRight class="task-console-section-arrow" :size="12" />
                    </span>
                  </summary>
                  <div class="vf-scenario-body">
                    <label class="vf-scenario-field">算法
                      <select v-model="algorithmSelection" :disabled="sceneLocked">
                        <option value="ESCORT_GUARD" title="智能粒球仿真护航算法">智能粒球仿真护航</option>
                        <option value="GB_SFLA_CS">GB-SFLA-CS 协同围捕</option>
                      </select>
                    </label>
                    <p class="vf-description">{{ algorithmDescription }}</p>
                    <div v-if="isEscortAlgorithm" class="vf-target-configuration">
                      <label class="vf-scenario-field">敌船数量
                        <select v-model.number="commandTargetCount" :disabled="sceneLocked || enemyIntentConfig.enabled || forwardScoutActive">
                          <option :value="1">1 艘</option>
                          <option :value="2">2 艘</option>
                        </select>
                      </label>
                      <strong class="vf-target-pill">{{ scenarioPlan.protectedCount }} 护航目标 · {{ scenarioPlan.threatCount }} 敌船</strong>
                    </div>
                    <div class="vf-plan-summary" aria-label="海域规划">
                      <span v-if="!isEscortAlgorithm">{{ scenarioPlan.threatCount }} 艘围捕目标</span>
                      <span>世界 {{ scenarioPlan.worldWidth }}×{{ scenarioPlan.worldHeight }} m</span>
                      <span>岸边出发</span>
                      <span>{{ scenarioPlan.realtimeTier === 'PHASE_TWO_REALTIME' ? '实时仿真' : '容量模式' }}</span>
                    </div>
                    <details class="vf-fleet-parameters">
                      <summary>
                        <span>编组与巡航</span>
                        <small>UAV {{ state.uavSpeed }} · USV {{ state.usvSpeed }} m/s</small>
                        <ChevronRight :size="12" aria-hidden="true" />
                      </summary>
                      <div class="vf-two-col">
                        <label class="vf-scenario-field">UAV 数量
                          <input v-model.number="state.uavCount" type="number" min="1" max="3" :disabled="sceneLocked || isEscortAlgorithm">
                        </label>
                        <label class="vf-scenario-field">USV 数量
                          <input v-model.number="state.usvCount" type="number" min="1" max="3" :disabled="sceneLocked || isEscortAlgorithm">
                        </label>
                        <label class="vf-scenario-field">UAV 巡航速度 (≤15m/s)
                          <input v-model.number="state.uavSpeed" type="number" min="0" max="15" step="0.1" :disabled="sceneLocked">
                        </label>
                        <label class="vf-scenario-field">USV 巡航速度 (≤4m/s)
                          <input v-model.number="state.usvSpeed" type="number" min="0" max="4" step="0.1" :disabled="sceneLocked">
                        </label>
                      </div>
                    </details>
                    <section v-if="isEscortAlgorithm" ref="intentPanel" class="vf-extended-modes" aria-label="扩展任务模式">
                      <div class="vf-modes-heading"><h4>扩展任务模式（互斥可选）</h4><small>生成场景前配置</small></div>
                      <EnemyIntentPanel v-model="enemyIntentConfig" :metrics="missionMetrics"
                        :labels="intentLabels" :labels-failed="labelsFailed" :needs-reload="enemyTrajectoryNeedsReload && !sceneLocked"
                        :can-respond="canConfirmResponse" :responding="intentResponsePending === state.runId"
                        :response-error="intentResponseError" @respond="applyIntentResponse"
                        :locked="sceneLocked || scenarioLoading || missionStarting"
                        :trajectory-applied="!!selectedEnemyTrajectory && !enemyTrajectoryNeedsReload && scenarioReadyRunId === state.runId"
                        @importing="importingEnemyTrajectory = $event" />
                      <ExperimentArchive v-if="runtimeRecoveryUser && (enemyIntentConfig.importedTrajectory || importedStatus)"
                        :owner="runtimeRecoveryUser" />
                      <Teleport
                        v-if="expandedTrackLayer && props.active && !simulationRuntime.recovering.value"
                        :to="expandedTrackLayer"
                        :disabled="!webglExpanded"
                      >
                        <EnemyIntentTelemetry
                          :labels="intentLabels"
                          :docked="!webglExpanded"
                          top-down
                          :frame="currentAlgorithmFrame"
                          :mission-state="simulationRuntime.missionState.value"
                          :track-history="simulationRuntime.enemyTracks.value"
                          :target-view="simulationRuntime.enemyTargetView.value"
                          :rendered-track-history="simulationRuntime.renderedEnemyTracks.value"
                        />
                      </Teleport>
                      <section class="vf-forward-scout">
                        <label class="vf-scout-switch">
                          <span>单 UAV 前方探索 <small>发现后单 USV 追击</small></span>
                          <input v-model="forwardScoutEnabled" type="checkbox" role="switch" aria-label="单 UAV 前方探索"
                            :disabled="sceneLocked || scenarioLoading" @change="generateScenario">
                        </label>
                        <div v-if="forwardScoutEnabled || forwardScoutMetrics?.enabled" class="vf-scout-body">
                          <p>生成场景后点击「前方探索」。编队就位约 3 秒后派一架 UAV 搜索，发现静止目标后由一艘 USV 追击。</p>
                          <div v-if="forwardScoutMetrics?.enabled" class="vf-scout-runtime" role="status">
                            <strong>{{ forwardScoutStatus }}</strong>
                            <p v-if="forwardScoutMetrics.message">{{ forwardScoutMetrics.message }}</p>
                            <div class="vf-scout-tags">
                              <span>侦察机 <b>{{ forwardScoutMetrics.uavCode || '—' }}</b></span>
                              <span :title="forwardScoutSceneTargetAlias ? `Unity 画面编号 ${forwardScoutSceneTargetAlias}` : undefined">
                                静止目标 <b>{{ forwardScoutMetrics.targetCode || '—' }}</b>
                              </span>
                              <span>追击艇 <b>{{ forwardScoutMetrics.usvCode || '—' }}</b></span>
                            </div>
                          </div>
                        </div>
                      </section>
                    </section>
                    <p v-if="state.uavCount > 3 || state.usvCount > 3" class="vf-note" role="status">
                      原场景只有 3 个停机坪和 3 个岸边泊位，请将两类设备数量分别设为 1–3 台后生成场景。
                    </p>
                    <p v-if="!speedValid" class="vf-error">速度超过协议上限，请修正后再开始任务。</p>
                    <p v-if="forwardScoutModeMismatch" class="vf-note" role="status">任务模式已切换，请重新生成场景。</p>
                    <p v-if="enemyTrajectoryNeedsReload && !scenarioLoading" class="vf-note" role="status">{{ enemyTrajectoryStartBlock }}</p>
                    <p v-if="sceneSetupError" class="vf-error" role="status">{{ sceneSetupError }}</p>
                    <p v-if="missionActionMessage" class="vf-action-message" role="status">{{ missionActionMessage }}</p>
                    <div class="vf-actions">
                      <button class="vf-button primary" type="button" :disabled="sceneLocked || !unityReady || scenarioLoading || importingEnemyTrajectory || missionStarting" @click="generateScenario">
                        <RefreshCw :size="15" /> 生成场景
                      </button>
                      <button class="vf-button" type="button" :disabled="!unityReady" @click="resetMission">
                        <CircleStop :size="15" /> 重置
                      </button>
                    </div>
                  </div>
                </details>
                <details class="vf-voice-config vf-scenario-config task-console-section">
                  <summary>
                    <span class="task-console-section-title"><AudioLines :size="15" />语音与文本智能控制</span>
                    <ChevronRight class="task-console-section-arrow" :size="12" />
                  </summary>
                  <VoiceP0ControlPanel
                    v-if="props.active || !props.sharedShell"
                    ref="voiceControlPanel"
                    refined
                    compact
                    :runtime-hint="voiceRuntimeHint"
                    :frame="currentAlgorithmFrame"
                    :unity-session="voiceUnitySession"
                    @presentation-message="sendPresentationMessage"
                  />
                </details>
                <NodeCommunicationPanel
                  :default-open="true"
                  :device-codes="sceneDeviceCodes"
                  :selected-device="selectedDevice"
                  :targets="simulationTargets"
                  target-source="算法仿真 · 当前场景"
                  @select="selectMonitoringDevice"
                />
              </div>
            </Teleport>
          </TaskConsoleShell>
        </aside>

        <div ref="simulationMain" class="vf-main-column">
          <header v-if="!props.embedded" class="vf-app-header">
            <div class="vf-observed-device" :class="{ usv: observedDeviceType === '无人艇' }">
              <span>当前观察设备</span><strong>{{ observedDeviceLabel }}</strong><small>{{ observedDeviceType }}</small>
            </div>
            <nav class="vf-workspace-switch" aria-label="工作空间切换">
              <RouterLink :to="{ name: 'dashboard' }">系统总览</RouterLink>
              <span class="active">算法仿真</span>
            </nav>
            <div class="vf-instance-status" :class="{ offline: !unityReady }"><i></i>独立仿真 WebGL · {{ unityReady ? 'ONLINE' : 'CONNECTING' }}</div>
          </header>
          <p v-if="frameConnectionError" class="vf-recovery-notice" role="status">
            {{ frameConnectionError }}
            <button v-if="frameFailures > 0" type="button" @click="nextFramePollAt = 0; pollAlgorithmFrame()">立即查询</button>
          </p>
        <Teleport to="body">
          <div v-show="webglExpanded && props.active" ref="expandedTrackLayer" class="vf-expanded-track-layer"></div>
          <button v-if="webglExpanded && props.active" type="button" class="vf-exit-expanded"
            @click="exitExpandedView"><Minimize2 :size="17" />返回原页面</button>
        </Teleport>
        <section class="vf-stage-panel" :class="{ expanded: webglExpanded }">
          <div class="vf-stage-top-source">
          <Teleport defer to="#shared-workspace-toolbar-content" :disabled="!props.sharedShell">
          <div v-show="props.active || !props.sharedShell" class="vf-stage-top simulation-toolbar-content">
          <div class="vf-stage-head">
            <div class="vf-mission-heading">
              <h3>海空协同任务</h3>
              <span>{{ stageCompositionLabel }}</span>
            </div>
            <div class="vf-stage-actions">
              <strong class="vf-algorithm-name">{{ isEscortAlgorithm ? '智能粒球仿真护航' : 'GB-SFLA-CS 协同围捕' }}</strong>
              <button ref="expandButton" class="vf-expand" type="button" :aria-label="webglExpanded ? '还原画面' : '放大画面'" @click="toggleWebglExpanded">
                <Minimize2 v-if="webglExpanded" :size="16" />
                <Maximize2 v-else :size="16" />
                <span>{{ webglExpanded ? '退出放大' : '放大画面' }}</span>
              </button>
            </div>
          </div>
          <div class="vf-view-toolbar">
            <div class="vf-command-actions">
              <label class="vf-playback-control" title="即时调整演示播放速度">
                <span>演示速度</span>
                <select :value="simulationPlaybackRate" aria-label="仿真演示速度"
                  :disabled="scenarioLoading || playbackRateUpdating" @change="changePlaybackRate">
                  <option :value="1">1×</option><option :value="2">2×</option><option :value="4">4×</option>
                  <option :value="8">8× 快速演示</option>
                  <option :value="16">16×</option><option :value="32">32×</option>
                </select>
              </label>
              <button class="vf-button success" type="button"
                :title="state.mission === 'PAUSED' ? '继续任务' : forwardScoutActive ? '单 UAV 前方探索' : isEscortAlgorithm ? '编队护航（H）' : '开始任务'"
                :disabled="missionActionDisabled || flightCommandBusy" @click="startMission">
                <Play :size="15" /> <span>{{ algorithmPreparing ? '准备中' : state.mission === 'PAUSED' ? '继续' : forwardScoutActive ? '前方探索' : isEscortAlgorithm ? '编队护航（H）' : '开始' }}</span>
              </button>
              <button class="vf-button" type="button" title="暂停任务" :disabled="state.mission !== 'RUNNING'" @click="pauseMission"><Pause :size="15" /><span>暂停</span></button>
              <button class="vf-button danger" type="button" title="停止任务" :disabled="state.mission === 'STOPPED'" @click="stopMission"><CircleStop :size="15" /><span>停止</span></button>
            </div>
            <div class="vf-camera-actions">
              <button v-if="referenceScene" type="button" class="vf-ring-toggle" :aria-label="ringNames.toggle"
                :title="ringNames.toggle" :class="{ active: ringMaster }" :aria-pressed="ringMaster"
                @click="ringMaster = !ringMaster"><CircleDashed :size="15" /><span>{{ ringNames.toggle }}</span></button>
              <button v-if="supportsEscortRanges && intentState?.model !== 'double_99'" type="button" aria-label="护航范围" :title="escortRanges ? '隐藏打击和攻击范围' : '显示打击和攻击范围'" :class="{ active: escortRanges }" :aria-pressed="escortRanges" :disabled="!cameraControlsReady" @click="escortRanges = !escortRanges"><CircleDashed :size="15" /><span>护航范围</span></button>
              <select aria-label="跟随目标" :value="cameraTargetDevice" :disabled="!cameraControlsReady || !cameraDeviceCodes.length" @change="chooseCameraDevice">
                <option v-if="!cameraDeviceCodes.length" value="">暂无设备</option>
                <option v-for="deviceCode in cameraDeviceCodes" :key="deviceCode" :value="deviceCode">{{ deviceCode }}</option>
              </select>
              <button type="button" aria-label="跟随设备" :title="cameraTargetDevice ? `持续跟随 ${cameraTargetDevice}` : '等待场景中的无人机或无人艇就绪'" :class="{ active: cameraMode === 'device-follow' }" :aria-pressed="cameraMode === 'device-follow'" :disabled="!cameraTargetDevice || !cameraControlsReady" @click="followSelectedDevice"><Eye :size="15" /><span>跟随设备</span></button>
              <button type="button" aria-label="全局视角" title="自动跟随编队和活动节点，拖动或缩放后可点击恢复自动取景" :class="{ active: cameraMode === 'overview' }" :aria-pressed="cameraMode === 'overview'" :disabled="!cameraControlsReady" @click="setOverviewCamera"><Globe2 :size="15" /><span>全局视角</span></button>
              <small class="vf-camera-status" :class="{ error: cameraFeedback }" role="status" aria-live="polite">{{ cameraStatus }}</small>
            </div>
          </div>
          <div v-if="sceneSetupStatus" class="vf-scene-status" :class="{ error: sceneSetupError }" role="status">
            <span>{{ sceneSetupStatus }}</span>
            <button v-if="sceneSetupError && unityReady && !recoveringScene" type="button"
              class="vf-button" :disabled="sceneLocked || scenarioLoading || importingEnemyTrajectory || missionStarting" @click="generateScenario">重新生成</button>
          </div>
          </div>
          </Teleport>
          </div>
          <Teleport defer to="#shared-workspace-viewport-content" :disabled="!props.sharedShell">
          <div
            v-show="props.active || !props.sharedShell"
            class="workspace-viewport-content simulation-viewport-content"
            :class="{ expanded: webglExpanded }"
          >
            <div class="vf-unity-stage" data-simulation-viewport></div>
            <CommandGroupSummary :metrics="missionMetrics" />
            <div class="vf-live-strip">
            <div v-if="trajectoryTask" class="vf-trajectory-task"
              :title="[trajectoryTask.phase, trajectoryTask.progress, trajectoryTask.detail].filter(Boolean).join(' · ')">
              <strong class="vf-trajectory-task-phase" role="status">{{ trajectoryTask.phase }}</strong>
              <strong v-if="trajectoryTask.progress" class="vf-trajectory-task-progress">{{ trajectoryTask.progress }}</strong>
              <strong v-if="trajectoryTask.detail" class="vf-trajectory-task-detail">{{ trajectoryTask.detail }}</strong>
            </div>
            <span v-else-if="importedStatus && intentState?.model !== 'double_99'" class="vf-imported-replay" :data-appearance="importedStatus.ended ? 'complete' : importedStatus.appearance">
              <span role="status" class="vf-imported-replay-status">
                <i aria-hidden="true"></i>
                <strong>{{ importedStatus.ended ? '轨迹回放已结束' : '已识别 · ' + importedStatus.intentName }}</strong>
                <span>{{ importedStatus.label }}</span>
              </span>
              <span v-if="importedStatus.progress" class="vf-imported-replay-progress">
                {{ !importedStatus.ended && state.mission === 'PAUSED' ? '已暂停' : '回放' }}
                {{ importedStatus.progress.current }}/{{ importedStatus.progress.total }} 帧
              </span>
              <span v-else-if="!importedStatus.ended">已观测 32/32 帧</span>
            </span>
            <span v-else><i></i>阶段 <strong>{{ importedObservation || missionPhaseLabel }}</strong></span>
            <span>可见目标 <strong>{{ visibleTargetCount }}</strong></span>
            <span v-if="isCaptureAlgorithm">行动距离 <strong>{{ Number(missionMetrics.targetTravelDistanceM ?? 0).toFixed(0) }} m</strong></span>
            <span v-else-if="intentState?.model !== 'double_99'">已捕获 <strong>{{ Number(missionMetrics.capturedThreatCount ?? 0) }}/{{ scenarioPlan.threatCount }}</strong></span>
            <span v-if="!isCaptureAlgorithm && postMissionFormationRequiredCount > 0">
              机动余量归队 <strong>{{ postMissionFormationReadyCount }}/{{ postMissionFormationRequiredCount }}</strong>
            </span>
            <span v-if="singleDeviceRuntimeNotice" class="vf-return-notice">{{ singleDeviceRuntimeNotice }}</span>
            <div v-if="referenceScene" class="vf-ring-legend" role="group" :aria-label="ringNames.toggle">
              <div v-for="key in ringKeys" :key="key" :class="key" :data-visible="ringMaster && ringVisible[key]">
                <button type="button" :aria-pressed="ringVisible[key]" :disabled="!ringMaster"
                  @click="ringVisible[key] = !ringVisible[key]">{{ ringNames[key] }}</button>
                <input type="number" v-model="ringDraft[key]" :aria-label="ringNames[key] + ' (m)'"
                  :min="key === 'outer' ? ringRadius.inner + 1 : 1" :max="key === 'outer' ? 1000 : ringRadius.outer - 1"
                  step="1" :disabled="!ringMaster" @change="changeRingRadius(key, $event)"
                  @keydown.enter="($event.target as HTMLInputElement).blur()"> m
              </div>
            </div>
            <div class="vf-target-legend" aria-label="敌我目标标识">
              <span v-if="isEscortAlgorithm" class="friendly"><i></i>我方护航船</span>
              <span class="hostile"><i></i>{{ isCaptureAlgorithm ? '围捕目标' : '敌方威胁船' }}</span>
            </div>
          </div>
          </div>
          </Teleport>
        </section>
        <Teleport defer to="#shared-workspace-bottom-content" :disabled="!props.sharedShell">
        <div
          v-show="props.active || !props.sharedShell"
          class="workspace-bottom-content simulation-bottom-content"
          :class="{ 'is-shared': props.sharedShell }"
        >
        <CompactNodeViewBar
          :rows="compactNodeRows" :selected-device="selectedDevice"
          :follow-device="cameraMode === 'device-follow' ? cameraFollowDevice : ''"
          :controls-ready="cameraControlsReady" :available-height="simulationAvailableHeight"
          :fixed-sizing="props.sharedShell"
          @select="followNodeDevice"
          @resize="trackNodeBarResize"
          @resize-start="unityPanel?.beginViewportTransition()"
          @resize-end="endNodeBarResize"
        />
        </div>
        </Teleport>
        </div>
      </div>
    </div>
  </component>
</template>

<style scoped>
.vf-scene-status { display: flex; align-items: center; gap: 8px; padding: 4px 10px; color: #a6dfd2; font-size: 11px; }
.vf-scene-status.error { color: #ffd1a1; }
.vf-playback-control { display: flex; align-items: center; gap: 5px; color: #b2d7d2; font-size: 11px; white-space: nowrap; }
.vf-playback-control select { padding: 5px; color: #8bf2d7; background: #0c2b31; border: 1px solid #37636a; border-radius: 5px; }
.workspace-embedded-root { width: 100%; height: 100%; min-width: 0; min-height: 0; }
.workspace-console-content { display: flex; min-width: 0; flex-direction: column; gap: 10px; }
.simulation-console-content {
  --vf-card: #0b2026;
  --vf-card-head: #102930;
  --vf-card-border: #1e444d;
  --vf-card-accent: #2dd4bf;
  gap: 8px;
}
.simulation-console-content .task-console-section {
  min-width: 0;
  overflow: hidden;
  border: 1px solid var(--vf-card-border);
  border-radius: 8px;
  color: #d8efeb;
  background: var(--vf-card);
}
.simulation-console-content .task-console-section > summary,
.vf-flight-preparation > header {
  display: flex;
  min-height: 38px;
  padding: 8px 9px;
  box-sizing: border-box;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  list-style: none;
  background: var(--vf-card-head);
}
.simulation-console-content .task-console-section > summary { cursor: pointer; }
.simulation-console-content .task-console-section > summary:hover { background: #163640; }
.simulation-console-content .task-console-section[open] > summary { border-bottom: 1px solid var(--vf-card-border); }
.simulation-console-content .task-console-section-title { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; font-weight: 650; }
.simulation-console-content .task-console-section-title svg { flex: none; color: var(--vf-card-accent); }
.simulation-console-content .task-console-section-meta { display: inline-flex; align-items: center; gap: 4px; font-size: 10px; color: #a1bfc4; }
.simulation-console-content .task-console-section-arrow { flex: none; color: #8ebcbf; }
.simulation-console-content details[open] > summary .task-console-section-arrow { transform: rotate(90deg); }
.simulation-console-content summary::-webkit-details-marker { display: none; }
.simulation-console-content :is(summary, button, select, input):focus-visible { outline: 2px solid var(--vf-card-accent); outline-offset: -2px; }
.vf-flight-preparation { overflow: hidden; border: 1px solid #27736f; border-radius: 8px; background: var(--vf-card); }
.vf-flight-preparation > header { border-bottom: 1px solid #27736f; background: #103338; }
.vf-flight-badge, .vf-target-pill { border: 1px solid #266664; border-radius: 999px; color: #a2f6e7; background: #113436; }
.vf-flight-badge { padding: 2px 7px; font-size: 10px; }
.vf-flight-body { display: grid; gap: 5px; padding: 8px; }
.vf-flight-row { display: grid; grid-template-columns: minmax(67px, 1.5fr) repeat(3, minmax(0, 1fr)); align-items: center; gap: 4px; }
.vf-flight-device { display: grid; gap: 2px; font: 11px/1.35 Consolas, monospace; }
.vf-flight-device small, .vf-flight-body p { margin: 0; color: #a5c9cc; font: 10px/1.4 system-ui, sans-serif; }
.vf-flight-row .vf-button { min-height: 28px; padding: 0 2px; font-size: 11px; }
.simulation-console-content .vf-button.primary {
  border-color: #54ddd2;
  color: #062328;
  background: linear-gradient(110deg, #2dd4bf, #67d7f7);
}
.simulation-console-content .vf-button.primary:hover:not(:disabled) { background: linear-gradient(110deg, #7df1df, #a1e8ff); }
.vf-voice-config > :deep(.voice-compact) { padding: 9px; }
.simulation-toolbar-content {
  width: 100%;
  height: 100%;
  min-height: 0;
  background: transparent !important;
  border: 0 !important;
}
.workspace-shared-content-root .vf-workbench.vf-unified-workbench { display: block; height: 100%; }
.workspace-shared-content-root .vf-config-drawer,
.workspace-shared-content-root .vf-stage-top-source { display: none !important; }
.workspace-shared-content-root .vf-main-column { width: 100%; height: 100%; }
.workspace-shared-content-root .vf-stage-panel { flex: 1 1 0; }
.workspace-viewport-content,
.workspace-bottom-content { box-sizing: border-box; width: 100%; height: 100%; min-width: 0; min-height: 0; }
.simulation-viewport-content { display: flex; position: relative; flex-direction: column; overflow: hidden; }
.simulation-bottom-content { flex: 0 0 auto; overflow: hidden; }
.simulation-bottom-content :deep(.cnv-bar) {
  width: 100%;
  max-width: 100%;
  border: 0;
  border-radius: 0;
  background: transparent;
}
.simulation-bottom-content.is-shared :deep(.cnv-bar) {
  height: 100% !important;
  max-height: 100%;
  flex-basis: 100% !important;
}
.simulation-viewport-content .vf-live-strip {
  box-sizing: border-box;
  flex: 0 0 34px;
  height: 34px;
  min-height: 34px;
  max-height: 34px;
  flex-wrap: nowrap;
  overflow-x: auto;
  overflow-y: hidden;
  white-space: nowrap;
}
.simulation-viewport-content.expanded {
  position: fixed;
  inset: 10px;
  z-index: 2100;
  width: auto;
  height: auto;
  background: #031015;
  border: 1px solid rgba(108,228,213,.3);
  border-radius: 8px;
  box-shadow: 0 0 0 100vmax rgba(0,0,0,.82);
}

.vf-recovery-notice { margin: 0; padding: 8px 14px; color: #ffd487; background: #253020; font-size: 12px; }
.vf-recovery-notice button { margin-left: 12px; color: inherit; background: transparent; border: 1px solid #806c42; border-radius: 4px; cursor: pointer; }
.virtual-fleet-page { display: flex; height: calc(100dvh - 70px); min-height: 0; gap: 12px; overflow: hidden; flex-direction: column; }
.vf-app-header { display: grid; min-height: 58px; padding: 0 16px; align-items: center; color: #eafffb; background: rgba(5, 20, 25, .97); border: 1px solid rgba(108, 228, 213, .17); border-radius: 8px; grid-template-columns: minmax(220px, 1fr) auto minmax(220px, 1fr); }
.vf-app-title { display: flex; align-items: baseline; gap: 14px; }
.vf-app-title span { color: #8eb8b5; font-size: 11px; font-weight: 800; letter-spacing: .05em; }
.vf-app-title strong { font-size: 19px; }
.vf-workspace-switch { display: flex; align-items: center; padding: 3px; background: #06171c; border: 1px solid rgba(108, 228, 213, .14); border-radius: 6px; }
.vf-workspace-switch a, .vf-workspace-switch span { min-width: 108px; padding: 8px 16px; color: #789d9b; font-size: 12px; font-weight: 800; text-align: center; text-decoration: none; border-radius: 4px; }
.vf-workspace-switch .active { color: #effffd; background: rgba(108, 228, 213, .12); box-shadow: inset 0 -2px #6ce4d5; }
.vf-instance-status { display: flex; justify-self: end; align-items: center; gap: 7px; color: #9fe8df; font-size: 11px; font-weight: 800; }
.vf-instance-status i, .vf-live-strip i { width: 7px; height: 7px; background: #62e4c9; border-radius: 50%; box-shadow: 0 0 9px rgba(98, 228, 201, .75); }
.vf-instance-status.offline { color: #8aa8a5; }
.vf-instance-status.offline i { background: #718987; box-shadow: none; }
.vf-workbench { --vf-left-width: clamp(238px, 15vw, 288px); --vf-right-width: clamp(248px, 15.6vw, 300px); --vf-current-left: var(--vf-left-width); --vf-current-right: var(--vf-right-width); display: grid; min-height: 0; overflow: hidden; flex: 1; gap: 12px; grid-template-rows: minmax(0, 1fr); grid-template-columns: var(--vf-current-left) minmax(0, 1fr) var(--vf-current-right); transition: grid-template-columns 240ms cubic-bezier(.22,.8,.3,1); }
.vf-workbench.left-collapsed { --vf-current-left: 44px; }
.vf-workbench.right-collapsed { --vf-current-right: 44px; }
.vf-config-drawer, .vf-inspector-drawer { position: relative; min-width: 0; min-height: 0; overflow: hidden; contain: layout paint; }
.vf-config-panel, .vf-inspector-panel, .vf-drawer-reopen { position: absolute; inset: 0; transition: opacity 150ms ease, transform 220ms cubic-bezier(.22,.8,.3,1), visibility 0s linear 0s; }
.vf-config-drawer:not(.collapsed) .vf-config-panel, .vf-inspector-drawer:not(.collapsed) .vf-inspector-panel { opacity: 1; visibility: visible; transform: translateX(0); pointer-events: auto; }
.vf-config-drawer:not(.collapsed) .vf-drawer-reopen, .vf-inspector-drawer:not(.collapsed) .vf-drawer-reopen { opacity: 0; visibility: hidden; pointer-events: none; }
.vf-config-drawer.collapsed .vf-config-panel { opacity: 0; visibility: hidden; transform: translateX(-12px); pointer-events: none; }
.vf-inspector-drawer.collapsed .vf-inspector-panel { opacity: 0; visibility: hidden; transform: translateX(12px); pointer-events: none; }
.vf-config-drawer.collapsed .vf-drawer-reopen, .vf-inspector-drawer.collapsed .vf-drawer-reopen { opacity: 1; visibility: visible; transform: translateX(0); pointer-events: auto; transition-delay: 90ms; }
.vf-panel, .vf-stage-panel { min-width: 0; color: #dff8f4; background: rgba(8, 25, 30, .94); border: 1px solid rgba(108, 228, 213, .18); border-radius: 8px; }
.vf-config-panel, .vf-inspector-panel { width: 100%; height: 100%; overflow: auto; }
.vf-config-panel { display: flex; flex-direction: column; gap: 10px; padding: 0 2px 2px 0; scrollbar-width: thin; scrollbar-color: #365451 transparent; }
.vf-config-panel > * { flex-shrink: 0; }
.vf-config-panel > .vf-panel-head { margin: 0; padding: 0 2px; }
.vf-scenario-body { display: grid; gap: 7px; padding: 9px; }
.vf-panel-head, .vf-stage-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.vf-panel-head { margin-bottom: 13px; }
.vf-panel-head > div { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 9px; min-width: 0; }
.vf-panel-head h3, .vf-panel-head span { white-space: nowrap; }
.vf-panel-head button { flex-shrink: 0; }
.vf-panel-head button, .vf-voice-collapse { display: grid; width: 28px; height: 28px; padding: 0; color: #83aaa6; cursor: pointer; place-items: center; background: transparent; border: 1px solid transparent; border-radius: 4px; }
.vf-panel-head button:hover, .vf-voice-collapse:hover { color: #6ce4d5; border-color: rgba(108, 228, 213, .28); }
.vf-panel-head h3, .vf-stage-head h3 { margin: 0; color: #effffd; font-size: 15px; }
.vf-panel-head span, .vf-stage-head span { color: #6f9697; font-size: 10px; }
.vf-drawer-reopen { display: flex; width: 100%; height: 100%; padding: 12px 0; align-items: center; gap: 12px; flex-direction: column; color: #91b8b4; cursor: pointer; background: rgba(8,25,30,.94); border: 1px solid rgba(108,228,213,.18); border-radius: 8px; }
.vf-drawer-reopen span { font-size: 11px; letter-spacing: .15em; writing-mode: vertical-rl; }
.vf-drawer-reopen:hover { color: #6ce4d5; border-color: rgba(108,228,213,.4); }
.vf-scenario-field { display: grid; gap: 3px; min-width: 0; color: #b1cfce; font-size: 10px; }
.vf-scenario-field :is(input, select) {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  min-height: 30px;
  padding: 0 6px;
  border: 1px solid var(--vf-card-border);
  border-radius: 5px;
  color: #eafffb;
  background: #081c22;
  font: inherit;
  font-size: 11px;
}
.vf-scenario-field :disabled { opacity: .55; }
.vf-two-col, .vf-target-configuration { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; }
.vf-target-configuration { grid-template-columns: minmax(0, 1fr) minmax(max-content, 1fr); align-items: end; }
.vf-target-pill { align-self: end; padding: 6px; font-size: 10px; font-weight: 600; line-height: 1.6; text-align: center; }
.vf-description, .vf-note { margin: 0; color: #a1bfc4; font-size: 10px; line-height: 1.5; }
.vf-plan-summary { display: flex; align-items: center; flex-wrap: wrap; gap: 3px 5px; padding: 5px 6px; border: 1px solid var(--vf-card-border); border-radius: 5px; background: #0d2a33; color: #a8c7cb; font-size: 10px; font-variant-numeric: tabular-nums; }
.vf-plan-summary span + span::before { content: '·'; margin-inline-end: 5px; color: #70b9b7; }
.vf-fleet-parameters { min-width: 0; border: 1px solid var(--vf-card-border); border-radius: 5px; background: #102930; }
.vf-fleet-parameters > summary { display: flex; align-items: center; gap: 5px; min-height: 30px; padding: 4px 6px; cursor: pointer; list-style: none; font-size: 10px; }
.vf-fleet-parameters summary small { margin-inline-start: auto; color: #a1bfc4; font-size: 10px; text-align: end; }
.vf-fleet-parameters summary svg { flex: none; color: #8ebcbf; }
.vf-fleet-parameters[open] summary svg { transform: rotate(90deg); }
.vf-fleet-parameters .vf-two-col { padding: 0 6px 6px; }
.vf-extended-modes { display: grid; gap: 5px; padding-top: 7px; border-top: 1px dashed var(--vf-card-border); }
.vf-extended-modes h4 { margin: 0; color: #a1bfc4; font-size: 10px; font-weight: 550; }
.vf-modes-heading { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 3px 6px; }
.vf-modes-heading small { color: #a1bfc4; font-size: 10px; }
.vf-forward-scout { min-width: 0; border: 1px solid var(--vf-card-border); border-radius: 6px; background: var(--vf-card-head); }
.vf-forward-scout:has(.vf-scout-body) { border-color: #286b66; }
.vf-scout-switch {
  display: flex;
  min-height: 34px;
  padding: 5px 8px;
  align-items: center;
  justify-content: space-between;
  gap: 5px;
  cursor: pointer;
  font-size: 11px;
  font-weight: 600;
}
.vf-scout-switch small {
  display: inline-block;
  margin-inline-start: 2px;
  padding: 0 4px;
  border-radius: 4px;
  color: #9ae1ef;
  background: #153d41;
  font: 9px/1.65 system-ui, sans-serif;
}
.vf-scout-switch input {
  appearance: none;
  position: relative;
  flex: 0 0 28px;
  width: 28px;
  height: 16px;
  margin: 0;
  border: 1px solid #42616a;
  border-radius: 999px;
  background: #081c22;
  cursor: inherit;
}
.vf-scout-switch input::before {
  content: '';
  position: absolute;
  inset: 2px auto 2px 2px;
  aspect-ratio: 1;
  border-radius: 50%;
  background: #a4bdc2;
}
.vf-scout-switch input:checked { border-color: var(--vf-card-accent); background: #15635d; }
.vf-scout-switch input:checked::before { inset-inline: auto 2px; background: #a3fff0; }
.vf-scout-switch input:disabled { opacity: .55; cursor: not-allowed; }
.vf-scout-body { display: grid; gap: 6px; margin: 0 7px 7px; padding-inline-start: 7px; border-inline-start: 2px solid var(--vf-card-accent); }
.vf-scout-body p { margin: 0; color: #a6c1c1; font-size: 10px; line-height: 1.55; overflow-wrap: anywhere; }
.vf-scout-runtime { display: grid; gap: 5px; padding: 6px; border: 1px solid #24505a; border-radius: 5px; background: #0c2932; }
.vf-scout-runtime > strong { color: #a3faea; font-size: 11px; }
.vf-scout-tags { display: flex; flex-wrap: wrap; gap: 4px; }
.vf-scout-tags span { padding: 2px 4px; border: 1px solid #24505a; border-radius: 4px; color: #b9dfe6; background: #102930; font-size: 9px; }
.vf-scout-tags b { color: #e4f5f6; font: 9px Consolas, monospace; }
.vf-actions { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px; }
.vf-actions .vf-button { min-height: 32px; font-size: 11px; }
.vf-scenario-body :is(.vf-action-message, .vf-error) { margin: 0; }
.vf-button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 34px; padding: 0 10px; color: #dff8f4; background: rgba(108, 228, 213, .06); border: 1px solid rgba(108, 228, 213, .24); border-radius: 4px; cursor: pointer; }
.vf-button, .vf-expand, .vf-camera-actions button { white-space: nowrap; }
.vf-button:hover:not(:disabled) { border-color: #6ce4d5; color: #6ce4d5; }
.vf-button.primary { color: #061113; background: #6ce4d5; border-color: #6ce4d5; font-weight: 800; }
.vf-button.success { color: #68e6a8; border-color: rgba(104, 230, 168, .45); }
.vf-button.danger { color: #ff8179; border-color: rgba(255, 129, 121, .44); }
.vf-button.capture { color: #ffcf72; border-color: rgba(255,207,114,.5); }
.vf-button:disabled { cursor: not-allowed; opacity: .4; }
.vf-error { margin-top: 10px; color: #ff8179; font-size: 11px; }
.vf-action-message { margin: 10px 0 0; color: #9fe8df; font-size: 11px; line-height: 1.5; }
.vf-stage-panel { position: relative; display: flex; height: 100%; min-height: 0; padding: 0; overflow: hidden; flex-direction: column; }
.vf-stage-head { padding: 14px 15px; border-bottom: 1px solid rgba(108, 228, 213, .15); }
.vf-stage-head > div:first-child { display: grid; gap: 3px; }
.vf-stage-head strong { color: #ffcf72; font-size: 12px; }
.vf-stage-actions { display: flex; align-items: center; gap: 10px; }
.vf-expand { display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; gap: 6px; min-height: 30px; padding: 0 9px; color: #dff8f4; background: #092027; border: 1px solid rgba(108,228,213,.3); border-radius: 4px; cursor: pointer; }
.vf-stage-panel.expanded { position: fixed; inset: 10px; z-index: 2100; display: flex; flex-direction: column; background: #031015; box-shadow: 0 0 0 100vmax rgba(0,0,0,.82); }
.vf-expanded-track-layer {
  position: fixed;
  inset: 11px 11px 45px;
  z-index: 2102;
  pointer-events: none;
}
.vf-expanded-track-layer > :deep(.intent-telemetry) { pointer-events: auto; }
.vf-exit-expanded { position: fixed; top: 20px; right: 20px; z-index: 2205; display: flex; align-items: center; gap: 7px; min-height: 40px; padding: 8px 14px; border: 1px solid #70d4c4; border-radius: 6px; background: #103c40; color: #e2fff7; font: inherit; font-size: 14px; cursor: pointer; box-shadow: 0 3px 14px #0008; }
.vf-exit-expanded:hover { background: #1a5256; }
.vf-exit-expanded:focus-visible { outline: 2px solid #a6fff2; outline-offset: 3px; }
.vf-stage-panel.expanded .vf-unity-stage { flex: 1; min-height: 0; }
.vf-stage-panel.expanded .vf-unity-stage :deep(.unity-webgl-panel) { height: 100%; }
.vf-target-legend { position: absolute; z-index: 12; top: 62px; left: 12px; display: flex; gap: 7px; padding: 6px 8px; color: #b9d5d2; pointer-events: none; background: rgba(3,16,21,.78); border: 1px solid rgba(108,228,213,.18); border-radius: 5px; backdrop-filter: blur(4px); }
.vf-target-legend span { display: inline-flex; align-items: center; gap: 5px; font-size: 10px; font-weight: 700; }
.vf-target-legend i { width: 8px; height: 8px; border: 1px solid currentColor; border-radius: 2px; }
.vf-target-legend .friendly { color: #ffd45e; }
.vf-target-legend .friendly i { background: #f05a35; box-shadow: inset 0 0 0 2px #ffd45e; }
.vf-target-legend .hostile { color: #ff8b84; }
.vf-target-legend .hostile i { background: #59666b; box-shadow: inset 0 0 0 1px #ff625b; }
.vf-unity-stage { height: 100%; min-height: 0; flex: 1; overflow: hidden; background: #031015; }
.vf-unity-stage :deep(.unity-webgl-panel) { width: 100%; height: 100%; min-height: 0; }
.vf-live-strip { display: flex; min-height: 34px; padding: 0 13px; align-items: center; flex-wrap: wrap; gap: 8px 18px; color: #7ea7a5; background: #06191f; border-top: 1px solid rgba(108,228,213,.16); border-bottom: 1px solid rgba(108,228,213,.1); font-size: 10px; }
.vf-live-strip span { display: inline-flex; align-items: center; gap: 5px; }
.vf-live-strip strong { color: #eafffb; font-size: 11px; }
.vf-trajectory-task {
  display: flex; align-items: baseline; flex: 0 1 auto; min-width: 0; gap: 10px; white-space: nowrap;
}
.vf-live-strip .vf-trajectory-task strong { font-size: 18px; line-height: 1.2; }
.vf-trajectory-task .vf-trajectory-task-phase { color: #80efda; }
.vf-live-strip .vf-trajectory-task .vf-trajectory-task-progress { font-size: 15px; font-variant-numeric: tabular-nums; }
.vf-trajectory-task-detail { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.vf-ring-legend { display: flex; align-items: center; gap: 16px; margin-left: auto; white-space: nowrap; }
.vf-ring-legend > div { display: flex; align-items: center; gap: 4px; --ring: #45dcff; }
.vf-ring-legend .inner { --ring: #ff825a; }
.vf-ring-legend button { display: inline-flex; align-items: center; gap: 6px; border: 0; background: transparent;
  padding: 4px 1px; font: inherit; font-size: 11px; color: #ddf1f2; cursor: pointer; }
.vf-ring-legend button::before { content: ''; width: 24px; border-top: 2px dashed var(--ring); }
.vf-ring-legend [data-visible="false"] button { opacity: .52; text-decoration: line-through; }
.vf-ring-legend input { width: 48px; height: 21px; padding: 0 2px; border: 1px solid #31515a; border-radius: 4px;
  background: #0d2931; color: var(--ring); font: 11px monospace; text-align: center; }
.vf-ring-legend button:disabled { cursor: default; }
.vf-ring-legend input:disabled { opacity: .5; }
.vf-ring-legend button:focus-visible, .vf-ring-legend input:focus-visible { outline: 1px solid var(--ring); }
.vf-live-strip .vf-imported-replay { --replay-accent: #80efda; gap: 10px; color: #b6d6d4; white-space: nowrap; }
.vf-imported-replay[data-appearance="guard"] { --replay-accent: #ffcf72; }
.vf-imported-replay[data-appearance="capture"] { --replay-accent: #ffb1ba; }
.vf-imported-replay[data-appearance="complete"] { --replay-accent: #9df0b5; }
.vf-imported-replay .vf-imported-replay-status { gap: 7px; }
.vf-imported-replay .vf-imported-replay-status i { flex: none; background: var(--replay-accent); box-shadow: none; }
.vf-imported-replay .vf-imported-replay-status strong { color: var(--replay-accent); }
.vf-imported-replay-progress { padding-inline-start: 10px; border-inline-start: 1px solid #31525a; font-variant-numeric: tabular-nums; }
.vf-command-actions { grid-area: commands; }
.vf-camera-actions { grid-area: cameras; justify-self: end; flex-wrap: wrap; justify-content: flex-end; }
.vf-command-actions, .vf-camera-actions { display: flex; align-items: center; gap: 7px; }
.vf-command-actions .vf-button { margin: 0; }
.vf-camera-actions button { display: inline-flex; min-height: 32px; padding: 0 9px; align-items: center; justify-content: center; flex-shrink: 0; gap: 5px; color: #b8d8d4; cursor: pointer; background: #081e24; border: 1px solid rgba(108,228,213,.22); border-radius: 4px; font-size: 10px; }
.vf-camera-actions button.active, .vf-camera-actions button:hover:not(:disabled) { color: #6ce4d5; border-color: rgba(108,228,213,.5); }
.vf-camera-actions button:disabled { cursor: not-allowed; opacity: .38; }
.vf-camera-actions select { min-width: 92px; min-height: 32px; padding: 0 5px; color: #b8d8d4; background: #081e24; border: 1px solid rgba(108,228,213,.22); border-radius: 4px; font-size: 10px; }
.vf-camera-actions select:disabled { opacity: .38; }
.vf-camera-status { flex-basis: 100%; color: #8fb4b2; font-size: 10px; text-align: right; overflow-wrap: anywhere; }
.vf-camera-status.error { color: #ff8179; }
.vf-inspector-panel { padding: 0; border-radius: 16px; border-color: #243c42; background: #0d1e23; scrollbar-width: thin; scrollbar-color: #365451 transparent; }
.vf-voice-collapse { position: absolute; top: 18px; right: 12px; z-index: 3; }
.vf-voice-collapse:focus-visible { outline: 2px solid #73e2cd; outline-offset: 3px; }
.vf-live-strip .vf-return-notice { color: #ffcf72; }
@media (max-width: 1500px) {
  .vf-workbench { --vf-left-width: 220px; --vf-right-width: 232px; gap: 9px; }
  .vf-workbench.left-collapsed { --vf-current-left: 42px; }
  .vf-workbench.right-collapsed { --vf-current-right: 42px; }
  .vf-app-title span { display: none; }
  .vf-app-header { min-height: 52px; }
  .vf-workspace-switch a, .vf-workspace-switch span { min-width: 90px; padding: 7px 12px; }
  .vf-command-actions, .vf-camera-actions { gap: 5px; }
  .vf-command-actions .vf-button { width: 32px; padding: 0; }
  .vf-command-actions .vf-button span { display: none; }
  .vf-camera-actions button { width: 32px; padding: 0; justify-content: center; }
  .vf-camera-actions button span { display: none; }
  .vf-stage-actions > strong, .vf-expand span { display: none; }
  .vf-expand { width: 32px; padding: 0; justify-content: center; }
  .vf-unity-stage, .vf-unity-stage :deep(.unity-webgl-panel) { min-height: clamp(300px, calc(100vh - 330px), 650px); }
}
@media (max-width: 1500px) and (min-width: 1201px) {
  .vf-unity-stage, .vf-unity-stage :deep(.unity-webgl-panel) { min-height: 0; }
}
@media (max-width: 1200px) {
  .virtual-fleet-page { height: auto; min-height: calc(100dvh - 70px); overflow: visible; }
  .vf-app-header { grid-template-columns: 1fr auto; }
  .vf-workspace-switch { display: none; }
  .vf-workbench, .vf-workbench.left-collapsed, .vf-workbench.right-collapsed, .vf-workbench.left-collapsed.right-collapsed { overflow: visible; grid-template-columns: minmax(210px, 240px) minmax(440px, 1fr); grid-template-rows: auto; }
  .vf-inspector-drawer { grid-column: 1 / -1; min-height: 320px; }
  .vf-inspector-panel { max-height: 420px; }
  .vf-camera-actions button { width: auto; padding: 0 9px; }
  .vf-camera-actions button span { display: inline; }
}
@media (max-width: 800px) {
  .vf-app-header { grid-template-columns: 1fr; gap: 8px; padding: 10px 12px; }
  .vf-instance-status { justify-self: start; }
  .vf-workbench, .vf-workbench.left-collapsed, .vf-workbench.right-collapsed, .vf-workbench.left-collapsed.right-collapsed { grid-template-columns: 1fr; }
  .vf-config-drawer, .vf-inspector-drawer { grid-column: auto; }
  .vf-drawer-reopen { min-height: 42px; flex-direction: row; justify-content: center; }
  .vf-drawer-reopen span { writing-mode: horizontal-tb; }
  .vf-unity-stage, .vf-unity-stage :deep(.unity-webgl-panel) { min-height: 380px; }
  .vf-two-col { grid-template-columns: 1fr; }
  .vf-stage-actions strong { display: none; }
  .vf-command-actions, .vf-camera-actions { justify-content: center; }
  .vf-command-actions .vf-button { width: auto; padding: 0 10px; }
  .vf-command-actions .vf-button span { display: inline; }
  .vf-camera-actions { grid-column: auto; justify-self: center; }
}
@media (max-height: 850px) and (min-width: 1201px) {
  .virtual-fleet-page { height: calc(100dvh - 70px); min-height: 0; gap: 8px; }
  .vf-app-header { min-height: 46px; }
  .vf-workbench { gap: 8px; }
  .vf-panel-head { margin-bottom: 8px; }
  .vf-stage-head { padding: 9px 12px; }
  .vf-unity-stage, .vf-unity-stage :deep(.unity-webgl-panel) { min-height: 0; }
  .vf-live-strip { min-height: 29px; }
}
@media (min-width: 2200px) {
  .vf-workbench { --vf-left-width: 310px; --vf-right-width: 320px; gap: 16px; }
  .vf-app-header { min-height: 64px; padding-right: 22px; padding-left: 22px; }
  .vf-stage-head { padding: 16px 18px; }
  .vf-camera-actions button { min-height: 36px; padding: 0 12px; font-size: 11px; }
}
@container workspace (max-width: 1099px) {
  .virtual-fleet-page { height: auto; min-height: calc(100dvh - 40px); overflow: visible; }
  .vf-app-header { grid-template-columns: minmax(0, 1fr) auto; gap: 8px; padding-block: 10px; }
  .vf-workspace-switch { display: flex; }
  .vf-instance-status { grid-column: 1 / -1; justify-self: start; }
  .vf-workbench, .vf-workbench.left-collapsed, .vf-workbench.right-collapsed, .vf-workbench.left-collapsed.right-collapsed {
    overflow: visible; grid-template-columns: var(--vf-current-left) minmax(0, 1fr); grid-template-rows: auto;
  }
  .vf-inspector-drawer { grid-column: 1 / -1; min-height: 0; }
  .vf-inspector-panel { position: relative; height: auto; max-height: none; }
  .vf-inspector-drawer.collapsed .vf-inspector-panel { position: absolute; }
  .vf-inspector-drawer.collapsed .vf-drawer-reopen { position: relative; height: 42px; }
  .vf-unity-stage, .vf-unity-stage :deep(.unity-webgl-panel) { min-height: 340px; }
  .vf-inspector-drawer.collapsed .vf-drawer-reopen { min-height: 42px; flex-direction: row; justify-content: center; }
  .vf-inspector-drawer.collapsed .vf-drawer-reopen span { writing-mode: horizontal-tb; }
  .vf-stage-actions { flex-wrap: wrap; }
}
@container workspace (max-width: 700px) {
  .vf-app-header { grid-template-columns: minmax(0, 1fr); }
  .vf-workbench, .vf-workbench.left-collapsed, .vf-workbench.right-collapsed, .vf-workbench.left-collapsed.right-collapsed { grid-template-columns: minmax(0, 1fr); }
  .vf-config-drawer, .vf-inspector-drawer { grid-column: 1; }
  .vf-config-panel { position: relative; height: auto; max-height: 560px; }
  .vf-config-drawer.collapsed .vf-config-panel { position: absolute; }
  .vf-config-drawer.collapsed .vf-drawer-reopen { position: relative; height: 42px; }
  .vf-drawer-reopen { min-height: 42px; flex-direction: row; justify-content: center; }
  .vf-drawer-reopen span { writing-mode: horizontal-tb; }
  .vf-camera-actions, .vf-command-actions { justify-self: stretch; flex-wrap: wrap; justify-content: center; }
  .vf-stage-head { flex-wrap: wrap; gap: 8px; }
}
/* Keep scene tools compact while giving the voice workflow its own readable space. */
.virtual-fleet-page { gap: 7px; }
.vf-app-header { min-height: 46px; padding: 0 12px; }
.vf-app-title strong { font-size: 16px; }
.vf-workspace-switch a, .vf-workspace-switch span { padding: 6px 12px; font-size: 11px; }
.vf-workbench { --vf-left-width: clamp(240px, 18vw, 280px); --vf-right-width: clamp(350px, 26vw, 390px); gap: 12px; }
.vf-panel-head { margin-bottom: 8px; }
.vf-panel-head h3, .vf-stage-head h3 { font-size: 13px; }
.vf-stage-head { padding: 8px 10px; }
.vf-live-strip { min-height: 28px; }
@container workspace (min-width: 1100px) {
  .virtual-fleet-page { height: calc(100dvh - 40px); min-height: 0; overflow: hidden; }
  .vf-app-header { grid-template-columns: minmax(0, 1fr) auto; padding-block: 4px; gap: 4px; }
  .vf-instance-status { grid-column: auto; justify-self: end; }
  .vf-workspace-switch { display: none; }
  .vf-workbench, .vf-workbench.left-collapsed, .vf-workbench.right-collapsed, .vf-workbench.left-collapsed.right-collapsed {
    --vf-left-width: clamp(240px, 18vw, 280px); --vf-right-width: clamp(350px, 26vw, 390px);
    overflow: hidden; grid-template-columns: var(--vf-current-left) minmax(0, 1fr) var(--vf-current-right); grid-template-rows: minmax(0, 1fr);
  }
  .vf-inspector-drawer { grid-column: auto; min-height: 0; }
  .vf-inspector-panel { position: absolute; height: 100%; max-height: none; }
  .vf-inspector-drawer.collapsed .vf-drawer-reopen { position: absolute; height: 100%; flex-direction: column; }
  .vf-inspector-drawer.collapsed .vf-drawer-reopen span { writing-mode: vertical-rl; }
  .vf-unity-stage, .vf-unity-stage :deep(.unity-webgl-panel) { min-height: 0; }
  .vf-camera-actions button { width: 28px; padding: 0; }
  .vf-camera-actions button span { display: none; }
}
@container workspace (min-width: 1100px) {
  .vf-app-header { grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); }
  .vf-workspace-switch { display: flex; }
}
@media (min-width: 1201px) { .vf-unity-stage, .vf-unity-stage :deep(.unity-webgl-panel) { min-height: 0; } }

/* Layout A: navigation and all controls share one console; the stage keeps the remaining space. */
.virtual-fleet-page { height: calc(100dvh - 36px); min-height: 0; overflow: hidden; }
.vf-workbench.vf-unified-workbench {
  --vf-rail-width: 46px;
  --vf-left-width: clamp(340px, 25vw, 380px);
  --vf-current-left: var(--vf-left-width);
  grid-template-columns: var(--vf-current-left) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  overflow: hidden;
  gap: 12px;
}
.vf-workbench.vf-unified-workbench.left-collapsed { --vf-current-left: calc(var(--vf-rail-width) + 28px); }
.vf-unified-workbench .vf-config-drawer {
  display: grid;
  grid-template-columns: var(--vf-rail-width) minmax(0, 1fr);
  grid-column: auto;
  border: 1px solid rgba(108, 228, 213, .18);
  border-radius: 8px;
  background: #091c21;
}
.vf-unified-workbench .vf-config-panel {
  position: absolute;
  inset: 0 0 0 var(--vf-rail-width);
  width: auto;
  height: 100%;
  max-height: none;
  padding: 0 10px 12px;
  gap: 10px;
  overscroll-behavior: contain;
}
.vf-unified-workbench .vf-panel-head { min-height: 44px; padding: 0; }
.vf-unified-workbench .vf-stage-panel { min-width: 0; }
.vf-unified-workbench .vf-unity-stage,
.vf-unified-workbench .vf-unity-stage :deep(.unity-webgl-panel) { min-height: 0; }
.vf-unified-workbench .vf-command-actions .vf-button { width: auto; padding: 0 10px; font-size: 12px; }
.vf-unified-workbench .vf-command-actions .vf-button span { display: inline; }
.vf-unified-workbench .vf-camera-actions button { width: 32px; height: 32px; padding: 0; }
.vf-unified-workbench .vf-camera-actions button span { display: none; }

@container workspace (max-width: 760px) {
  .virtual-fleet-page { height: auto; min-height: calc(100dvh - 36px); overflow: visible; }
  .vf-workbench.vf-unified-workbench,
  .vf-workbench.vf-unified-workbench.left-collapsed {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto auto;
    overflow: visible;
  }
  .vf-unified-workbench .vf-config-panel {
    position: relative;
    grid-column: 2;
    inset: auto;
    height: auto;
    max-height: 540px;
  }
  .vf-unified-workbench .vf-config-drawer.collapsed { height: 48px; grid-template-columns: minmax(0, 1fr); }
  .vf-unified-workbench .vf-config-drawer.collapsed .vf-config-panel { position: absolute; inset: 0 0 0 var(--vf-rail-width); }
  .vf-unified-workbench .vf-config-drawer.collapsed :deep(.console-navigation-rail) {
    width: 100%; height: 48px; flex-direction: row; gap: 8px; padding: 5px;
    overflow: auto hidden; border-right: 0; scrollbar-width: none;
  }
  .vf-unified-workbench .vf-config-drawer.collapsed :deep(.rail-navigation),
  .vf-unified-workbench .vf-config-drawer.collapsed :deep(.rail-footer) { flex-direction: row; gap: 4px; }
  .vf-unified-workbench .vf-config-drawer.collapsed :deep(.rail-footer) {
    margin-top: 0; margin-left: auto; padding-top: 0; border-top: 0;
  }
  .vf-unified-workbench .vf-stage-panel { height: 660px; min-height: 480px; }
  .vf-unified-workbench .vf-stage-panel.expanded { height: auto; min-height: 0; }
  .vf-unified-workbench .vf-command-actions,
  .vf-unified-workbench .vf-camera-actions { justify-content: center; justify-self: stretch; flex-wrap: wrap; }
  .vf-unified-workbench .vf-camera-status { text-align: center; }
}
@media (prefers-reduced-motion: reduce) {
  .vf-workbench.vf-unified-workbench, .vf-unified-workbench .vf-config-panel { transition: none; }
}
/* Balanced simulation workspace: only this view changes, never the overview. */
.virtual-fleet-page.vf-balanced-page { height: calc(100dvh - 36px); min-height: 620px; overflow: hidden; }
.vf-balanced-page .vf-workbench.vf-unified-workbench {
  --vf-left-width: clamp(286px, 20vw, 365px);
  grid-template-columns: var(--vf-current-left) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  gap: 10px; overflow: hidden;
}
.vf-balanced-page .vf-config-drawer { grid-template-rows: 47px minmax(0, 1fr); }
.vf-side-brand { grid-column: 1 / -1; display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 0 12px; border-bottom: 1px solid #28464d; white-space: nowrap; }
.vf-side-brand strong { color: #d8f0ec; font-size: 12px; }
.vf-side-brand span { color: #81aab2; font-size: 10px; }
.vf-balanced-page .vf-config-panel { position: absolute; inset: 47px 0 0 var(--vf-rail-width); width: auto; height: calc(100% - 47px); max-height: none; padding: 0 9px 12px; }
.vf-balanced-page .vf-config-drawer > :deep(.console-navigation-rail) { grid-row: 2; }
.vf-balanced-page .vf-config-drawer.collapsed { grid-template-rows: minmax(0, 1fr); }
.vf-balanced-page .vf-config-drawer.collapsed .vf-side-brand { display: none; }
.vf-balanced-page .vf-config-drawer.collapsed > :deep(.console-navigation-rail) { grid-row: 1; }
@container workspace (min-width: 761px) {
  .vf-balanced-page:not(.vf-embedded-page) .vf-config-drawer.collapsed > :deep(.task-console-reopen) {
    inset-inline-start: var(--vf-rail-width);
    width: auto;
  }
}
.vf-main-column { display: flex; flex-direction: column; gap: 8px; min-width: 0; min-height: 0; overflow: hidden; }
.vf-balanced-page .vf-app-header { display: flex; flex: 0 0 auto; min-height: 46px; padding: 5px 12px; gap: 10px; justify-content: space-between; }
.vf-observed-device { display: flex; align-items: center; gap: 8px; min-width: 0; font-size: 10px; color: #8eb4ba; }
.vf-observed-device strong { color: #ffcf72; font-size: 13px; white-space: nowrap; }
.vf-observed-device.usv strong { color: #ef888c; }
.vf-observed-device small { font-size: 10px; }
.vf-balanced-page .vf-workspace-switch { display: flex; flex-shrink: 0; }
.vf-balanced-page .vf-workspace-switch a, .vf-balanced-page .vf-workspace-switch span { min-width: 78px; padding: 5px 10px; font-size: 10px; }
.vf-balanced-page .vf-instance-status { flex-shrink: 0; font-size: 10px; }
.vf-balanced-page .vf-stage-panel { height: auto; min-height: 0; flex: 1 1 0; display: flex; flex-direction: column; }
.vf-stage-top { display: flex; flex: 0 0 auto; align-items: center; justify-content: space-between; flex-wrap: wrap; background: linear-gradient(100deg, #112b32, #091e27); border-bottom: 1px solid #24434b; }
.vf-balanced-page .vf-stage-head { flex: 0 0 auto; min-height: 52px; padding: 9px 12px; flex-wrap: nowrap; gap: 8px; background: linear-gradient(100deg, #112b32, #091e27); }
.vf-balanced-page .vf-stage-top .vf-stage-head { flex: 1; border-bottom: 0; background: transparent; }
.vf-balanced-page .vf-stage-top .vf-view-toolbar { border: 0; background: transparent; }
.vf-balanced-page .vf-mission-heading { min-width: 0; }
.vf-balanced-page .vf-stage-head h3 { font-size: 17px; }
.vf-balanced-page .vf-mission-heading > span { font-size: 10px; }
.vf-balanced-page .vf-stage-actions { min-width: 0; gap: 10px; }
.vf-balanced-page .vf-stage-actions > .vf-algorithm-name { display: block; color: #9cc4c7; font-size: 11px; font-weight: 500; }
.vf-view-toolbar { flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 6px 12px; padding: 6px 12px; border-bottom: 1px solid #24434b; background: #0a2027; }
.vf-balanced-page .vf-command-actions { flex-shrink: 0; }
.vf-balanced-page .vf-view-toolbar .vf-button { min-height: 29px; padding: 0 9px; font-size: 11px; }
.vf-balanced-page .vf-camera-actions { min-width: 0; display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 6px; }
.vf-balanced-page .vf-camera-actions button { width: auto; height: 29px; min-height: 29px; padding: 0 8px; }
.vf-balanced-page .vf-camera-actions button span { display: inline; }
.vf-balanced-page .vf-camera-actions select { min-height: 29px; }
.vf-balanced-page .vf-camera-status { flex-basis: auto; font-size: 10px; }
.vf-balanced-page .vf-target-legend { position: static; flex: 0 0 auto; border: 0; border-radius: 0; padding: 0; background: transparent; }
.vf-balanced-page .vf-target-legend i { box-shadow: none; }
.vf-balanced-page .vf-unity-stage { height: auto; min-height: 180px; flex: 1 1 0; }
.vf-balanced-page .vf-live-strip {
  /* Telemetry must not resize the canvas and trigger camera reframing.
     Keep one stable row; narrow layouts can scroll to the remaining metrics. */
  box-sizing: border-box; flex: 0 0 34px; height: 34px; min-height: 34px; max-height: 34px;
  padding: 4px 12px; gap: 6px 15px; flex-wrap: nowrap;
  overflow-x: auto; overflow-y: hidden; white-space: nowrap; scrollbar-width: thin;
  scrollbar-color: #3d6b6b #081e24;
}
.vf-balanced-page .vf-live-strip::-webkit-scrollbar { height: 4px; }
.vf-balanced-page .vf-live-strip::-webkit-scrollbar-track { background: #081e24; }
.vf-balanced-page .vf-live-strip::-webkit-scrollbar-thumb { background: #3d6b6b; border-radius: 2px; }
.vf-balanced-page .vf-live-strip > span { flex-shrink: 0; }
.vf-balanced-page .vf-return-notice { line-height: 1.5; }
.vf-balanced-page .vf-stage-panel.expanded { position: fixed; inset: 10px; height: auto; min-height: 0; }
.vf-balanced-page .vf-stage-panel.expanded .vf-unity-stage { min-height: 0; }
.vf-balanced-page .vf-recovery-notice { flex-shrink: 0; border: 1px solid #4d5641; border-radius: 5px; font-size: 11px; line-height: 1.5; }
@container workspace (max-width: 1350px) {
  .vf-balanced-page .vf-workbench.vf-unified-workbench { --vf-left-width: 305px; }
  .vf-balanced-page .vf-instance-status { max-width: 145px; }
  .vf-balanced-page .vf-observed-device > small { display: none; }
  .vf-balanced-page .vf-camera-status { flex-basis: 100%; }
  .vf-balanced-page .vf-stage-top .vf-camera-status:not(.error) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
}
@container workspace (max-width: 1100px) {
  .virtual-fleet-page.vf-balanced-page { min-height: 700px; }
  .vf-balanced-page .vf-workbench.vf-unified-workbench { --vf-left-width: 286px; }
  .vf-balanced-page .vf-app-header { flex-wrap: wrap; gap: 5px; }
  .vf-balanced-page .vf-instance-status { max-width: none; width: 100%; font-size: 9px; }
  .vf-balanced-page .vf-stage-head h3 { font-size: 15px; }
  .vf-balanced-page .vf-view-toolbar { padding: 5px 8px; gap: 6px; }
  .vf-balanced-page .vf-stage-top .vf-view-toolbar { width: 100%; }
  .vf-balanced-page .vf-camera-actions button { width: 29px; padding: 0; }
  .vf-balanced-page .vf-camera-actions button span { display: none; }
}
@container workspace (max-width: 760px) {
  .virtual-fleet-page.vf-balanced-page { height: auto; min-height: 0; overflow: visible; }
  .vf-balanced-page .vf-workbench.vf-unified-workbench { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto auto; overflow: visible; }
  .vf-balanced-page .vf-config-drawer { grid-template-columns: var(--vf-rail-width) minmax(0, 1fr); }
  .vf-balanced-page .vf-config-panel { position: relative; grid-column: 2; grid-row: 2; inset: auto; height: auto; max-height: 450px; }
  .vf-balanced-page .vf-config-drawer.collapsed { height: 48px; grid-template-columns: minmax(0, 1fr); }
  .vf-balanced-page .vf-config-drawer.collapsed .vf-config-panel { position: absolute; inset: 0 0 0 var(--vf-rail-width); }
  .vf-balanced-page .vf-main-column { height: max(720px, calc(100dvh - 24px)); }
  .vf-balanced-page .vf-app-header { padding: 7px 9px; }
  .vf-balanced-page .vf-workspace-switch a, .vf-balanced-page .vf-workspace-switch span { min-width: 61px; padding-inline: 6px; }
  .vf-balanced-page .vf-observed-device { gap: 5px; font-size: 9px; }
  .vf-balanced-page .vf-observed-device strong { font-size: 11px; }
  .vf-balanced-page .vf-stage-head { padding: 8px; }
  .vf-balanced-page .vf-stage-actions > .vf-algorithm-name { max-width: 110px; font-size: 10px; }
  .vf-balanced-page .vf-view-toolbar { flex-wrap: wrap; }
  .vf-balanced-page .vf-view-toolbar .vf-camera-actions { flex: 1; justify-content: flex-end; }
  .vf-balanced-page .vf-view-toolbar .vf-command-actions { justify-content: flex-start; }
  .vf-balanced-page .vf-view-toolbar .vf-button { padding-inline: 7px; }
  .vf-balanced-page .vf-live-strip { padding: 6px 8px; gap: 5px 10px; }
}
/* Only the external logo, system navigation and header move into the shared shell.
   Keep the task console and every simulation control in their original work area. */
.virtual-fleet-page.vf-embedded-page {
  height: 100%;
  min-height: 0;
}
.vf-embedded-page .vf-workbench.vf-unified-workbench {
  --vf-left-width: var(--workspace-console-width, clamp(238px, calc(20vw - 48px), 317px));
  gap: var(--workspace-column-gap, 10px);
}
.vf-embedded-page .vf-workbench.vf-unified-workbench.left-collapsed { --vf-current-left: 48px; }
.vf-embedded-page .vf-config-drawer {
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
}
.vf-embedded-page .vf-config-panel,
.vf-embedded-page .vf-config-drawer.collapsed .vf-config-panel {
  inset: 0;
  height: 100%;
}
@container workspace (max-width: 1350px) {
  .vf-embedded-page .vf-workbench.vf-unified-workbench {
    --vf-left-width: var(--workspace-console-width, 257px);
  }
}
@container workspace (max-width: 1100px) {
  .vf-embedded-page .vf-workbench.vf-unified-workbench {
    --vf-left-width: var(--workspace-console-width, 238px);
  }
}
@container workspace (max-width: 760px) {
  .virtual-fleet-page.vf-embedded-page { height: auto; min-height: 0; }
  .vf-embedded-page .vf-config-panel { position: relative; grid-column: 1; grid-row: 1; height: auto; }
  .vf-embedded-page .vf-config-drawer.collapsed .vf-config-panel { position: absolute; }
  .vf-embedded-page .vf-config-drawer.collapsed .vf-drawer-reopen { position: relative; flex-direction: row; height: 48px; }
  .vf-embedded-page .vf-config-drawer.collapsed .vf-drawer-reopen span { writing-mode: horizontal-tb; }
}

/* Embedded overview and simulation use the same external stage geometry. */
.vf-embedded-page .vf-main-column { gap: var(--workspace-panel-gap, 8px); }
.vf-embedded-page .vf-stage-top {
  box-sizing: border-box;
  flex: 0 0 var(--workspace-stage-toolbar-height, auto);
  height: var(--workspace-stage-toolbar-height, auto);
  min-height: 0;
  overflow: hidden;
}
.vf-embedded-page [data-test="compact-node-view-bar"] {
  height: var(--workspace-footer-height, auto) !important;
  flex-basis: var(--workspace-footer-height, auto) !important;
  overflow: hidden;
}
.vf-camera-actions button.vf-ring-toggle.active { color: #7cecdf; background: #133d40; border-color: #378d86; }
@media (min-width: 1320px) {
  .vf-view-toolbar .vf-camera-actions button.vf-ring-toggle { width: auto; padding-inline: 9px; }
  .vf-view-toolbar .vf-camera-actions button.vf-ring-toggle span { display: inline; font-size: 11px; }
}
</style>
