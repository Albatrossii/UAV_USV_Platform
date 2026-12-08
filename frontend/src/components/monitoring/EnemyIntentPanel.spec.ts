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

  it('shows concise Chinese sample labels and fixed strike selection', () => {
    const wrapper = mount(EnemyIntentPanel, { props: {
      modelValue: { enabled: true, mode: 'manual', scenario: 'strike' },
    } })
    const options = wrapper.findAll('[aria-label="意图识别演示轨迹"] option').map(option => option.text())
    expect(options).toEqual(['随机轮换测试轨迹', '集结样本', '规避样本', '打击样本', '监视样本', '跟踪样本'])
    expect(wrapper.text()).toContain('打击演示固定使用同一条样本')
    expect(wrapper.text()).not.toContain('九条')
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
    expect(text).toContain('数据集演示回放 · 非实机在线识别')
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
