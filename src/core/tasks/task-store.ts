// src/core/tasks/task-store.ts
// 任务持久化 + 崩溃恢复 —— 复用项目既有的 electron-store 持久化范式
// （见 src/main/index.ts 的 settingsStore），避免引入 better-sqlite3 的原生编译成本。
//
// 存储结构：单个 JSON 文件 tasks.json，形如 { tasks: { [id]: TaskItem } }。

import Store from 'electron-store'
import { TaskItem, TaskStatus } from './task-types'

// electron-store v11 是 ESM；与 main/index.ts 一致地兼容 default 导出。
const StoreClass = typeof Store === 'function' ? Store : ((Store as any).default as typeof Store)

// 只用到 get/set，定义一个最小接口避免依赖 electron-store 的精确泛型。
interface KVStore {
  get(key: string): unknown
  set(key: string, value: unknown): void
}

export class TaskStore {
  private readonly store: KVStore

  constructor() {
    this.store = new StoreClass({
      name: 'tasks',
      defaults: { tasks: {} }
    }) as unknown as KVStore
  }

  private readAll(): Record<string, TaskItem> {
    return (this.store.get('tasks') as Record<string, TaskItem>) || {}
  }

  private writeAll(all: Record<string, TaskItem>): void {
    this.store.set('tasks', all)
  }

  saveTask(task: TaskItem): void {
    const all = this.readAll()
    all[task.id] = { ...task, updatedAt: Date.now() }
    this.writeAll(all)
  }

  getTask(id: string): TaskItem | null {
    return this.readAll()[id] ?? null
  }

  /** 全部任务，按创建时间倒序（便于 UI 展示最新在前）。 */
  allTasks(): TaskItem[] {
    return Object.values(this.readAll()).sort((a, b) => b.createdAt - a.createdAt)
  }

  getTasksByStatus(...statuses: TaskStatus[]): TaskItem[] {
    const set = new Set(statuses)
    return this.allTasks().filter((t) => set.has(t.status))
  }

  /** 今日（本地零点起）已完成的指定类型任务数量。用于统计卡 + 单日上限 gating。 */
  countCompletedToday(type: TaskItem['type']): number {
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    const todayTs = start.getTime()
    return this.allTasks().filter(
      (t) => t.type === type && t.status === 'completed' && (t.completedAt ?? 0) >= todayTs
    ).length
  }

  updateStatus(id: string, status: TaskStatus, patch?: Partial<TaskItem>): void {
    const all = this.readAll()
    const t = all[id]
    if (!t) return
    const isTerminal = status === 'completed' || status === 'failed'
    all[id] = {
      ...t,
      ...patch,
      status,
      updatedAt: Date.now(),
      completedAt: isTerminal ? Date.now() : t.completedAt
    }
    this.writeAll(all)
  }

  /**
   * 崩溃恢复：把上次异常退出时仍处于 executing/retrying 的任务重置为 pending。
   * 对齐 D02 §5.7 RecoverOnStartupAsync。返回被恢复的任务列表。
   */
  recoverInterrupted(): TaskItem[] {
    const all = this.readAll()
    const recovered: TaskItem[] = []
    for (const id of Object.keys(all)) {
      const t = all[id]
      if (t.status === 'executing' || t.status === 'retrying') {
        all[id] = {
          ...t,
          status: 'pending',
          retryCount: 0,
          lastError: '程序重启恢复',
          updatedAt: Date.now()
        }
        recovered.push(all[id])
      }
    }
    if (recovered.length > 0) this.writeAll(all)
    return recovered
  }

  /** 清理所有已完成任务（可选维护用）。 */
  clearCompleted(): void {
    const all = this.readAll()
    let changed = false
    for (const id of Object.keys(all)) {
      if (all[id].status === 'completed') {
        delete all[id]
        changed = true
      }
    }
    if (changed) this.writeAll(all)
  }
}
