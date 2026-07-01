// src/core/linghu/remark.ts
// 备注前缀解析工具 —— A-（AI 跟进）/ R-（人工跟进）/ Y-（已预约到店，中间态）前缀互转。
// 所有字母前缀均为大写。纯函数，零副作用，便于单测。

const AI_PREFIX = 'A-'
const HUMAN_PREFIX = 'R-'
const BOOKED_PREFIX = 'Y-'

/** 灵狐备注前缀：A=AI 跟进 / R=人工跟进 / Y=已预约到店（中间态） */
export type RemarkPrefix = 'A' | 'R' | 'Y'

/** 从线索 ID 构建 AI 跟进备注 "A-{leadId}" */
export function buildAiRemark(leadId: string): string {
  return `${AI_PREFIX}${leadId}`
}

/** 将 AI 跟进备注切换为人工跟进 "R-{leadId}"（ID 保持不变） */
export function switchToHuman(remark: string): string | null {
  const leadId = extractLeadId(remark)
  if (leadId === null) return null
  return `${HUMAN_PREFIX}${leadId}`
}

/** 从备注中提取前缀：'A' | 'R' | 'Y' | null（非灵狐格式或无前缀返回 null） */
export function parsePrefix(remark: string): RemarkPrefix | null {
  if (remark.startsWith(AI_PREFIX)) return 'A'
  if (remark.startsWith(HUMAN_PREFIX)) return 'R'
  if (remark.startsWith(BOOKED_PREFIX)) return 'Y'
  return null
}

/** 从 "A-xxx" / "R-xxx" / "Y-xxx" 中提取线索 ID */
export function extractLeadId(remark: string): string | null {
  const trimmed = remark.trim()
  if (trimmed.startsWith(AI_PREFIX)) {
    const id = trimmed.slice(AI_PREFIX.length)
    return id.length > 0 ? id : null
  }
  if (trimmed.startsWith(HUMAN_PREFIX)) {
    const id = trimmed.slice(HUMAN_PREFIX.length)
    return id.length > 0 ? id : null
  }
  if (trimmed.startsWith(BOOKED_PREFIX)) {
    const id = trimmed.slice(BOOKED_PREFIX.length)
    return id.length > 0 ? id : null
  }
  return null
}

/** 前缀闸门决策：给定前缀，判断是否应处理该会话 */
export function shouldHandleChat(prefix: RemarkPrefix | null): boolean {
  // R- 人工跟进中 / Y- 已预约到店（等待人工接待）→ 跳过不自动回复
  // A- 或 null（未标记）→ 正常处理
  return prefix !== 'R' && prefix !== 'Y'
}
