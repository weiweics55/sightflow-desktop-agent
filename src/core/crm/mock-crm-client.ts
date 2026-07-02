// src/core/crm/mock-crm-client.ts
// 本地 Mock CRM —— 便于在没有真实 CRM 后端时跑通端到端流程。
//
//   fetchPendingTasks  从 `${baseDir}/crm-inbox.json` 读取待下发任务并清空（避免重复拉取）。
//                      inbox 条目形如 { type, payload, priority?, appType? }，由测试/UI 手动投递。
//   uploadScreenshot   把 base64 落盘到 `${baseDir}/crm-uploads/`，返回文件路径。
//   reportTaskResult   追加写 `${baseDir}/crm-results.jsonl` + 日志。
//   analyzeMessage     若注入了 generateReply（接 provider VLM）则用之，否则返回固定话术。

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'fs'
import { join } from 'path'
import { CrmClient, MessageAnalysisResult, HeartbeatSnapshot } from './crm-client'
import {
  TaskItem,
  TaskStatus,
  createTask,
  TaskType,
  TaskPayload,
  TaskPriority,
  AutomationConfig
} from '../tasks/task-types'
import { AppType } from '../rpa/types'
import { CrmEvent } from '../linghu/events'

export interface MockCrmDeps {
  /** 文件落点根目录（一般为 app.getPath('userData')）。 */
  baseDir: string
  log?: (msg: string) => void
  /** 可选：用 provider VLM 生成回复话术，作为 CRM "智能生成话术" 的本地替身。 */
  generateReply?: (chatBase64: string, target?: string) => Promise<string | undefined>
  /** 可选：基于文本生成回复话术（DB 感知源用），接 AIClient.getReplyFromText。 */
  generateReplyFromText?: (text: string, target?: string) => Promise<string | undefined>
}

interface InboxEntry {
  type: TaskType
  payload: TaskPayload
  priority?: TaskPriority
  appType?: AppType
  id?: string
}

export class MockCrmClient implements CrmClient {
  private readonly baseDir: string
  private readonly log: (msg: string) => void
  private readonly generateReply?: MockCrmDeps['generateReply']
  private readonly generateReplyFromText?: MockCrmDeps['generateReplyFromText']

  constructor(deps: MockCrmDeps) {
    this.baseDir = deps.baseDir
    this.log = deps.log ?? ((m) => console.log('[MockCrm]', m))
    this.generateReply = deps.generateReply
    this.generateReplyFromText = deps.generateReplyFromText
  }

  private inboxPath(): string {
    return join(this.baseDir, 'crm-inbox.json')
  }

  private automationConfigPath(): string {
    return join(this.baseDir, 'crm-automation-config.json')
  }

  private uploadsDir(): string {
    const dir = join(this.baseDir, 'crm-uploads')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    return dir
  }

  /**
   * 本地 Mock 版：从 `${baseDir}/crm-automation-config.json` 读取（CRM 侧/测试手动投放，
   * 格式 `{"dailyAddLimit":20,"addIntervalMin":10,"replyDelaySec":3}`）。文件不存在或内容
   * 不完整时返回 null，让调用方按"CRM 未下发参数"处理（阻止自动模式启动），而不是静默
   * 编造一个默认值。
   */
  async fetchAutomationConfig(): Promise<AutomationConfig | null> {
    const path = this.automationConfigPath()
    if (!existsSync(path)) {
      this.log('未找到 crm-automation-config.json，CRM 尚未下发自动化参数')
      return null
    }
    try {
      const raw = JSON.parse(readFileSync(path, 'utf-8'))
      const dailyAddLimit = Number(raw?.dailyAddLimit)
      const addIntervalMin = Number(raw?.addIntervalMin)
      const replyDelaySec = Number(raw?.replyDelaySec)
      if (
        !Number.isFinite(dailyAddLimit) ||
        !Number.isFinite(addIntervalMin) ||
        !Number.isFinite(replyDelaySec)
      ) {
        this.log('crm-automation-config.json 内容不完整，需含 dailyAddLimit/addIntervalMin/replyDelaySec')
        return null
      }
      return { dailyAddLimit, addIntervalMin, replyDelaySec }
    } catch (e: any) {
      this.log(`crm-automation-config.json 解析失败: ${e?.message || e}`)
      return null
    }
  }

