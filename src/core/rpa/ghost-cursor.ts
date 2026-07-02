// src/core/rpa/ghost-cursor.ts
// GhostCursor — 拟人化鼠标轨迹移动算法 v2
//
// v2 改进：
// 1. 自适应贝塞尔 — 控制点偏移与距离成比例，短距离近似直线，避免怪异弧线
// 2. 非线性时间步长 — ease-in-out 分布，模拟加速→匀速→减速的自然节奏
// 3. 过冲+微调 — 快速长距离移动时概率性超过目标再慢慢修正
// 4. 点击抖动升级 — 15%概率出现大抖动（模拟手滑）
// 5. 弧线偏向 — 模仿右撇子鼠标自然往右上画弧的习惯

import { delay, randomDelayIn, getRobot } from './util'
import { getInputSimulator, InputSimulator } from './input-simulator'

// ==================== 频率限制 ====================

const MAX_PER_MINUTE = 20
const MAX_PER_HOUR = 200
const IDLE_INTERVAL_OPS_MIN = 5
const IDLE_INTERVAL_OPS_MAX = 15
const IDLE_DURATION_MIN_MS = 30_000
const IDLE_DURATION_MAX_MS = 120_000

const rateState = {
  opsThisMinute: 0,
  opsThisHour: 0,
  opsSinceLastIdle: 0,
  minuteWindowStart: Date.now(),
  hourWindowStart: Date.now()
}

function checkRateLimit(): string | null {
  const now = Date.now()
  if (now - rateState.minuteWindowStart >= 60_000) {
    rateState.minuteWindowStart = now
    rateState.opsThisMinute = 0
  }
  if (now - rateState.hourWindowStart >= 3_600_000) {
    rateState.hourWindowStart = now
    rateState.opsThisHour = 0
  }
  if (rateState.opsThisMinute >= MAX_PER_MINUTE) {
    const w = Math.ceil((60_000 - (now - rateState.minuteWindowStart)) / 1000)
    return `每分钟操作上限(${MAX_PER_MINUTE}次)，需等待${w}s`
  }
  if (rateState.opsThisHour >= MAX_PER_HOUR) {
    const w = Math.ceil((3_600_000 - (now - rateState.hourWindowStart)) / 60_000)
    return `每小时操作上限(${MAX_PER_HOUR}次)，需等待${w}min`
  }
  return null
}

function recordOperation(): void {
  rateState.opsThisMinute++
  rateState.opsThisHour++
  rateState.opsSinceLastIdle++
}

async function maybeIdleInterval(): Promise<void> {
  const threshold =
    IDLE_INTERVAL_OPS_MIN +
    Math.floor(Math.random() * (IDLE_INTERVAL_OPS_MAX - IDLE_INTERVAL_OPS_MIN + 1))
  if (rateState.opsSinceLastIdle >= threshold) {
    const idleMs =
      IDLE_DURATION_MIN_MS + Math.random() * (IDLE_DURATION_MAX_MS - IDLE_DURATION_MIN_MS)
    console.log(
      `[GhostCursor] 反检测: 随机空闲${(idleMs / 1000).toFixed(0)}s (${rateState.opsSinceLastIdle}次操作后)`
    )
    rateState.opsSinceLastIdle = 0
    await delay(Math.round(idleMs))
  }
}

// ==================== 对数正态分布延迟 (Box-Muller) ====================

export function humanDelayMs(mu = 400, sigma = 0.3): number {
  const u1 = 1.0 - Math.random(),
    u2 = 1.0 - Math.random()
  const normal = Math.sqrt(-2.0 * Math.log(u1)) * Math.sin(2.0 * Math.PI * u2)
  const logNormal = Math.exp(Math.log(mu) + sigma * normal)
  return Math.max(50, Math.min(5000, Math.round(logNormal)))
}

// ==================== 自适应贝塞尔轨迹 ====================

/**
 * 生成拟人化贝塞尔曲线路径
 * - 控制点偏移与距离成比例（短距离接近直线，长距离有自然弧度）
 * - 弧线方向偏右上↗（右撇子鼠标的自然习惯）
 * - 非线性时间步长：ease-in-out（加速→匀速→减速）
 */
function generateBezierPath(
  sx: number,
  sy: number,
  ex: number,
  ey: number
): Array<{ x: number; y: number }> {
  const dx = ex - sx
  const dy = ey - sy
  const dist = Math.sqrt(dx * dx + dy * dy)

  // 自适应步数：近距离少点数避免抽搐，远距离多点数保证平滑
  const steps = Math.max(15, Math.min(100, Math.round(dist / 5 + Math.random() * 15)))

  // 自适应控制点偏移：与距离成比例，偏右上弧线
  const maxOffset = Math.max(5, Math.min(dist * 0.22, 100))
  const biasX = 0.25,
    biasY = -0.2

  const cp1x = sx + dx * 0.25 + (Math.random() - 0.5 + biasX) * maxOffset
  const cp1y = sy + dy * 0.25 + (Math.random() - 0.5 + biasY) * maxOffset
  const cp2x = sx + dx * 0.75 + (Math.random() - 0.5 + biasX) * maxOffset
  const cp2y = sy + dy * 0.75 + (Math.random() - 0.5 + biasY) * maxOffset

  const path: Array<{ x: number; y: number }> = []

  // 非线性时间步长：ease-in-out（先慢→后快→再慢）
  for (let i = 0; i <= steps; i++) {
    const rawT = i / steps
    const t = rawT < 0.5 ? 2 * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 2) / 2
    const mt = 1 - t,
      mt2 = mt * mt,
      mt3 = mt2 * mt
    const t2 = t * t,
      t3 = t2 * t

    let cx = mt3 * sx + 3 * mt2 * t * cp1x + 3 * mt * t2 * cp2x + t3 * ex
    let cy = mt3 * sy + 3 * mt2 * t * cp1y + 3 * mt * t2 * cp2y + t3 * ey

    // 微量随机抖动（模拟手部微颤），幅度与距离成比例
    const jitter = Math.max(0.3, dist * 0.002)
    cx += (Math.random() - 0.5) * jitter * 2
    cy += (Math.random() - 0.5) * jitter * 2

    path.push({ x: Math.round(cx), y: Math.round(cy) })
  }
  return path
}

