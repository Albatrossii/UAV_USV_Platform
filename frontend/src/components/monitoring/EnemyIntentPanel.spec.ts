import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import EnemyIntentPanel from './EnemyIntentPanel.vue'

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

  it('keeps trajectory-source previews local and emits only supported preset values', async () => {
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: true, mode: 'manual', scenario: 'surveillance' },
    } })
    const select = '[aria-label="预设轨迹选择"]'
    expect(wrapper.get(select).findAll('option').map(option => [option.element.value, option.text()])).toEqual([
      ['random', '随机轮换'], ['assembly', '集结态势'], ['evasion', '规避态势'],
      ['strike', '打击态势'], ['surveillance', '监视态势'], ['tracking', '跟踪态势'],
    ])
    expect(wrapper.text()).toContain('外部轨迹导入（CSV / JSON）')
    await wrapper.get('input[value="sensor"]').setValue()
    expect(wrapper.text()).toContain('雷达、光电与 AIS')
    expect(wrapper.find(select).exists()).toBe(false)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    await wrapper.get('input[value="preset"]').setValue()
    expect((wrapper.get(select).element as HTMLSelectElement).value).toBe('surveillance')
    await wrapper.get(select).setValue('tracking')
    expect(wrapper.emitted('update:modelValue')).toEqual([[{ enabled: true, mode: 'manual', scenario: 'tracking' }]])
  })

  it('shows observation progress before a prediction and locks configuration during a run', () => {
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: true, mode: 'automatic', scenario: 'strike' }, locked: true,
      metrics: { enemyIntent: { enabled: true, status: 'OBSERVING', observedFrames: 16, windowLength: 32, progress: 50 } },
    } })
    expect(wrapper.get('[role="status"]').text()).toContain('16/32 帧')
    expect(wrapper.find('.enemy-intent-recognized').exists()).toBe(false)
    expect(wrapper.findAll('select').every(select => select.attributes('disabled') !== undefined)).toBe(true)
  })

  it('distinguishes model probability, pending action and dataset replay', () => {
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: true, mode: 'automatic', scenario: 'strike' },
      metrics: { enemyIntent: {
        enabled: true, status: 'RECOGNIZED', intentName: '打击', confidence: .49,
        mode: 'automatic', responseAction: 'capture', pendingAction: 'capture',
        probabilities: { strike: .49, surveillance: .47, tracking: .04 },
      } },
    } })
    const text = wrapper.get('[role="status"]').text()
    expect(text).toContain('打击 49.0%')
    expect(text).toContain('等待进入感知范围后执行')
    expect(text).toContain('非实机在线识别')
    expect(wrapper.get('[aria-current="step"]').text()).toContain('策略响应')
  })

  it('marks recognition complete while a manual response awaits an operator', () => {
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: true, mode: 'manual', scenario: 'random' },
      metrics: { enemyIntent: {
        enabled: true, status: 'RECOGNIZED', intentName: '集结', confidence: .971,
        mode: 'manual', responseAction: 'manual',
      } },
    } })
    expect(wrapper.get('[role="status"]').text()).toContain('等待人工指令')
    expect(wrapper.findAll('.completed')[2]?.text()).toBe('✓模型判别')
    expect(wrapper.get('[aria-current="step"]').text()).toContain('策略响应')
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
    ['assembly', '继续护航监视'],
    ['surveillance', '继续护航监视'],
    ['tracking', '守卫演示'],
    ['evasion', '守卫演示'],
    ['strike', '围捕演示'],
  ])('shows the imported replay demonstration for %s', (intent, label) => {
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: true, mode: 'manual', scenario: 'random' },
      metrics: { enemyIntent: {
        enabled: true, source: 'IMPORTED_REPLAY', status: 'RECOGNIZED',
        observedFrames: 32, windowLength: 32, intent, confidence: .9,
      } },
    } })
    expect(wrapper.get('.enemy-intent-demo').text()).toBe(label)
    expect(wrapper.get('[aria-current="step"]').text()).toContain('应对演示')
    expect(wrapper.get('.enemy-intent-result').text()).not.toContain('等待人工指令')
  })
})
