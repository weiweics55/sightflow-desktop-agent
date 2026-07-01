// src/core/linghu/message-source.ts
// 感知源抽象 —— 把"有哪些待处理的新消息"统一成结构化输出。
//
// DB 为主 + VLM 兜底（见 orchestrator）：
//   - DbMessageSource：读微信本地库，结构化拿到 talker/type/text/remark，消息级去重。
//   - VLM 路径仍保留在 orchestrator 内联（截图+VLM），DB 不可用时降级使用。
//
// 本模块只做"读 + 结构化 + 去重 + 前缀标注"的纯逻辑，便于单测；
// 所有"动作"（导航 / 发送）仍由 orchestrator 经 RPA 执行。
//
// 关联计划: 微信消息数据库读取 — 感知层优化方案

import { WeChatRawMessage, WeChatContact, WeChatMsgType } from '../rpa/wechat-db'
import { parsePrefix, RemarkPrefix } from './remark'

// ── 结构化消息 ──

export type MessageKind = 'text' | 'voice' | 'image' | 'link' | 'other'

/** 一条"可处理的新消息"，供 orchestrator 走【前缀闸门 → 路由 → 回复】。 */
export interface ActionableMessage {
  msgSvrId: string
  talkerId: string // 发送者 wxid（确定身份，可映射 leadId）
  kind: MessageKind
  text: string // 文本内容（语音/图片等为占位或空）
  remark: string | null // 联系人备注原文（前缀闸门用）
  prefix: RemarkPrefix | null // 从 remark 解析出的灵狐前缀
  createTime: number
  voicePath?: string // 语音消息的 silk 文件路径（若可用）
}

// ── 数据访问 seam（便于单测注入 fake） ──

/** message-source 依赖的最小 DB 读取契约；WeChatDbReader 结构上满足。 */
export interface MessageDbReader {
  pollNewMessages(): Promise<WeChatRawMessage[]>
  getContact(wxid: string): Promise<WeChatContact | null>
}

// ── 感知源接口 ──

export interface MessageSource {
  readonly kind: 'db' | 'vlm'
  /** 返回自上次轮询以来、尚未处理过的可处理消息（已去重、已过滤自己发的）。 */
  pollNewMessages(): Promise<ActionableMessage[]>
}

// ── 纯函数：非人工会话过滤 ──
//
// 公众号推送、文件传输助手、品牌服务聚合伪会话、群聊等不是 1:1 客户/线索，
// 不应触发自动回复（linghu 的业务模型是备注 A-/R- 前缀 + 加好友的 1:1 转化）。
// 实测发现：公众号消息在 WCDB 里会同时挂在真实公众号 wxid（gh_*）和
// brandsessionholder/brandservicesessionholder 聚合伪会话下，两个 talkerId 不同、
// 内容相同 —— 若不过滤，会被当成两条独立客户消息各生成一次回复。
// 群聊（@chatroom）同样排除：微信"折叠不常聊的群聊"功能会让同一条群消息在
// SessionTable 里产生两次时间戳跳变的写入（一次挂在 @placeholder_foldgroup
// 聚合伪会话下，一次挂在真实 @chatroom 下），被 sidecar 误判成两条"新消息"。

const NON_ACTIONABLE_TALKER_IDS = new Set(['filehelper'])

/** 是否为非人工会话（公众号 / 文件传输助手 / 品牌服务聚合伪会话 / 群聊），不应自动回复。 */
export function isNonActionableTalker(talkerId: string): boolean {
  if (NON_ACTIONABLE_TALKER_IDS.has(talkerId)) return true
  if (talkerId.startsWith('gh_')) return true // 公众号
  if (talkerId.startsWith('@placeholder')) return true // 折叠群聊等聚合占位会话
  if (talkerId.endsWith('@chatroom')) return true // 群聊
  if (/sessionholder$/i.test(talkerId)) return true // 品牌服务等聚合伪会话
  return false
}

// ── 纯函数：消息类型分类 ──

/** MSG.Type → 业务消息种类。 */
export function classifyMsgType(type: number): MessageKind {
  switch (type) {
    case WeChatMsgType.TEXT:
      return 'text'
    case WeChatMsgType.VOICE:
      return 'voice'
    case WeChatMsgType.IMAGE:
      return 'image'
    case WeChatMsgType.APP:
      return 'link' // 链接 / 文件 / 小程序
    default:
      return 'other'
  }
}

// ── DB 感知源 ──

export class DbMessageSource implements MessageSource {
  readonly kind = 'db' as const

  /** 消息级去重：已产出过的 msgSvrId 不再产出（防 UI 刷新/边界重复）。 */
  private readonly seen = new Set<string>()
  /** 备注缓存：同一 wxid 不重复查库。 */
  private readonly remarkCache = new Map<string, string | null>()

  constructor(private readonly reader: MessageDbReader) {}

  async pollNewMessages(): Promise<ActionableMessage[]> {
    const raw = await this.reader.pollNewMessages()
    const out: ActionableMessage[] = []

    for (const m of raw) {
      // 防自我循环：自己发出的消息不处理（IsSender 标志位，确定性）。
      if (m.isSender) continue
      // 非人工会话（公众号/文件传输助手/品牌聚合伪会话）不自动回复。
      if (isNonActionableTalker(m.talkerId)) continue
      // 消息级去重（MsgSvrID 唯一）。
      if (!m.msgSvrId || this.seen.has(m.msgSvrId)) continue
      this.seen.add(m.msgSvrId)

      const remark = await this.resolveRemark(m.talkerId)
      out.push({
        msgSvrId: m.msgSvrId,
        talkerId: m.talkerId,
        kind: classifyMsgType(m.type),
        text: m.content,
        remark,
        prefix: remark ? parsePrefix(remark) : null,
        createTime: m.createTime,
        voicePath: m.voicePath
      })
    }

    return out
  }

