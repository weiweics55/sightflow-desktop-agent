// src/core/tasks/task-types.ts
// 任务模型 — 对齐灵狐文档 D03/D05 的任务类型 / 状态 / 优先级枚举。
//
// 三类核心任务（与 C# 灵狐智聊一致）：
//   add_friend     加好友任务（微信号/手机号搜索并添加）
//   send_message   主动咨询任务（搜索目标用户并发送话术）
//   reply_message  回复信息任务（对未读消息自动回复）

import { AppType } from '../rpa/types'
import { RemarkPrefix } from '../linghu/remark'

export type TaskType =
  | 'add_friend'
  | 'send_message'
  | 'reply_message'
  | 'first_contact'
  | 'remark_switch'
  | 'reopen'
  | 'voice_process'

export type TaskStatus = 'pending' | 'executing' | 'retrying' | 'completed' | 'failed'

// 数值越小优先级越高（与 PriorityQueue 比较一致）。
export enum TaskPriority {
  High = 0, // 回复用户消息（用户在等待）
  Normal = 1, // 主动咨询
  Low = 2 // 批量加好友
}

export interface AddFriendPayload {
  target: string // 微信号 / 手机号
  verifyMessage?: string
  remark?: string
  leadId?: string // 线索 ID，用于生成 AI 备注前缀 A-{leadId}
}

export interface SendMessagePayload {
  // 主动咨询需要 target（搜索目标用户）；回复任务通常已在当前会话，target 可省略。
  target?: string
  message: string
}

export interface RemarkSwitchPayload {
  leadId: string
  oldPrefix: RemarkPrefix
  newPrefix: RemarkPrefix
  appointmentDetail?: string // 预约详情话术（转人工时发送收尾确认消息）
}

export interface ReopenPayload {
  leadId: string
  reason?: string
}

export type TaskPayload =
  | AddFriendPayload
  | SendMessagePayload
  | RemarkSwitchPayload
  | ReopenPayload
  | Record<string, unknown> // voice_process 等占位类型

export interface TaskItem {
  id: string
  type: TaskType
  priority: TaskPriority
  payload: TaskPayload
  appType: AppType
  status: TaskStatus
  retryCount: number
  lastError?: string
  createdAt: number
  updatedAt: number
  completedAt?: number
}

/** 不同任务类型的默认优先级（对齐 D03 §8.3）。 */
export function defaultPriorityFor(type: TaskType): TaskPriority {
  switch (type) {
    case 'reply_message':
    case 'first_contact':
      return TaskPriority.High
    case 'send_message':
    case 'remark_switch':
      return TaskPriority.Normal
    case 'add_friend':
    case 'reopen':
    case 'voice_process':
    default:
      return TaskPriority.Low
  }
}

export function newTaskId(): string {
  return `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

/** 自动化运营参数（与 main settings.automation 对齐；core 通过回调注入，不依赖 electron-store）。 */
export interface AutomationConfig {
  dailyAddLimit: number // 单日好友添加上限
  addIntervalMin: number // 两次加好友最小间隔（分钟）
  replyDelaySec: number // 发送回复前的延迟（秒）
}

export interface CreateTaskInput {
  type: TaskType
  payload: TaskPayload
  appType?: AppType
  priority?: TaskPriority
  id?: string
}

export function createTask(input: CreateTaskInput): TaskItem {
  const now = Date.now()
  return {
    id: input.id ?? newTaskId(),
    type: input.type,
    priority: input.priority ?? defaultPriorityFor(input.type),
    payload: input.payload,
    appType: input.appType ?? 'wechat',
    status: 'pending',
    retryCount: 0,
    createdAt: now,
    updatedAt: now
  }
}
