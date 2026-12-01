<script setup lang="ts">
import { computed } from 'vue'
import { intentNames, intentProbabilities } from '@/utils/enemyIntentPresentation'

export interface EnemyIntentConfig {
  enabled: boolean
  mode: 'manual' | 'automatic'
  scenario: string
}
const props = defineProps<{
  modelValue: EnemyIntentConfig
  metrics?: Record<string, unknown>
  locked?: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [value: EnemyIntentConfig] }>()
function update(patch: Partial<EnemyIntentConfig>) {
  emit('update:modelValue', { ...props.modelValue, ...patch })
}
const result = computed(() => props.metrics?.enemyIntent as Record<string, unknown> | undefined)
const statusLabel = computed(() => ({
  WAITING: props.metrics?.startupState === 'forming' ? '正在编队，完成后开始观测' : '等待编队护航后观测',
  OBSERVING: '正在观测双敌艇轨迹',
  RECOGNIZED: '编队意图已识别', ERROR: '识别未完成', CANCELLED: '观测已取消',
})[String(result.value?.status)] ?? '生成场景后生效')
const actionLabel = computed(() => ({
  escort: '护航监视', guard: '守卫拦阻', capture: '协同围捕',
})[String(result.value?.responseAction)] ?? '')
const awaitingOperator = computed(() => result.value?.status === 'RECOGNIZED'
  && result.value.mode !== 'automatic' && !result.value.operatorOverride)
const responseStatus = computed(() => {
  if (result.value?.operatorOverride) return '人工接管'
  if (awaitingOperator.value) return '等待人工指令'
  if (result.value?.pendingAction) return `${actionLabel.value} · 等待进入感知范围后执行`
  return '自动处置' + (actionLabel.value ? ` · ${actionLabel.value}` : '')
})
const probabilities = computed(() => intentProbabilities(result.value?.probabilities))
const names = intentNames
// Recorded top scores from the existing five-sample replay demonstration.
const replayResults = Object.entries({
  assembly: '97.1%', evasion: '90.9%', strike: '49.0%', surveillance: '79.8%', tracking: '74.2%',
})
const pipelineStage = computed(() => result.value?.status === 'RECOGNIZED'
  ? 3
  : result.value?.status === 'OBSERVING' ? 1 : 0)
const stages = computed(() => ['编队准备', '轨迹观测', '模型判别',
  awaitingOperator.value ? '等待指令' : result.value?.pendingAction ? '等待感知' : '策略响应',
])
</script>

<template>
  <details class="enemy-intent-panel task-console-section" open>
    <summary>敌艇意图识别 <small>双艇轨迹回放</small></summary>
    <div class="enemy-intent-body">
      <label class="enemy-intent-enable">
        <input type="checkbox" :checked="modelValue.enabled" :disabled="locked"
          @change="update({ enabled: ($event.target as HTMLInputElement).checked })">
        启用 GBCSSFLA + 意图识别
      </label>
      <template v-if="modelValue.enabled">
        <p>两艘敌艇共享编队意图，观测 32 帧后识别。修改配置后生成场景，再点击“编队护航”。</p>
        <label>处置方式
          <select :value="modelValue.mode" :disabled="locked" aria-label="意图识别处置方式"
            @change="update({ mode: ($event.target as HTMLSelectElement).value as EnemyIntentConfig['mode'] })">
            <option value="manual">识别后手动处置</option>
            <option value="automatic">识别后自动处置</option>
          </select>
        </label>
        <label>演示轨迹
          <select :value="modelValue.scenario" :disabled="locked" aria-label="意图识别演示轨迹"
            @change="update({ scenario: ($event.target as HTMLSelectElement).value })">
            <option value="random">随机测试轨迹</option>
            <option v-for="(name, code) in names" :key="code" :value="code">{{ name }}样本</option>
          </select>
        </label>
        <p class="enemy-intent-note">样本类别仅用于选择演示数据，识别结果由模型给出。自动处置：打击→围捕，跟踪/规避→守卫，其余→护航监视。</p>
      </template>
      <details class="enemy-intent-reference enemy-intent-dataset">
        <summary>数据集说明</summary>
        <p>当前演示使用原 CSV 的测试会话回放，模型输出 5 类意图。</p>
        <p>上海大学的说明记载了另一套仿真数据集，共 11 类、33 个变体和 99 个样本。11 月 30 日资料包只提供了该数据集的文字说明。</p>
      </details>
      <details class="enemy-intent-reference enemy-intent-history">
        <summary>历史识别结果</summary>
        <p>以下概率来自原五类测试轨迹的单次回放，每类展示一个样本。</p>
        <dl>
          <div v-for="[code, score] in replayResults" :key="code">
            <dt>{{ names[code] }}</dt><dd>{{ score }}</dd>
          </div>
        </dl>
      </details>
      <div v-if="result?.enabled" class="enemy-intent-result" role="status" aria-live="polite">
        <ol class="enemy-intent-pipeline" aria-label="意图识别阶段">
          <li v-for="(stage, index) in stages" :key="stage" :aria-current="index === pipelineStage ? 'step' : undefined"
            :class="{ completed: index < pipelineStage, current: index === pipelineStage }">
            <i>{{ index < pipelineStage ? '✓' : index + 1 }}</i><span>{{ stage }}</span>
          </li>
        </ol>
        <strong>{{ statusLabel }}</strong>
        <template v-if="result.status === 'OBSERVING' || result.status === 'WAITING'">
          <progress :value="Number(result.progress ?? 0)" max="100" aria-label="敌艇意图观测进度" />
          <span>{{ result.observedFrames ?? 0 }}/{{ result.windowLength ?? 32 }} 帧</span>
        </template>
        <template v-if="result.status === 'RECOGNIZED'">
          <div class="enemy-intent-recognized">{{ result.intentName }} <span>{{ (Number(result.confidence) * 100).toFixed(1) }}%</span></div>
          <span>{{ responseStatus }}</span>
          <small v-if="awaitingOperator">可在下方“语音控制”中输入或说出处置指令。</small>
          <div class="enemy-intent-probabilities">
            <div v-for="item in probabilities" :key="item.code" :class="{ winner: item.code === result.intent }">
              <span>{{ item.name }} {{ (item.value * 100).toFixed(1) }}%</span>
              <div class="probability-track"><i :style="{ width: `${item.value * 100}%` }" /></div>
            </div>
          </div>
          <small v-if="probabilities[0] && probabilities[1] && probabilities[0].value - probabilities[1].value < .1">前两类概率接近，请结合轨迹观察。</small>
          <small v-if="result.replayEnded">原轨迹已结束，处置继续</small>
        </template>
        <span v-if="result.status === 'ERROR'" class="enemy-intent-error">{{ result.error }}</span>
        <small>数据来源：原包测试集回放 · 非实机在线识别</small>
      </div>
    </div>
  </details>