  async fetchPendingTasks(): Promise<TaskItem[]> {
    const path = this.inboxPath()
    if (!existsSync(path)) return []
    let entries: InboxEntry[] = []
    try {
      const raw = JSON.parse(readFileSync(path, 'utf-8'))
      entries = Array.isArray(raw) ? raw : []
    } catch (e: any) {
      this.log(`inbox 解析失败: ${e?.message || e}`)
      return []
    }
    if (entries.length === 0) return []

    // 读取后清空 inbox，避免重复拉取（去重也由调度器兜底）。
    try {
      writeFileSync(path, '[]', 'utf-8')
    } catch {
      // ignore
    }

    const tasks = entries
      .filter((e) => e && e.type)
      .map((e) =>
        createTask({
          id: e.id,
          type: e.type,
          payload: e.payload ?? ({} as TaskPayload),
          appType: e.appType,
          priority: e.priority
        })
      )
    if (tasks.length > 0) this.log(`从 inbox 拉取 ${tasks.length} 个任务`)
    return tasks
  }

  async uploadScreenshot(base64: string, scene: string, context?: string): Promise<string> {
    const dir = this.uploadsDir()
    const data = base64.replace(/^data:image\/\w+;base64,/, '')
    const file = join(dir, `${scene}_${Date.now()}.jpg`)
    try {
      writeFileSync(file, Buffer.from(data, 'base64'))
      this.log(`截图已落盘: ${file}${context ? ` (${context})` : ''}`)
    } catch (e: any) {
      this.log(`截图落盘失败: ${e?.message || e}`)
    }
    return file
  }

  async reportTaskResult(taskId: string, status: TaskStatus, message?: string): Promise<void> {
    const line = JSON.stringify({ taskId, status, message, at: new Date().toISOString() })
    try {
      appendFileSync(join(this.baseDir, 'crm-results.jsonl'), line + '\n', 'utf-8')
    } catch {
      // ignore
    }
    this.log(`上报任务结果 #${taskId}: ${status}${message ? ` - ${message}` : ''}`)
  }

  async reportEvent(event: CrmEvent, payload?: Record<string, unknown>): Promise<void> {
    const line = JSON.stringify({
      event,
      payload: payload ?? {},
      at: new Date().toISOString()
    })
    try {
      appendFileSync(join(this.baseDir, 'crm-events.jsonl'), line + '\n', 'utf-8')
    } catch {
      // ignore
    }
    this.log(`事件上报: ${event}${payload ? ' ' + JSON.stringify(payload) : ''}`)
  }

  async sendHeartbeat(snapshot: HeartbeatSnapshot): Promise<void> {
    const line = JSON.stringify({
      ...snapshot,
      at: new Date().toISOString()
    })
    try {
      appendFileSync(join(this.baseDir, 'crm-heartbeat.jsonl'), line + '\n', 'utf-8')
    } catch {
      // ignore
    }
    this.log(
      `心跳: ${snapshot.status} | 队列${snapshot.queueDepth} | 加好友${snapshot.addCompletedToday}/${snapshot.addDailyLimit}`
    )
  }

  async analyzeMessage(chatBase64: string, target?: string): Promise<MessageAnalysisResult> {
    if (this.generateReply) {
      try {
        const replyText = await this.generateReply(chatBase64, target)
        if (replyText) return { replyText, action: 'reply' }
      } catch (e: any) {
        this.log(`generateReply 失败，回退固定话术: ${e?.message || e}`)
      }
    }
    return { replyText: '您好，已收到您的消息，我们会尽快回复您。', action: 'reply' }
  }

  async analyzeMessageText(text: string, target?: string): Promise<MessageAnalysisResult> {
    if (this.generateReplyFromText) {
      try {
        const replyText = await this.generateReplyFromText(text, target)
        if (replyText) return { replyText, action: 'reply' }
      } catch (e: any) {
        this.log(`generateReplyFromText 失败，回退固定话术: ${e?.message || e}`)
      }
    }
    return { replyText: '您好，已收到您的消息，我们会尽快回复您。', action: 'reply' }
  }
}
