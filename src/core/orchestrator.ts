// src/core/orchestrator.ts
// 自动模式编排器 —— 对齐灵狐文档 D03 自动模式主循环（四个并行检测器）。
//
// 启动后：
//   1. 初始 measureLayout（VLM 布局测量）
//   2. TaskScheduler.start()  → 内部负责 CRM 拉取(30s) + 任务处理(2s)
//   3. 窗口变化检测 (5s)       → 变化则 clearLayoutCache + 重新 measureLayout
//   4. 未读检测 (3s)          → 命中则打开会话 → 截图上传 CRM → 生成 reply_message 任务
//
// 所有"驱动鼠标键盘"的工作（任务执行 / 未读点击 / 重初始化）共用一把输入锁 AsyncMutex，
// 串行化执行，避免并发抢占鼠标。

import { DesktopDevice } from './device'
import { TaskScheduler } from './tasks/task-scheduler'
import { TaskExecutor } from './tasks/task-executor'
import { TaskStore } from './tasks/task-store'
import { createTask, TaskItem, TaskPriority, AutomationConfig } from './tasks/task-types'
import { CrmClient } from './crm/crm-client'
import { AppType } from './rpa/types'
import { getWechatWindowInfo } from './rpa/window-utils'
import { clearLayoutCache } from './rpa/vision-utils'
import { delay } from './rpa/util'
import { HeartbeatService } from './linghu/heartbeat'
import { shouldHandleChat } from './linghu/remark'
import { MessageSource, SidecarMessageSource } from './linghu/message-source'
import { transcribeVoice, VoiceTranscriber } from './rpa/voice-utils'

/** 运行模式：auto = 全自动任务编排；assisted = 仅监控聊天变化 + 上传 CRM 等人工指令。 */
export type OperationMode = 'auto' | 'assisted'

type LogFn = (type: 'thinking' | 'reply' | 'skip' | 'error', content: string) => void
type Bounds = { x: number; y: number; width: number; height: number }

/** 简易异步互斥锁：把传入的异步任务串行化执行。 */
class AsyncMutex {
  private tail: Promise<unknown> = Promise.resolve()

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn)
    this.tail = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }
}

export interface OrchestratorOptions {
  appType: AppType
  device: DesktopDevice
  store: TaskStore
  crm: CrmClient
  log?: LogFn
  getAutomation?: () => AutomationConfig
  windowCheckIntervalMs?: number // default 5000
  unreadCheckIntervalMs?: number // default 3000
  windowMovePx?: number // default 5
  // ── DB 感知源（DB 为主 + VLM 兜底） ──
  enableDbSource?: boolean // default true；置 false 强制走 VLM 视觉感知
  sidecarUrl?: string // wechat-local-mcp sidecar 地址（默认 http://127.0.0.1:5678）
  voiceTranscriber?: VoiceTranscriber // 语音 ASR（缺省语音转人工兜底）
}

export class Orchestrator {
  private readonly mutex = new AsyncMutex()
  private readonly scheduler: TaskScheduler
  private windowTimer: NodeJS.Timeout | null = null
  private unreadTimer: NodeJS.Timeout | null = null
  private running = false
  private reinitializing = false
  private checkingUnread = false
  private lastBounds: Bounds | null = null
  private readonly heartbeat: HeartbeatService
  /** DB 感知源（sidecar）；null 表示降级走 VLM 视觉感知。 */
  private dbSource: MessageSource | null = null
  /** VLM 兜底路径去重冷却：username → 冷却到期的时间戳（而非"上次处理时间"，
   * 避免每次检查都要重新用一个可能过期的时长去计算）。
   * 自己发送回复会让联系人列表变化，可能被下一轮 VLM 扫描误判成"仍未读"，
   * 短时间内跳过同一联系人的重复触发，避免死循环/重复处理。
   *
   * 两段式设置，而不是一次性套用一个大的静态时长：
   * 1. 核对通过、刚决定要处理时（checkUnreadViaVlm）：先按「已配置的回复延迟 +
   *    兜底缓冲」估算一个较长的冷却期——这只是兜底，防止 CRM 分析/排队/发送
   *    期间同一联系人被重复入队；此时回复往往还没真正发出、列表也还没变化。
   * 2. 回复真正发出后（TaskExecutor 的 onReplySent 回调）：把冷却收紧到一个
   *    很短的"列表结算"窗口——从这一刻起才是列表真正因为我们自己的动作而
   *    变化的时间点，没必要继续沿用第 1 步那个悲观的长估算，否则同一联系人
   *    在这段时间内发来的真实新消息也会被冷却静默吞掉。 */
  private readonly unreadCooldownExpiry = new Map<string, number>()
  private static readonly UNREAD_HANDLED_COOLDOWN_BUFFER_MS = 30000
  /** 回复真正发出后的收紧窗口：只需盖住"列表视觉结算 + 下一轮轮询"这段时间。 */
  private static readonly UNREAD_POST_SEND_SETTLE_MS = 8000