  /** 取联系人备注（带缓存）；无备注/查不到返回 null。 */
  private async resolveRemark(wxid: string): Promise<string | null> {
    if (this.remarkCache.has(wxid)) return this.remarkCache.get(wxid) ?? null
    let remark: string | null = null
    try {
      const contact = await this.reader.getContact(wxid)
      remark = contact?.remark ? contact.remark : null
    } catch {
      remark = null
    }
    this.remarkCache.set(wxid, remark)
    return remark
  }
}

// ── Sidecar 感知源（HTTP 桥接 wechat-local-mcp 工具，4.x 推荐路径） ──
//
// 复用已验证、已维护的 Python 管线（密钥/解密/WAL/zstd/分片/联系人解析），
// 经其 `GET /api/history?since=<ts>` 增量接口拉取已解析消息，TS 侧只做映射。
// 关联工程: E:\Source\wechat-local-mcp（monitor_web.py 暴露该接口）。

/** wechat-local-mcp `/api/history` 返回的单条消息（仅取需要字段）。 */
interface SidecarRawMessage {
  timestamp?: number
  username?: string // 会话对端 wxid / @chatroom
  chat?: string // 会话显示名（设了备注即备注名 → 前缀闸门用）
  sender?: string // 发送者显示名；自己发出为 'me'
  is_group?: boolean
  type?: string // 中文类型标签（文本/图片/语音/链接/文件…）
  content?: string
}

/** 可注入的 fetch（默认用全局 fetch；单测注入 fake）。 */
export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal }
) => Promise<{
  ok: boolean
  json: () => Promise<unknown>
}>

/** 中文类型标签 → 业务消息种类。 */
export function mapSidecarType(label: string | undefined): MessageKind {
  const t = label ?? ''
  if (t.includes('文本')) return 'text'
  if (t.includes('图片')) return 'image'
  if (t.includes('语音')) return 'voice'
  if (t.includes('链接') || t.includes('文件') || t.includes('小程序')) return 'link'
  return 'other'
}

export interface SidecarSourceOptions {
  baseUrl?: string // 默认 http://127.0.0.1:5678
  fetchImpl?: FetchLike
}

const DEFAULT_SIDECAR_URL = 'http://127.0.0.1:5678'

export class SidecarMessageSource implements MessageSource {
  readonly kind = 'db' as const

  private readonly baseUrl: string
  private readonly fetchImpl: FetchLike
  /** 游标：只取 timestamp > since 的消息（服务端严格大于）。 */
  private since = Math.floor(Date.now() / 1000)
  /** 消息级去重（sidecar 无稳定 msgId，用 username|ts|content 复合键）。 */
  private readonly seen = new Set<string>()

  private constructor(baseUrl: string, fetchImpl: FetchLike) {
    this.baseUrl = baseUrl.replace(/\/$/, '')
    this.fetchImpl = fetchImpl
  }

  /** 探活：sidecar 可达且返回 JSON 才装配；否则返回 null（上层降级 VLM）。 */
  static async create(opts: SidecarSourceOptions = {}): Promise<SidecarMessageSource | null> {
    const baseUrl = (opts.baseUrl ?? DEFAULT_SIDECAR_URL).replace(/\/$/, '')
    const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike)
    if (!fetchImpl) return null
    try {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 1500)
      const now = Math.floor(Date.now() / 1000)
      const res = await fetchImpl(`${baseUrl}/api/history?since=${now}&limit=1`, {
        signal: ctrl.signal
      })
      clearTimeout(timer)
      if (!res.ok) return null
      await res.json() // 确认是 JSON 接口
      return new SidecarMessageSource(baseUrl, fetchImpl)
    } catch {
      return null // sidecar 未运行 → 降级
    }
  }

  async pollNewMessages(): Promise<ActionableMessage[]> {
    let arr: SidecarRawMessage[]
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/history?since=${this.since}&limit=500`)
      if (!res.ok) return []
      const body = await res.json()
      arr = Array.isArray(body) ? (body as SidecarRawMessage[]) : []
    } catch {
      return []
    }

    const out: ActionableMessage[] = []
    let maxTs = this.since
    for (const m of arr) {
      const ts = Number(m.timestamp ?? 0)
      if (ts > maxTs) maxTs = ts

      const talkerId = String(m.username ?? '')
      // 群聊不自动回复（is_group 字段直接判断，双保险；talkerId 规则见 isNonActionableTalker）。
      if (m.is_group) continue
      // 非人工会话（公众号/文件传输助手/品牌聚合伪会话/群聊）不自动回复。
      if (isNonActionableTalker(talkerId)) continue
      // 防自我循环：自己发出的（sender='me'）跳过。
      if (m.sender === 'me') continue

      const text = String(m.content ?? '')
      const id = `${talkerId}|${ts}|${text.slice(0, 24)}`
      if (this.seen.has(id)) continue
      this.seen.add(id)

      const remark = typeof m.chat === 'string' && m.chat ? m.chat : null
      out.push({
        msgSvrId: id,
        talkerId,
        kind: mapSidecarType(m.type),
        text,
        remark,
        prefix: remark ? parsePrefix(remark) : null,
        createTime: ts
      })
    }

    // 游标留 1 秒重叠窗口防同秒漏读，靠 seen 去重；seen 过大时清理。
    this.since = maxTs > 0 ? Math.max(this.since, maxTs - 1) : this.since
    if (this.seen.size > 5000) this.seen.clear()
    return out
  }
}
