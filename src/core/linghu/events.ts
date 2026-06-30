// src/core/linghu/events.ts
// CRM 事件码 —— 对齐灵狐文档 D04 附录 D 的 61 事件码，v3.1 子集裁剪。
// 用于 reportEvent 上报，替代把事件塞进 message。

export const CRM_EVENTS = [
  // ── 加好友生命周期 ──
  'ADD_REQUEST_SENT',    // 好友申请已发送
  'FRIEND_ACCEPTED',     // 好友已通过
  'FRIEND_ADD_FAILED',   // 好友添加失败
  'ADD_LIMIT_REACHED',   // 今日添加达上限
  'ADD_BLOCKED',         // 申请被拉黑
  'ADD_RATE_LIMITED',    // 添加频率受限
  'ADD_BATCH_DONE',      // 本轮批量添加完成
  'REQUEST_EXPIRED',     // 申请已过期
  'REQUEST_REJECTED',    // 申请被拒绝
  'ALREADY_FRIEND',      // 已是好友
  'USER_NOT_FOUND',      // 账号搜索不到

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
  'STATUS_IDLE',          // 运行状态：空闲
  'STATUS_BUSY',          // 运行状态：忙碌
  'STATUS_LIMIT_REACHED', // 运行状态：今日达上限
  'STATUS_UI_ANOMALY',    // 运行状态：界面异常
  'HEARTBEAT_DELAYED',    // 心跳延迟（120s未收到）
  'UI_ANOMALY_ALERT',     // 界面异常告警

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
