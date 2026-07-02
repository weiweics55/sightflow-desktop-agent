// src/core/tasks/task-executor.ts
// 任务执行器 —— 把 TaskItem 映射到现有 DesktopDevice 能力，不重复造轮子。
//
//   add_friend     → device.addFriend()            （复用 RPADevice 加好友全流程）
//   send_message   → device.sendMessageToTarget()   （M2 新增的"搜索目标→发送"）
//   reply_message  → device.sendMessage()           （当前会话直接发送）

import { DesktopDevice } from '../device'
import {
  TaskItem,
  AddFriendPayload,
  SendMessagePayload,
  RemarkSwitchPayload,
  AutomationConfig
} from './task-types'
import { delay } from '../rpa/util'
import { buildAiRemark } from '../linghu/remark'
import { CrmEvent } from '../linghu/events'

export interface TaskExecutionResult {
  success: boolean
  message?: string
}

export interface TaskExecutorDeps {
  /** 取得（或按任务构建）用于执行的设备实例。 */
  getDevice: (task: TaskItem) => Promise<DesktopDevice> | DesktopDevice
  /** 可选：自动化参数（回复延迟等）。 */
  getAutomation?: () => AutomationConfig
  /** 可选：CRM 事件上报回调（由编排器注入）。 */
  reportEvent?: (event: CrmEvent, payload?: Record<string, unknown>) => Promise<void>
  /** 可选：回复消息真正发送完成时的回调（由编排器注入，用于收紧未读去重冷却窗口）。 */
  onReplySent?: (target: string) => void
}

export class TaskExecutor {
  constructor(private readonly deps: TaskExecutorDeps) {}

  async execute(task: TaskItem): Promise<TaskExecutionResult> {
    const device = await this.deps.getDevice(task)

    switch (task.type) {
      case 'add_friend': {
        const p = task.payload as AddFriendPayload
        if (!p?.target) return { success: false, message: '缺少目标（微信号/手机号）' }
        if (!device.addFriend)
          return { success: false, message: '当前设备不支持加好友（仅 RPADevice）' }

        // 若 payload 有 leadId 但无 remark，自动生成 A-{leadId} 备注
        const remark = p.remark ?? (p.leadId ? buildAiRemark(p.leadId) : undefined)

        console.log(
          '[TaskExecutor] add_friend payload:',
          JSON.stringify({ target: p.target, verifyMessage: p.verifyMessage, remark, leadId: p.leadId })
        )

        const r = await device.addFriend(p.target, p.verifyMessage, remark)

        const outcomeEventMap: Partial<Record<string, CrmEvent>> = {
          sent:           'ADD_REQUEST_SENT',
          already_friend: 'ALREADY_FRIEND',
          already_sent:   'ADD_REQUEST_SENT',
          not_found:      'USER_NOT_FOUND',
          blocked:        'ADD_BLOCKED',
          rate_limited:   'ADD_RATE_LIMITED',
        }
        const event: CrmEvent = r.outcome
          ? (outcomeEventMap[r.outcome] ?? 'FRIEND_ADD_FAILED')
          : r.success ? 'ADD_REQUEST_SENT' : 'FRIEND_ADD_FAILED'

        await this.deps.reportEvent?.(event, {
          leadId: p.leadId,
          target: p.target,
          outcome: r.outcome,
          error: r.error
        })
        return { success: r.success, message: r.error }
      }

      case 'send_message': {
        const p = task.payload as SendMessagePayload
        if (!p?.message) return { success: false, message: '缺少消息内容' }
        if (!p?.target) return { success: false, message: '主动咨询缺少目标用户' }
        if (!device.sendMessageToTarget) {
          return { success: false, message: '当前设备不支持主动咨询（仅 RPADevice）' }
        }
        await this.applyReplyDelay()
        const r = await device.sendMessageToTarget(p.target, p.message)
        return { success: r.success, message: r.error }
      }

      case 'reply_message': {
        const p = task.payload as SendMessagePayload
        if (!p?.message) return { success: false, message: '缺少回复内容' }
        // 回复任务：发送前按「消息回复延迟」停顿，模拟真人阅读时间。
        await this.applyReplyDelay()
        // 默认目标已在当前会话，直接发送。
        await device.sendMessage(p.message)
        await this.deps.reportEvent?.('REPLY_SENT', { message: p.message.slice(0, 80) })
        // 回复真正发出后回调：让编排器把该联系人的未读去重冷却收紧到一个
        // 精确的"刚发完"短窗口，而不是继续用入队时预估的整条流水线时长。
        if (p.target) this.deps.onReplySent?.(p.target)
        return { success: true }
      }

      case 'remark_switch': {
        const p = task.payload as RemarkSwitchPayload
        if (!p?.leadId) return { success: false, message: '缺少线索 ID' }
        if (!device.switchRemarkToHuman) {
          return {
            success: false,
            message: '当前设备不支持备注切换（仅 RPADevice）'
          }
        }
        const newPrefix = p.newPrefix ?? 'R'
        const r = await device.switchRemarkToHuman(p.leadId, p.oldPrefix ?? 'A', newPrefix)
        if (!r.success) {
          await this.deps.reportEvent?.('REMARK_CHANGE_FAILED', {
            leadId: p.leadId,
            error: r.error
          })
          return { success: false, message: r.error }
        }

        // 发送收尾确认话术（预约详情）——与切换方向无关，只要提供了就发送。
        if (p.appointmentDetail) {
          await device.sendMessage(p.appointmentDetail)
        }

        // 三连事件（REMARK_CHANGED_A_TO_R / APPOINTMENT_CONFIRMED / AI_HANDOVER_COMPLETE）
        // 对应的是「预约到店转人工」业务流程，仅在切到 R- 时上报；反向切换（测试用）不涉及该业务事件。
        if (newPrefix !== 'R') {
          return { success: true }
        }

        await this.deps.reportEvent?.('REMARK_CHANGED_A_TO_R', {
          leadId: p.leadId
        })
        await this.deps.reportEvent?.('APPOINTMENT_CONFIRMED', {
          leadId: p.leadId,
          detail: p.appointmentDetail
        })
        await this.deps.reportEvent?.('AI_HANDOVER_COMPLETE', {
          leadId: p.leadId
        })
        return { success: true }
      }

      case 'voice_process': {
        // CR-01 搁置：兜底转人工，不做音频采集
        await this.deps.reportEvent?.('VOICE_ESCALATE_TO_HUMAN', {
          taskId: task.id,
          hint: '请改文字沟通'
        })
        return { success: true, message: '语音已转人工兜底（音频采集未启用）' }
      }

      case 'first_contact': {
        const p = task.payload as SendMessagePayload
        if (!p?.message) return { success: false, message: '缺少破冰消息内容' }
        await this.applyReplyDelay()
        await device.sendMessage(p.message)
        await this.deps.reportEvent?.('FIRST_CONTACT_SENT', { message: p.message.slice(0, 80) })
        return { success: true }
      }

      case 'reopen': {
        // 重开对话：发送预设重开话术
        const p = task.payload as SendMessagePayload
        if (!p?.message) return { success: false, message: '缺少重开消息内容' }
        await device.sendMessage(p.message)
        await this.deps.reportEvent?.('REOPEN_TRIGGERED', {
          leadId: (task.payload as Record<string, unknown>).leadId
        })
        return { success: true }
      }

      default:
        return { success: false, message: `未知任务类型: ${(task as TaskItem).type}` }
    }
  }

  private async applyReplyDelay(): Promise<void> {
    const sec = this.deps.getAutomation?.().replyDelaySec ?? 0
    if (sec > 0) await delay(sec * 1000)
  }
}