</template>

<style scoped>
.enemy-intent-panel { margin: 10px 0; border: 1px solid #315254; border-radius: 8px; background: #11282cd9; color: #d7eeed; }
summary { padding: 11px 12px; cursor: pointer; font-size: 13px; font-weight: 600; }
summary small { color: #9ebdbd; font-size: 10px; font-weight: 400; margin-left: 8px; }
.enemy-intent-body { padding: 0 12px 12px; display: grid; gap: 9px; }
label { display: grid; gap: 6px; font-size: 12px; }
.enemy-intent-enable { display: flex; align-items: center; gap: 8px; }
select { width: 100%; padding: 8px; border-radius: 5px; border: 1px solid #38575b; background: #173237; color: #e6f6f4; }
input { accent-color: #6cddc2; }
p, small { margin: 0; color: #a6c1c1; font-size: 11px; line-height: 1.6; }
.enemy-intent-note { color: #8faeb0; }
.enemy-intent-reference { border-top: 1px solid #315254; padding-top: 7px; }
.enemy-intent-reference summary { color: #b6d7d6; padding: 0; font-size: 11px; }
.enemy-intent-reference p { margin-top: 5px; }
.enemy-intent-history dl { display: grid; gap: 4px; margin: 7px 0 0; font-size: 11px; }
.enemy-intent-history dl div { display: flex; justify-content: space-between; }
.enemy-intent-history dd { margin: 0; font-variant-numeric: tabular-nums; }
.enemy-intent-result { display: grid; gap: 7px; padding-top: 9px; border-top: 1px solid #315254; font-size: 12px; }
progress { width: 100%; accent-color: #6cddc2; }
.enemy-intent-recognized { color: #83e3ce; font-size: 18px; }
.enemy-intent-recognized span { font-size: 13px; margin-left: 8px; }
.enemy-intent-probabilities { display: grid; gap: 7px; color: #a6c1c1; font-size: 10px; }
.enemy-intent-probabilities>div { display: grid; gap: 4px; }
.enemy-intent-probabilities .winner { color: #8bf2d7; }
.probability-track { height: 4px; overflow: hidden; background: #23434b; border-radius: 4px; }
.probability-track i { display: block; height: 100%; background: #5e8a9c; transition: width .6s ease; }
.winner .probability-track i { background: #78e9ca; }
.enemy-intent-pipeline { display: grid; grid-template-columns: repeat(4,1fr); margin: 0 0 7px; padding: 0; list-style: none; gap: 4px; }
.enemy-intent-pipeline li { display: grid; gap: 5px; justify-items: center; color: #668e96; font-size: 9px; }
.enemy-intent-pipeline i { display: grid; place-items: center; width: 21px; height: 21px; border: 1px solid #31525e; border-radius: 50%; font-style: normal; }
.enemy-intent-pipeline .completed { color: #91c6be; }
.enemy-intent-pipeline .current { color: #a7ffe4; }
.enemy-intent-pipeline .current i { border-color: #76e3c8; background: #1a4f48; box-shadow: 0 0 10px #72dfc525; }
@media(prefers-reduced-motion:reduce) { .probability-track i { transition: none; } }
.enemy-intent-error { color: #ffb9a8; }
</style>
