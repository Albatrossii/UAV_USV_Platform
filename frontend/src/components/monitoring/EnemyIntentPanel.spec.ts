import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import EnemyIntentPanel from './EnemyIntentPanel.vue'

const labels = {
  class_display_zh: { CLASS_08: '类别八' },
  preset_display_zh: { PRESET_01: '样本甲', PRESET_10: '样本乙' },
  stage_display_zh: { MODE_ARC_FORMATION: '第一段', MODE_COOP_CONVERGE: '第二段', MODE_SHOW_RESULT: '第三段' },
  ui_zh: {
    simulation_11: '11 类仿真', simulation_commands: '准备', confirm_response: '确认执行', formation_converge: '协同收敛队形',
    source_preset: '预设轨迹', source_sensor: '场景感知', sensor_live: '实时', waiting_response: '等待确认',
    classifying: '模型判别中', response_running: '播放中', stages: '阶段', frames: '帧', synthetic: '合成数据',
  },
}
const prediction = {
  enabled: true, status: 'RECOGNIZED', model: 'double_99', class_id: 'CLASS_08', confidence: .784,
  source: 'DATASET_REPLAY', synthetic: true, observedFrames: 32, windowLength: 32, stageIndex: 0,
  stages: ['MODE_ARC_FORMATION', 'MODE_COOP_CONVERGE', 'MODE_SHOW_RESULT'], responseAction: 'converge',
}

