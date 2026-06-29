// heartbeat.test.ts — 心跳状态判定纯函数单测
import { describe, it, expect } from 'vitest'
import { decideStatus, HeartbeatInput } from './heartbeat'

const healthyWindow = (overrides?: Partial<HeartbeatInput>): HeartbeatInput => ({
  queueDepth: 0,
  addCompletedToday: 0,
  addDailyLimit: 50,
  windowHealthy: true,
  ...overrides
})

describe('decideStatus', () => {
  it('should return IDLE when no work and window healthy', () => {
    expect(decideStatus(healthyWindow())).toBe('IDLE')
  })

  it('should return BUSY when queue has pending tasks', () => {
    expect(decideStatus(healthyWindow({ queueDepth: 3 }))).toBe('BUSY')
  })

  it('should return BUSY when a task is currently executing', () => {
    expect(decideStatus(healthyWindow({ currentTaskType: 'add_friend' }))).toBe('BUSY')
  })

  it('should return LIMIT_REACHED when add limit hit', () => {
    expect(decideStatus(healthyWindow({ addCompletedToday: 50, addDailyLimit: 50 }))).toBe(
      'LIMIT_REACHED'
    )
  })

  it('should return LIMIT_REACHED when over limit', () => {
    expect(decideStatus(healthyWindow({ addCompletedToday: 51, addDailyLimit: 50 }))).toBe(
      'LIMIT_REACHED'
    )
  })

  it('should return UI_ANOMALY when window unhealthy', () => {
    expect(decideStatus(healthyWindow({ windowHealthy: false }))).toBe('UI_ANOMALY')
  })

  it('should prioritize UI_ANOMALY over everything', () => {
    expect(
      decideStatus(
        healthyWindow({
          windowHealthy: false,
          queueDepth: 10,
          addCompletedToday: 50,
          addDailyLimit: 50,
          currentTaskType: 'reply_message'
        })
      )
    ).toBe('UI_ANOMALY')
  })

  it('should prioritize LIMIT_REACHED over BUSY', () => {
    expect(
      decideStatus(
        healthyWindow({
          addCompletedToday: 50,
          addDailyLimit: 50,
          queueDepth: 5,
          currentTaskType: 'add_friend'
        })
      )
    ).toBe('LIMIT_REACHED')
  })

  it('should return IDLE with addDailyLimit=0 (no limit configured)', () => {
    expect(decideStatus(healthyWindow({ addDailyLimit: 0, addCompletedToday: 999 }))).toBe('IDLE')
  })
})