  private getUnreadHandledCooldownMs(): number {
    const replyDelaySec = this.opts.getAutomation?.().replyDelaySec ?? 3
    return replyDelaySec * 1000 + Orchestrator.UNREAD_HANDLED_COOLDOWN_BUFFER_MS
  }

  constructor(private readonly opts: OrchestratorOptions) {
    const executor = new TaskExecutor({
      getDevice: () => opts.device,
      getAutomation: opts.getAutomation,
      reportEvent: (event, payload) => opts.crm.reportEvent(event, payload),
      onReplySent: (target) => {
        this.unreadCooldownExpiry.set(target, Date.now() + Orchestrator.UNREAD_POST_SEND_SETTLE_MS)
      }
    })
    this.scheduler = new TaskScheduler({
      store: opts.store,
      executor,
      crm: opts.crm,
      log: (m) => this.log('thinking', m),
      runExclusive: (fn) => this.mutex.runExclusive(fn),
      getAutomation: opts.getAutomation
    })

    // Phase 3: 60s 运行状态心跳
    this.heartbeat = new HeartbeatService({
      collectInput: async () => {
        const auto = opts.getAutomation?.() ?? {
          dailyAddLimit: 0,
          addIntervalMin: 0,
          replyDelaySec: 0
        }
        const windowHealthy = (await opts.device.getWindowHealth?.()) ?? true
        return {
          queueDepth: this.scheduler.pendingCount,
          addCompletedToday: opts.store.countCompletedToday('add_friend'),
          addDailyLimit: auto.dailyAddLimit,
          windowHealthy,
          currentTaskType: this.scheduler.currentTaskType
        }
      },
      sendHeartbeat: (snapshot) => opts.crm.sendHeartbeat(snapshot)
    })
  }

  get isRunning(): boolean {
    return this.running
  }

  /** 供 IPC 在自动模式下把手动任务投递到编排器的调度器（与未读任务共用同一队列/锁）。 */
  enqueueTask(task: TaskItem): boolean {
    return this.scheduler.enqueue(task)
  }

  retryTask(taskId: string): boolean {
    return this.scheduler.retry(taskId)
  }

  private log(type: 'thinking' | 'reply' | 'skip' | 'error', content: string): void {
    if (this.opts.log) this.opts.log(type, content)
    else console.log(`[Orchestrator] [${type}] ${content}`)
  }

  async start(): Promise<{ success: boolean; error?: string }> {
    if (this.running) return { success: true }

    this.opts.device.setAppType(this.opts.appType)
    await this.opts.device.onSessionStart?.()

    // 1. 初始布局测量
    this.log('thinking', '正在识别微信窗口布局...')
    const measure = await this.opts.device.measureLayout()
    if (!measure.success) {
      return { success: false, error: measure.error || '布局测量失败' }
    }
    const info = await getWechatWindowInfo(this.opts.appType)
    this.lastBounds = info?.bounds ?? null

    // 1.5 选择感知源：DB 为主，失败降级 VLM（沿用「输入模式」日志范式）
    await this.initPerceptionSource()

    this.running = true

    // 2. 任务调度（含 CRM 拉取 + 处理）
    this.scheduler.start()

    // 3. 运行状态心跳（60s，独立定时器）
    this.heartbeat.start()

    // 4 & 5. 并行检测定时器
    this.windowTimer = setInterval(
      () => void this.checkWindowChange(),
      this.opts.windowCheckIntervalMs ?? 5000
    )
    this.unreadTimer = setInterval(
      () => void this.checkUnread(),
      this.opts.unreadCheckIntervalMs ?? 3000
    )

    this.log('reply', '自动模式已启动')
    return { success: true }
  }

  async stop(): Promise<void> {
    if (!this.running) return
    this.running = false

    this.heartbeat.stop()

    if (this.windowTimer) {
      clearInterval(this.windowTimer)
      this.windowTimer = null
    }
    if (this.unreadTimer) {
      clearInterval(this.unreadTimer)
      this.unreadTimer = null
    }

    await this.scheduler.stop()
    this.dbSource = null
    await this.opts.device.onSessionStop?.()
    this.log('skip', '自动模式已停止')
  }