describe('EnemyIntentPanel', () => {
  it('omits the dataset and historical results disclosures', () => {
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: false, mode: 'manual', scenario: 'random' },
    } })
    expect(wrapper.find('.enemy-intent-dataset').exists()).toBe(false)
    expect(wrapper.find('.enemy-intent-history').exists()).toBe(false)
    expect(wrapper.get('[role="switch"]').attributes('aria-label')).toBe('敌艇意图识别')
    expect(wrapper.find('[aria-label="预设轨迹选择"]').exists()).toBe(false)
    expect(wrapper.find('[role="status"]').exists()).toBe(false)
  })

  it('emits the selected mode and fixture without inventing a model result', async () => {
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: true, mode: 'manual', scenario: 'random' },
    } })
    expect(wrapper.text()).toContain('处置策略')
    await wrapper.get('[aria-label="意图识别处置方式"]').setValue('automatic')
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toEqual({
      enabled: true, mode: 'automatic', scenario: 'random',
    })
    expect(wrapper.find('[role="status"]').exists()).toBe(false)
  })

  it('uses eleven externally named presets in the main panel and emits the observation source', async () => {
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: true, mode: 'manual', scenario: 'PRESET_01' }, labels,
    } })
    const select = '[aria-label="预设轨迹选择"]'
    expect(wrapper.text()).toContain('11 类仿真')
    expect(wrapper.text()).not.toMatch(/5 类仿真|11 类离线回看/)
    expect(wrapper.get(select).findAll('option').map(option => option.element.value)).toEqual([
      'random', ...Array.from({ length: 11 }, (_, i) => 'PRESET_' + String(i + 1).padStart(2, '0')),
    ])
    expect(wrapper.get('option[value="PRESET_01"]').text()).toBe('样本甲')
    expect(wrapper.get('option[value="PRESET_10"]').text()).toBe('样本乙')
    expect(wrapper.get('option[value="PRESET_11"]').text()).toBe('PRESET_11')
    expect(wrapper.text()).toContain('外部轨迹导入（CSV / JSON）')
    await wrapper.get('input[value="sensor"]').setValue()
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toMatchObject({ trajectorySource: 'sensor' })
    await wrapper.setProps({ modelValue: { enabled: true, mode: 'manual', scenario: 'PRESET_01', trajectorySource: 'sensor' } })
    expect(wrapper.find(select).exists()).toBe(false)
    await wrapper.get('input[value="preset"]').setValue()
    expect(wrapper.emitted('update:modelValue')?.[1]?.[0]).toMatchObject({ trajectorySource: 'preset' })
    await wrapper.setProps({ modelValue: { enabled: true, mode: 'manual', scenario: 'PRESET_01', trajectorySource: 'preset' } })
    await wrapper.get(select).setValue('PRESET_11')
    expect(wrapper.emitted('update:modelValue')?.[2]?.[0]).toMatchObject({ scenario: 'PRESET_11' })
  })

  it('shows observation progress before a prediction and locks configuration during a run', () => {
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: true, mode: 'automatic', scenario: 'PRESET_10' }, locked: true,
      metrics: { enemyIntent: { enabled: true, status: 'OBSERVING', observedFrames: 16, windowLength: 32, progress: 50 } },
    } })
    expect(wrapper.get('[role="status"]').text()).toContain('16/32 帧')
    expect(wrapper.find('.enemy-intent-recognized').exists()).toBe(false)
    expect(wrapper.findAll('select').every(select => select.attributes('disabled') !== undefined)).toBe(true)
  })

  it('renders the model result after classification and uses only server-reported stage changes', async () => {
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: true, mode: 'automatic', scenario: 'PRESET_01' }, labels,
      metrics: { enemyIntent: { enabled: true, status: 'CLASSIFYING', observedFrames: 32, windowLength: 32 } },
    } })
    expect(wrapper.get('[aria-current="step"]').text()).toContain('模型判别')
    expect(wrapper.get('[role="status"]').text()).toContain('32/32 帧')
    expect(wrapper.find('.enemy-intent-recognized').exists()).toBe(false)
    for (const stageIndex of [1, 2, 3]) {
      await wrapper.setProps({ metrics: { enemyIntent: { ...prediction, mode: 'automatic', responseActive: true, stageIndex } } })
      const steps = wrapper.findAll('.response-stages li')
      expect(steps.map(step => step.attributes('data-state'))).toEqual(
        [1, 2, 3].map(index => index < stageIndex ? 'completed' : index === stageIndex ? 'current' : 'pending'),
      )
      expect(steps.filter(step => step.attributes('aria-current') === 'step')).toEqual([steps[stageIndex - 1]])
      expect(wrapper.get('.response-stages [aria-current="step"]').text()).toContain(
        ['第一段', '第二段', '第三段'][stageIndex - 1],
      )
    }
    const card = wrapper.get('.enemy-intent-result')
    const text = card.text()
    expect(text).toContain('类别八')
    expect(text).toContain('78.40%')
    expect(text).toContain('协同收敛队形')
    expect(text).toContain('合成数据')
    expect(card.get('.enemy-intent-metadata').text()).toContain('CLASS_08')
    const partSelectors = [
      '.enemy-intent-recognized',
      '.enemy-intent-pipeline',
      '.response-stages',
      '.enemy-intent-metadata',
      '[aria-label="预设轨迹选择"]',
    ]
    expect(wrapper.findAll(partSelectors.join(', ')).map(part => part.element)).toEqual(
      partSelectors.map(selector => wrapper.get(selector).element),
    )
    expect(wrapper.find('.enemy-intent-probabilities').exists()).toBe(false)
    expect(wrapper.find('.confirm-response').exists()).toBe(false)
    expect(card.get('.enemy-intent-pipeline [aria-current="step"]').text()).toContain('策略响应')

    await wrapper.setProps({
      metrics: { enemyIntent: { ...prediction, mode: 'automatic', responseActive: true, responseComplete: true, stageIndex: 3 } },
    })
    expect(card.findAll('.response-stages li').map(step => step.attributes('data-state')))
      .toEqual(['completed', 'completed', 'completed'])
    expect(card.findAll('.enemy-intent-pipeline li').map(step => step.attributes('data-state')))
      .toEqual(['completed', 'completed', 'completed', 'completed'])
    expect(card.find('[aria-current="step"]').exists()).toBe(false)
    expect(card.get('.response-stages-heading').text()).toContain('已完成 · 3/3')
  })

  it('marks recognition complete and only confirms a manual response on user action', async () => {
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: true, mode: 'manual', scenario: 'random' }, labels, canRespond: true,
      metrics: { enemyIntent: { ...prediction, mode: 'manual', source: 'SIMULATED_SENSOR' } },
    } })
    expect(wrapper.get('[role="status"]').text()).toContain('等待确认')
    expect(wrapper.get('[role="status"]').text()).toContain('场景感知')
    const pipeline = wrapper.findAll('.enemy-intent-pipeline li')
    expect(pipeline[2]?.attributes('data-state')).toBe('completed')
    expect(wrapper.findAll('.response-stages li').map(step => step.attributes('data-state')))
      .toEqual(['pending', 'pending', 'pending'])
    expect(wrapper.find('.response-stages [aria-current="step"]').exists()).toBe(false)
    expect(wrapper.get('.enemy-intent-pipeline [aria-current="step"]').text()).toContain('策略响应')
    expect(wrapper.emitted('respond')).toBeUndefined()
    await wrapper.get('.confirm-response').trigger('click')
    expect(wrapper.emitted('respond')).toHaveLength(1)
    await wrapper.setProps({ metrics: { enemyIntent: { ...prediction, mode: 'manual', responseActive: true } } })
    expect(wrapper.find('.confirm-response').exists()).toBe(false)
  })

  it('shows the successive guard and capture stages of automatic strike response', async () => {
    const enemyIntent = {
      enabled: true, status: 'RECOGNIZED', intentName: '打击', confidence: .49,
      mode: 'automatic', responseAction: 'guard',
    }
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: true, mode: 'automatic', scenario: 'strike' },
      metrics: { enemyIntent: { ...enemyIntent, responseStage: 'WAITING_FOR_GUARD' } },
    } })
    const status = () => wrapper.get('[role="status"]').text()
    expect(status()).toContain('等待感知后开始守卫')
    await wrapper.setProps({
      metrics: { enemyIntent: { ...enemyIntent, responseStage: 'GUARDING', readyGuardCount: 1 } },
    })
    expect(status()).toContain('守卫就位 1/2')
    await wrapper.setProps({
      metrics: { enemyIntent: { ...enemyIntent, responseStage: 'CAPTURING', responseAction: 'capture' } },
    })
    expect(status()).toContain('协同围捕中')
  })

  it.each([
    [{ mode: 'manual', responseAction: 'manual' }, '等待人工指令'],
    [{ mode: 'automatic', responseAction: 'escort' }, '自动处置 · 护航监视'],
    [{ mode: 'automatic', responseAction: 'guard', responseStage: 'GUARDING', readyGuardCount: 1 }, '守卫就位 1/2'],
    [{ mode: 'automatic', responseAction: 'capture', responseStage: 'CAPTURING' }, '协同围捕中'],
    [{ mode: 'automatic', operatorOverride: true }, '人工接管'],
  ] as const)('shows reported simulation state for imported tracks: %s', (response, label) => {
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: true, mode: response.mode, scenario: 'random' },
      metrics: { enemyIntent: {
        enabled: true, source: 'IMPORTED_REPLAY', status: 'RECOGNIZED',
        observedFrames: 32, windowLength: 32, intent: 'strike', confidence: .9, replayEnded: true, ...response,
      } },
    } })
    const text = wrapper.get('.enemy-intent-result').text()
    expect(text).toContain(label)
    expect(text).toContain('原轨迹已结束，处置继续')
    expect(wrapper.get('[aria-current="step"]').text()).toContain('策略响应')
  })
})