// ==================== GhostCursor 类 ====================

export class GhostCursor {
  private robot: any
  private simulator: InputSimulator

  constructor() {
    this.robot = getRobot()
    this.simulator = getInputSimulator()
  }

  async init(): Promise<void> {
    await this.simulator.initAsync()
  }

  async moveToHumanLike(targetX: number, targetY: number, _pointCount?: number): Promise<void> {
    if (!this.robot) return

    // 硬件模式：盒子固件自带拟人化（贝塞尔、延迟、抖动），软件层不重复处理，避免双重叠加
    if (this.simulator.mode === 'hardware') {
      this.simulator.moveMouseTo(Math.round(targetX), Math.round(targetY))
      return
    }

    const sp = this.robot.getMousePos()
    const dx = targetX - sp.x,
      dy = targetY - sp.y,
      dist = Math.sqrt(dx * dx + dy * dy)

    if (dist < 4) {
      this.simulator.moveMouseTo(Math.round(targetX), Math.round(targetY))
      return
    }

    const path = generateBezierPath(sp.x, sp.y, targetX, targetY)

    // 过冲模拟：快速长距离时概率性超过目标再慢慢修正
    const hasOvershoot = dist > 200 && Math.random() < 0.35

    for (let i = 0; i < path.length; i++) {
      const p = path[i]
      const progress = i / path.length
      this.simulator.moveMouseTo(Math.round(p.x), Math.round(p.y))
      // 三段变速：加速段慢 → 匀速段快 → 减速段慢
      const speedDelay =
        progress < 0.2
          ? 8 + Math.random() * 10
          : progress < 0.8
            ? 2 + Math.random() * 5
            : 6 + Math.random() * 12
      await delay(Math.round(speedDelay))
    }

    // 过冲修正
    if (hasOvershoot) {
      const lastP = path[path.length - 1]
      const correction = generateBezierPath(lastP.x, lastP.y, targetX, targetY)
      for (const p of correction) {
        this.simulator.moveMouseTo(Math.round(p.x), Math.round(p.y))
        await delay(3 + Math.random() * 8)
      }
    }
  }

  async move(targetX: number, targetY: number, _opts?: any): Promise<void> {
    return this.moveToHumanLike(targetX, targetY)
  }

  async clickHumanLike(targetX: number, targetY: number): Promise<void> {
    if (!this.robot) return
    const limitErr = checkRateLimit()
    if (limitErr) console.warn('[GhostCursor] 频率限制:', limitErr)

    // 硬件模式：盒子固件自带点击拟人化（延迟、微调），软件层不重复处理
    if (this.simulator.mode === 'hardware') {
      await this.simulator.moveMouseTo(Math.round(targetX), Math.round(targetY))
      await this.simulator.leftClick()
      recordOperation()
      await maybeIdleInterval()
      return
    }

    await this.moveToHumanLike(targetX, targetY)
    await randomDelayIn(60, 200)
    // 到达后微调：15% 概率大抖动（模拟手滑）
    const bigJitter = Math.random() < 0.15
    const jx = (Math.random() - 0.5) * (bigJitter ? 8 : 3)
    const jy = (Math.random() - 0.5) * (bigJitter ? 8 : 3)
    this.simulator.moveMouseTo(Math.round(targetX + jx), Math.round(targetY + jy))
    await delay(humanDelayMs(180, 0.4))
    await this.simulator.leftClick()
    await delay(humanDelayMs(120, 0.3))
    recordOperation()
    await maybeIdleInterval()
  }

  async click(button: 'left' | 'right' = 'left'): Promise<void> {
    try {
      if (button === 'right') {
        await this.simulator.rightClick()
      } else {
        await this.simulator.leftClick()
      }
    } catch (error) {
      console.error('[GhostCursor] click 失败，降级为 RobotJS 直接点击:', error)
      // 降级兜底：确保至少尝试点击一次，而不是让异常直接抛给调用方。
      this.robot?.mouseClick(button)
    }
  }

  getPosition(): { x: number; y: number } {
    return this.robot?.getMousePos() ?? { x: 0, y: 0 }
  }

  dispose(): void {}
}

let ghostInstance: GhostCursor | null = null
export function getGhostCursor(): GhostCursor {
  if (!ghostInstance) ghostInstance = new GhostCursor()
  return ghostInstance
}

export function getRateLimitStats() {
  return {
    opsThisMinute: rateState.opsThisMinute,
    opsThisHour: rateState.opsThisHour,
    opsSinceLastIdle: rateState.opsSinceLastIdle,
    maxPerMinute: MAX_PER_MINUTE,
    maxPerHour: MAX_PER_HOUR
  }
}
export function resetRateLimit(): void {
  rateState.opsThisMinute = 0
  rateState.opsThisHour = 0
  rateState.opsSinceLastIdle = 0
  rateState.minuteWindowStart = Date.now()
  rateState.hourWindowStart = Date.now()
}
