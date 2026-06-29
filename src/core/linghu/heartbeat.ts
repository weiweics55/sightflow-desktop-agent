// src/core/linghu/heartbeat.ts
// 运行状态心跳服务 —— 每 60s 采集队列/窗口/上限数据，判定运行状态并上报 CRM。
//
// 状态优先级：UI_ANOMALY > LIMIT_REACHED > BUSY > IDLE

import { RunStatus, HeartbeatSnapshot } from '../crm/crm-client'

/** 心跳采集依赖的外部数据源（依赖注入，避免耦合具体实现）。 */
export interface HeartbeatInput {
  queueDepth: number
  addCompletedToday: number
  addDailyLimit: number
  windowHealthy: boolean
  currentTaskType?: string
}

/**
 * 纯函数：根据输入判定运行状态。
 * 优先级：UI_ANOMALY > LIMIT_REACHED > BUSY > IDLE
 */
export function decideStatus(input: HeartbeatInput): RunStatus {
  if (!input.windowHealthy) return 'UI_ANOMALY'
  if (input.addDailyLimit > 0 && input.addCompletedToday >= input.addDailyLimit)
    return 'LIMIT_REACHED'
  if (input.queueDepth > 0 || input.currentTaskType !== undefined) return 'BUSY'
  return 'IDLE'
}

/** 心跳服务：独立 60s 定时器，不进 mutex。 */
export class HeartbeatService {
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false

  constructor(
    private readonly deps: {
      /** 采集输入（必须实时，每次心跳重新调用） */
      collectInput: () => Promise<HeartbeatInput>
      /** 发送心跳到 CRM */
      sendHeartbeat: (snapshot: HeartbeatSnapshot) => Promise<void>
      /** 心跳间隔（默认 60000ms） */
      intervalMs?: number
    }
  ) {}

  get isRunning(): boolean {
    return this.running
  }

  start(): void {
    if (this.running) return
    this.running = true
    const intervalMs = this.deps.intervalMs ?? 60000

    // 立即发送首次心跳
    void this.tick()

    this.timer = setInterval(() => void this.tick(), intervalMs)
  }

  stop(): void {
    this.running = false
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private async tick(): Promise<void> {
    try {
      const input = await this.deps.collectInput()
      const status = decideStatus(input)
      const snapshot: HeartbeatSnapshot = {
        status,
        queueDepth: input.queueDepth,
        addCompletedToday: input.addCompletedToday,
        addDailyLimit: input.addDailyLimit,
        currentTaskType: input.currentTaskType,
        windowHealthy: input.windowHealthy,
        timestamp: Date.now()
      }
      await this.deps.sendHeartbeat(snapshot)
    } catch {
      // 心跳静默失败，不中断定时器
    }
  }
}
