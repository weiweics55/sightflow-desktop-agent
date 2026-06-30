// src/core/tasks/task-scheduler.ts
// 任务调度器 —— 对齐灵狐文档 D02 §5：
//   - 优先级队列（按 priority asc, createdAt asc）+ Set 去重
//   - fetch 定时器 (30s) 从 CRM 拉取任务入队；process 定时器 (2s) 出队执行
//   - 重试 + 指数退避（1s→2s→4s, max 3）
//   - 执行前置 executing 持久化（崩溃恢复锚点）
//   - 优雅关闭：停拉取 → 等当前任务（最多 30s）→ 队列剩余落 pending → 停处理

import { TaskItem, TaskStatus, TaskPriority, AutomationConfig } from './task-types'
import { TaskStore } from './task-store'
import { TaskExecutor } from './task-executor'

/** CRM 任务来源（M3 由 CrmClient 实现；M1 可不传，仅处理手动入队的任务）。 */
export interface CrmTaskSource {
  fetchPendingTasks(): Promise<TaskItem[]>
  reportTaskResult?(taskId: string, status: TaskStatus, message?: string): Promise<void>
}

export interface SchedulerOptions {
  store: TaskStore
  executor: TaskExecutor
  crm?: CrmTaskSource | null
  log?: (msg: string) => void
  fetchIntervalMs?: number // default 30000
  processIntervalMs?: number // default 2000
  maxRetries?: number // default 3
  baseRetryDelayMs?: number // default 1000
  gracefulTimeoutMs?: number // default 30000
  /**
   * 可选互斥包装：auto 模式下任务执行与未读处理/重初始化共用一把输入锁，
   * 避免同时驱动鼠标。不传则任务直接执行。
   */
  runExclusive?: <T>(fn: () => Promise<T>) => Promise<T>
  /** 可选：自动化参数（加好友间隔 / 单日上限限速）。 */
  getAutomation?: () => AutomationConfig
}

export class TaskScheduler {
  private queue: TaskItem[] = []
  private readonly idSet = new Set<string>()
  private fetchTimer: NodeJS.Timeout | null = null
  private processTimer: NodeJS.Timeout | null = null
  private running = false
  private processing = false
  private currentTask: TaskItem | null = null
  private lastAddFriendAt = 0
  private addLimitLogged = false

  private readonly store: TaskStore
  private readonly executor: TaskExecutor
  private readonly crm: CrmTaskSource | null
  private readonly log: (msg: string) => void
  private readonly fetchIntervalMs: number
  private readonly processIntervalMs: number
  private readonly maxRetries: number
  private readonly baseRetryDelayMs: number
  private readonly gracefulTimeoutMs: number
  private readonly runExclusive: (<T>(fn: () => Promise<T>) => Promise<T>) | null
  private readonly getAutomation: (() => AutomationConfig) | null

  constructor(opts: SchedulerOptions) {
    this.store = opts.store
    this.executor = opts.executor
    this.crm = opts.crm ?? null
    this.log = opts.log ?? ((m) => console.log('[TaskScheduler]', m))
    this.fetchIntervalMs = opts.fetchIntervalMs ?? 30000
    this.processIntervalMs = opts.processIntervalMs ?? 2000
    this.maxRetries = opts.maxRetries ?? 3
    this.baseRetryDelayMs = opts.baseRetryDelayMs ?? 1000
    this.gracefulTimeoutMs = opts.gracefulTimeoutMs ?? 30000
    this.runExclusive = opts.runExclusive ?? null
    this.getAutomation = opts.getAutomation ?? null
  }

  get isRunning(): boolean {
    return this.running
  }

  get pendingCount(): number {
    return this.queue.length
  }

  /** 当前正在执行的任务类型（无任务时返回 undefined），供心跳采集 busy 判定。 */
  get currentTaskType(): string | undefined {
    return this.currentTask?.type
  }

  /** 当前是否有任务正在执行，供编排器跳过非必要感知操作。 */
  get isProcessing(): boolean {
    return this.processing
  }

  /** 入队（去重 + 持久化 pending）。返回 false 表示重复或已完成被丢弃。 */
  enqueue(task: TaskItem): boolean {
    if (this.idSet.has(task.id)) return false
    const existing = this.store.getTask(task.id)
    if (existing && existing.status === 'completed') return false

    this.idSet.add(task.id)
    task.status = 'pending'
    this.store.saveTask(task)
    this.queue.push(task)
    this.sortQueue()
    this.log(`任务入队 #${task.id} (${task.type}, ${TaskPriority[task.priority] ?? task.priority})`)
    return true
  }

