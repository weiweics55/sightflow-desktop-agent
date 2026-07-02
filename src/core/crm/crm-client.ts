// src/core/crm/crm-client.ts
// CRM 客户端接口 —— 对齐灵狐文档 D02 §6 / D04 外部接口规范。
// 可插拔：本期默认走本地 MockCrmClient；配置了真实 baseUrl 时走 HttpCrmClient（占位实现）。

import { TaskItem, TaskStatus, AutomationConfig } from '../tasks/task-types'
import { CrmEvent } from '../linghu/events'

export interface MessageAnalysisResult {
  /** CRM 分析用户消息后生成的回复话术（用于自动模式生成 reply_message 任务）。 */
  replyText?: string
  /** 可选：CRM 建议的下一步动作（如 click_user / mark_failed 等）。 */
  action?: string
}

/** 桌面端运行状态 */
export type RunStatus = 'IDLE' | 'BUSY' | 'LIMIT_REACHED' | 'UI_ANOMALY'

/** 心跳快照：发送给 CRM 的状态摘要 */
export interface HeartbeatSnapshot {
  status: RunStatus
  queueDepth: number
  addCompletedToday: number
  addDailyLimit: number
  currentTaskType?: string
  windowHealthy: boolean
  timestamp: number
}

export interface CrmClient {
  /**
   * 拉取自动化运营参数（单日好友上限/添加间隔/回复延迟），取代本地设置面板手填。
   * 取不到（CRM 未配置/连不上/内容不完整）时返回 null——调用方应阻止自动模式启动，
   * 而不是静默回退到硬编码默认值。
   */
  fetchAutomationConfig(): Promise<AutomationConfig | null>
  /** 拉取待执行任务列表（CRM → 桌面端）。 */
  fetchPendingTasks(): Promise<TaskItem[]>
  /** 上传界面截图供 CRM 分析（桌面端 → CRM），返回服务端引用（URL / 本地路径）。 */
  uploadScreenshot(base64: string, scene: string, context?: string): Promise<string>
  /** 上报任务执行结果（桌面端 → CRM）。 */
  reportTaskResult(taskId: string, status: TaskStatus, message?: string): Promise<void>
  /** 发送聊天截图请求消息分析，返回生成的回复话术（双向交互）。 */
  analyzeMessage(chatBase64: string, target?: string): Promise<MessageAnalysisResult>
  /**
   * 基于**文本**的消息分析（DB 感知源用）：直接喂精确消息文本，免去截图 OCR。
   * 可选——未实现时 orchestrator 回退到截图法 analyzeMessage。
   */
  analyzeMessageText?(text: string, target?: string): Promise<MessageAnalysisResult>
  /** 上报结构化事件（替代把事件塞进 message）。 */
  reportEvent(event: CrmEvent, payload?: Record<string, unknown>): Promise<void>
  /** 发送 60s 运行状态心跳。 */
  sendHeartbeat(snapshot: HeartbeatSnapshot): Promise<void>
  /** 上传语音文件（CR-01 搁置占位，本轮不实现采集）。 */
  uploadVoice?(voiceBase64: string, context?: string): Promise<string>
}

export interface CrmConfig {
  baseUrl?: string
  token?: string
}
