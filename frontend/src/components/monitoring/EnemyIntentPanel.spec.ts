import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import EnemyIntentPanel from './EnemyIntentPanel.vue'

describe('EnemyIntentPanel', () => {
  it('describes the replay dataset and the separate reference even before a scene is generated', () => {
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: false, mode: 'manual', scenario: 'random' },
    } })
    const dataset = wrapper.get('.enemy-intent-dataset')
    expect(dataset.get('summary').text()).toBe('数据集说明')
    expect(dataset.attributes('open')).toBeUndefined()
    expect(dataset.text()).toContain('模型输出 5 类意图')
    expect(dataset.text()).toContain('11 类、33 个变体和 99 个样本')
    const history = wrapper.get('.enemy-intent-history')
    expect(history.attributes('open')).toBeUndefined()
    expect(history.findAll('dt').map(item => item.text())).toEqual(['集结', '规避', '打击', '监视', '跟踪'])
    expect(history.findAll('dd').map(item => item.text())).toEqual(['97.1%', '90.9%', '49.0%', '79.8%', '74.2%'])
    expect(wrapper.find('[role="status"]').exists()).toBe(false)
  })

  it('emits the selected mode and fixture without inventing a model result', async () => {
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: true, mode: 'manual', scenario: 'random' },
    } })
    await wrapper.get('[aria-label="意图识别处置方式"]').setValue('automatic')
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toEqual({
      enabled: true, mode: 'automatic', scenario: 'random',
    })
    expect(wrapper.find('[role="status"]').exists()).toBe(false)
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
    expect(wrapper.get('[aria-current="step"]').text()).toContain('等待感知')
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
    expect(wrapper.get('[aria-current="step"]').text()).toContain('等待指令')
  })
})