  private sortQueue(): void {
    this.queue.sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt)
  }

  start(): void {
    if (this.running) return
    this.running = true

    // 把 store 里已有的 pending/retrying 任务装载进队列（含崩溃恢复后被重置的任务）。
    for (const t of this.store.getTasksByStatus('pending', 'retrying')) {
      if (!this.idSet.has(t.id)) {
        this.idSet.add(t.id)
        t.status = 'pending'
        this.queue.push(t)
      }
    }
    this.sortQueue()

    if (this.crm) {
      const fetchOnce = async (): Promise<void> => {
        if (!this.running || !this.crm) return
        try {
          const tasks = await this.crm.fetchPendingTasks()
          for (const t of tasks) this.enqueue(t)
        } catch (e: any) {
          this.log(`CRM 拉取失败: ${e?.message || e}`)
        }
      }
      void fetchOnce()
      this.fetchTimer = setInterval(() => void fetchOnce(), this.fetchIntervalMs)
    }

    this.processTimer = setInterval(() => void this.processOnce(), this.processIntervalMs)
    this.log('任务调度器已启动')
  }

  private async processOnce(): Promise<void> {
    if (this.processing || !this.running) return
    this.processing = true
    try {
      while (this.running && this.queue.length > 0) {
        const head = this.queue[0]
        // add_friend 受「单日上限 + 间隔」限速；不满足则本轮等待。
        // add_friend 是最低优先级、排在队尾，队首命中即代表更高优任务已清空，break 安全。
        if (head.type === 'add_friend' && !this.canRunAddFriendNow()) {
          break
        }
        this.queue.shift()
        this.idSet.delete(head.id)
        await this.runTask(head)
        // 加好友（无论成败都驱动了微信）后刷新限速时间戳。
        if (head.type === 'add_friend') this.lastAddFriendAt = Date.now()
      }
    } finally {
      this.processing = false
    }
  }

  /** 加好友限速判定：单日上限 + 两次间隔。 */
  private canRunAddFriendNow(): boolean {
    const auto = this.getAutomation?.()
    if (!auto) return true

    if (
      auto.dailyAddLimit > 0 &&
      this.store.countCompletedToday('add_friend') >= auto.dailyAddLimit
    ) {
      if (!this.addLimitLogged) {
        this.log(`已达单日好友添加上限（${auto.dailyAddLimit}），暂停加好友`)
        this.addLimitLogged = true
      }
      return false
    }
    this.addLimitLogged = false

    const intervalMs = (auto.addIntervalMin ?? 0) * 60000
    if (intervalMs > 0 && Date.now() - this.lastAddFriendAt < intervalMs) {
      return false
    }
    return true
  }

  private async runTask(task: TaskItem): Promise<void> {
    this.currentTask = task
    task.status = 'executing'
    this.store.saveTask(task) // 崩溃恢复锚点
    this.log(`开始执行任务 #${task.id} (${task.type})`)

    try {
      const result = this.runExclusive
        ? await this.runExclusive(() => this.executor.execute(task))
        : await this.executor.execute(task)
      if (result.success) {
        task.status = 'completed'
        task.completedAt = Date.now()
        this.store.updateStatus(task.id, 'completed', { lastError: result.message })
        this.log(`✓ 任务 #${task.id} 完成`)
        await this.crm?.reportTaskResult?.(task.id, 'completed', result.message)
      } else {
        await this.handleFailure(task, result.message || '执行失败')
      }
    } catch (e: any) {
      await this.handleFailure(task, e?.message || String(e))
    } finally {
      this.currentTask = null
    }
  }

  private async handleFailure(task: TaskItem, error: string): Promise<void> {
    task.retryCount += 1
    task.lastError = error

    if (task.retryCount > this.maxRetries) {
      task.status = 'failed'
      this.store.updateStatus(task.id, 'failed', { retryCount: task.retryCount, lastError: error })
      this.log(`✗ 任务 #${task.id} 失败（已达最大重试 ${this.maxRetries}）: ${error}`)
      await this.crm?.reportTaskResult?.(task.id, 'failed', error)
      return
    }

    task.status = 'retrying'
    this.store.updateStatus(task.id, 'retrying', { retryCount: task.retryCount, lastError: error })
    const delayMs = this.baseRetryDelayMs * Math.pow(2, task.retryCount - 1) // 1s→2s→4s
    this.log(`任务 #${task.id} 第 ${task.retryCount} 次重试，${delayMs}ms 后重新入队: ${error}`)
    setTimeout(() => {
      if (!this.running) return
      if (!this.idSet.has(task.id)) {
        this.idSet.add(task.id)
        task.status = 'pending'
        this.queue.push(task)
        this.sortQueue()
      }
    }, delayMs)
  }

  /** 手动重试一个已失败/已存在的任务。 */
  retry(taskId: string): boolean {
    const t = this.store.getTask(taskId)
    if (!t) return false
    t.status = 'pending'
    t.retryCount = 0
    t.lastError = undefined
    this.store.saveTask(t)
    return this.enqueue(t)
  }

  /** 优雅关闭（对齐 D02 §5.8）。 */
  async stop(): Promise<void> {
    if (!this.running) return
    this.running = false

    // 1. 停止拉取新任务
    if (this.fetchTimer) {
      clearInterval(this.fetchTimer)
      this.fetchTimer = null
    }

    // 2. 等当前任务完成（最多 gracefulTimeoutMs）
    const deadline = Date.now() + this.gracefulTimeoutMs
    while (this.currentTask && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200))
    }

    // 3. 队列剩余落 pending（下次启动恢复）
    for (const t of this.queue) {
      this.store.updateStatus(t.id, 'pending')
    }
    this.queue = []
    this.idSet.clear()

    // 4. 停止处理定时器
    if (this.processTimer) {
      clearInterval(this.processTimer)
      this.processTimer = null
    }
    this.log('任务调度器已停止')
  }
}