  // ── 感知源选择：DB sidecar 为主 + VLM 兜底 ──
  private async initPerceptionSource(): Promise<void> {
    this.dbSource = null
    // 仅微信支持 DB 读取；企业微信等一律走 VLM。
    if (this.opts.enableDbSource === false || this.opts.appType !== 'wechat') {
      this.log('thinking', '感知模式：视觉（截图 + VLM）')
      return
    }
    try {
      const src = await SidecarMessageSource.create({ baseUrl: this.opts.sidecarUrl })
      if (src) {
        this.dbSource = src
        this.log('thinking', '感知模式：数据库（wechat-local-mcp sidecar，VLM 兜底）')
      } else {
        this.log('thinking', '感知模式：视觉（截图 + VLM）— sidecar 不可达，已降级')
      }
    } catch (e: any) {
      this.log('thinking', `感知模式：视觉（截图 + VLM）— sidecar 初始化异常已降级: ${e?.message || e}`)
    }
  }

  // ── 检测器 A：窗口变化（对齐 D02 §2.4，>5px 视为变化） ──
  private async checkWindowChange(): Promise<void> {
    if (!this.running || this.reinitializing) return
    const info = await getWechatWindowInfo(this.opts.appType)

    // 微信窗口已退出：停止编排器，防止后续任务在无窗口状态下执行
    if (!info?.bounds) {
      if (this.lastBounds) {
        this.log('error', '检测到微信窗口已关闭，正在停止自动模式...')
        this.lastBounds = null
        // 异步停止，不阻塞当前检测循环
        void this.stop()
      }
      return
    }

    const b: Bounds = info.bounds
    const last = this.lastBounds
    const movePx = this.opts.windowMovePx ?? 5
    const changed =
      !last ||
      Math.abs(b.x - last.x) > movePx ||
      Math.abs(b.y - last.y) > movePx ||
      Math.abs(b.width - last.width) > movePx ||
      Math.abs(b.height - last.height) > movePx
    if (!changed) return

    this.reinitializing = true
    this.log('thinking', '检测到微信窗口变化，正在重新初始化布局...')
    await this.mutex.runExclusive(async () => {
      clearLayoutCache(this.opts.appType)
      const r = await this.opts.device.measureLayout()
      if (r.success) {
        this.lastBounds = b
        this.log('thinking', '布局重初始化完成')
      } else {
        this.log('error', `重初始化失败: ${r.error || '未知'}`)
      }
    })
    this.reinitializing = false
  }

  // ── 检测器 B：未读消息 → 生成回复任务（DB 为主；VLM 兜底走联系人列表变化 →
  // 找 A- 未读联系人 → 点击 → 核对用户名 → 处理消息） ──
  private async checkUnread(): Promise<void> {
    if (!this.running || this.checkingUnread || this.reinitializing) return
    if (this.scheduler.isProcessing) return
    this.checkingUnread = true
    try {
      if (this.dbSource) {
        await this.checkUnreadViaDb(this.dbSource)
      } else {
        await this.checkUnreadViaVlm()
      }
    } catch (e: any) {
      this.log('error', `未读处理异常: ${e?.message || e}`)
    } finally {
      this.checkingUnread = false
    }
  }

  // ── DB 路径：结构化读取新消息 → 前缀闸门 → 类型路由 → 生成回复 ──
  // 仅做"读 + 生成 + 入队"，不占输入锁；实际发送由调度器经 RPA 串行执行。
  private async checkUnreadViaDb(source: MessageSource): Promise<void> {
    const messages = await source.pollNewMessages()
    if (messages.length === 0) return

    for (const m of messages) {
      // 前缀闸门：R-（人工跟进中）/ Y-（已预约到店）跳过
      if (!shouldHandleChat(m.prefix)) {
        this.log('skip', `前缀闸门: ${m.talkerId} 备注 ${m.prefix}-，跳过`)
        continue
      }

      let replyText: string | null = null
      if (m.kind === 'text' || m.kind === 'link') {
        replyText = await this.analyzeText(m.text, m.talkerId)
      } else if (m.kind === 'voice') {
        const transcript = m.voicePath
          ? await transcribeVoice(m.voicePath, this.opts.voiceTranscriber)
          : null
        if (!transcript) {
          // 转写不可用 → 语音转人工兜底
          this.scheduler.enqueue(
            createTask({
              type: 'voice_process',
              payload: { talkerId: m.talkerId, msgSvrId: m.msgSvrId, voicePath: m.voicePath },
              appType: this.opts.appType,
              priority: TaskPriority.Low
            })
          )
          this.log('thinking', `语音消息转人工兜底: ${m.talkerId}`)
          continue
        }
        this.log('thinking', `语音转写: ${transcript.slice(0, 40)}`)
        replyText = await this.analyzeText(transcript, m.talkerId)
      } else {
        // image / other：暂不自动回复
        continue
      }

      if (replyText) {
        // 发送者已确定 → 搜索定位该 talker 再发送（复用 send_message 的"搜索目标→发送"）
        const task = createTask({
          type: 'send_message',
          payload: { target: m.talkerId, message: replyText },
          appType: this.opts.appType,
          priority: TaskPriority.High
        })
        this.scheduler.enqueue(task)
        this.log('reply', `生成回复 → ${m.talkerId}: ${replyText.slice(0, 40)}`)
      }
    }
  }

