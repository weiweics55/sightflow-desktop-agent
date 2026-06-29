// src/core/linghu/events.ts
// CRM 事件码 —— 对齐灵狐文档 D04 附录 D 的 61 事件码，v3.1 子集裁剪。
// 用于 reportEvent 上报，替代把事件塞进 message。

export const CRM_EVENTS = [
  // ── 加好友生命周期 ──
  'ADD_REQUEST_SENT',
  'FRIEND_ACCEPTED',
  'FRIEND_ADD_FAILED',

  // ── 消息生命周期 ──
  'MESSAGE_RECEIVED',
  'REPLY_SENT',
  'REPLY_FAILED',
  'MESSAGE_SENT',

  // ── 意向识别 ──
  'INTENT_Y_SCHEDULED',
  'INTENT_N_LOGGED',

  // ── 备注前缀切换 ──
  'REMARK_CHANGED_A_TO_R',
  'REMARK_CHANGE_FAILED',

  // ── 预约到店转人工 ──
  'APPOINTMENT_CONFIRMED',
  'AI_HANDOVER_COMPLETE',

  // ── 运行状态心跳 ──
  'STATUS_IDLE',
  'STATUS_BUSY',
  'STATUS_LIMIT_REACHED',
  'STATUS_UI_ANOMALY',

  // ── 语音兜底（CR-01 搁置） ──
  'VOICE_ESCALATE_TO_HUMAN',
  'VOICE_UPLOADED',

  // ── 首轮破冰 ──
  'FIRST_CONTACT_SENT',

  // ── 重开对话 ──
  'REOPEN_TRIGGERED'
] as const

export type CrmEvent = (typeof CRM_EVENTS)[number]

/** 类型守卫：检查字符串是否为已知 CrmEvent */
export function isCrmEvent(value: string): value is CrmEvent {
  return (CRM_EVENTS as readonly string[]).includes(value)
}
