// src/core/tasks/task-executor.ts
// 任务执行器 —— 把 TaskItem 映射到现有 DesktopDevice 能力，不重复造轮子。
//
//   add_friend     → device.addFriend()            （复用 RPADevice 加好友全流程）
//   send_message   → device.sendMessageToTarget()   （M2 新增的"搜索目标→发送"）
//   reply_message  → device.sendMessage()           （当前会话直接发送）

import { DesktopDevice } from '../device'
import { TaskItem, AddFriendPayload, SendMessagePayload, AutomationConfig } from './task-types'
import { delay } from '../rpa/util'

export interface TaskExecutionResult {
  success: boolean
  message?: string
}

export interface TaskExecutorDeps {
  /** 取得（或按任务构建）用于执行的设备实例。 */
  getDevice: (task: TaskItem) => Promise<DesktopDevice> | DesktopDevice
  /** 可选：自动化参数（回复延迟等）。 */
  getAutomation?: () => AutomationConfig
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
        const r = await device.addFriend(p.target, p.verifyMessage, p.remark)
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