  /** 文本消息分析：优先用 CRM 的文本分析；未实现则返回 null（不强行回退截图）。 */
  private async analyzeText(text: string, target: string): Promise<string | null> {
    if (this.opts.crm.analyzeMessageText) {
      const r = await this.opts.crm.analyzeMessageText(text, target)
      return r.replyText ?? null
    }
    return null
  }

  // ── VLM 兜底路径：联系人列表变化 → 找 A- 未读联系人 → 点击 → 核对用户名 → 处理消息
  // （DB 不可用时使用；A- 前缀闸门已前移到 findHandleableUnreadContact 内部完成，
  // 严格要求红点和 A- 前缀同时成立，故此处无需再调用 shouldHandleChat/detectRemarkPrefix）──
  private async checkUnreadViaVlm(): Promise<void> {
    // Step 1: 检测联系人列表是否有变化（图像对比，快速门控）
    const changed = await this.opts.device.hasContactListChanged?.()
    if (!changed) return

    // Step 2: VLM 扫描联系人列表，找有未读消息且备注以 A- 开头的联系人
    const target = await this.opts.device.findHandleableUnreadContact?.()
    if (!target) {
      this.log('skip', '联系人列表有变化，但未找到有未读消息的 A- 联系人')
      return
    }
    const label = target.username || `(${target.coords[0]}, ${target.coords[1]})`

    // 冷却闸门：刚处理过的联系人短时间内跳过，防止自己回复导致的列表变化
    // 被下一轮 VLM 扫描误判成"仍未读"，造成死循环重复点击/处理。
    const expiry = this.unreadCooldownExpiry.get(target.username)
    if (expiry !== undefined && Date.now() < expiry) {
      this.log(
        'skip',
        `联系人 "${label}" 刚处理过（冷却中，剩余 ${Math.ceil((expiry - Date.now()) / 1000)}s），跳过重复触发`
      )
      return
    }

    this.log('thinking', `找到 A- 未读联系人 "${label}"，点击进入会话`)

    await this.mutex.runExclusive(async () => {
      // Step 3: 点击该联系人
      await this.opts.device.clickUnreadContact(target.coords)
      await delay(500)

      // Step 4: 核对聊天页面用户名是否与识别结果一致
      if (target.username) {
        const verified = await this.opts.device.verifyOpenedContact?.(target.username)
        if (!verified) {
          this.log('skip', `用户名核对不一致，跳过（预期: ${target.username}）`)
          return
        }
        this.log('thinking', `用户名核对通过: ${target.username}`)
        // 兜底冷却：先按悲观估算防止 CRM 分析/排队/回复延迟期间被重复入队；
        // 回复真正发出后 onReplySent 回调会把它收紧成一个精确的短窗口。
        this.unreadCooldownExpiry.set(target.username, Date.now() + this.getUnreadHandledCooldownMs())
      }

      // Step 5: 上传截图 + CRM 分析 + 生成回复任务
      const shot = await this.opts.device.screenshot()
      const ref = await this.opts.crm.uploadScreenshot(shot, 'unread_chat')
      this.log('thinking', `已上传聊天截图: ${ref}`)

      const analysis = await this.opts.crm.analyzeMessage(shot)
      if (analysis.replyText) {
        const task = createTask({
          type: 'reply_message',
          // 带上 target，供 TaskExecutor 的 onReplySent 回调精确收紧该联系人的冷却窗口。
          payload: { target: target.username || undefined, message: analysis.replyText },
          appType: this.opts.appType,
          priority: TaskPriority.High
        })
        this.scheduler.enqueue(task)
        this.log('thinking', `CRM 生成回复任务: ${analysis.replyText.slice(0, 40)}`)
      }
    })
  }
}
