// src/core/crm/crm-client.ts
// CRM 客户端接口 —— 对齐灵狐文档 D02 §6 / D04 外部接口规范。
// 可插拔：本期默认走本地 MockCrmClient；配置了真实 baseUrl 时走 HttpCrmClient（占位实现）。

import { TaskItem, TaskStatus } from '../tasks/task-types'

export interface MessageAnalysisResult {
  /** CRM 分析用户消息后生成的回复话术（用于自动模式生成 reply_message 任务）。 */
  replyText?: string
  /** 可选：CRM 建议的下一步动作（如 click_user / mark_failed 等）。 */
  action?: string
}

export interface CrmClient {
  /** 拉取待执行任务列表（CRM → 桌面端）。 */
  fetchPendingTasks(): Promise<TaskItem[]>
  /** 上传界面截图供 CRM 分析（桌面端 → CRM），返回服务端引用（URL / 本地路径）。 */
  uploadScreenshot(base64: string, scene: string, context?: string): Promise<string>
  /** 上报任务执行结果（桌面端 → CRM）。 */
  reportTaskResult(taskId: string, status: TaskStatus, message?: string): Promise<void>
  /** 发送聊天截图请求消息分析，返回生成的回复话术（双向交互）。 */
  analyzeMessage(chatBase64: string, target?: string): Promise<MessageAnalysisResult>
}

export interface CrmConfig {
  baseUrl?: string
  token?: string
}
