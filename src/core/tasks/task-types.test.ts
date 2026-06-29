// task-types.test.ts — 任务类型扩展单测
import { describe, it, expect } from 'vitest'
import {
  createTask,
  defaultPriorityFor,
  TaskPriority,
  TaskType,
  AddFriendPayload,
  RemarkSwitchPayload,
  ReopenPayload
} from './task-types'

describe('task-types', () => {
  describe('createTask', () => {
    it('should create add_friend task with leadId', () => {
      const t = createTask({
        type: 'add_friend',
        payload: { target: 'wxid_abc', remark: 'hello', leadId: 'L001' } as AddFriendPayload
      })
      expect(t.type).toBe('add_friend')
      expect(t.priority).toBe(TaskPriority.Low)
      expect((t.payload as AddFriendPayload).leadId).toBe('L001')
    })

    it('should create remark_switch task', () => {
      const t = createTask({
        type: 'remark_switch',
        payload: {
          leadId: 'L001',
          oldPrefix: 'A',
          newPrefix: 'R',
          appointmentDetail: '预约确认'
        } as RemarkSwitchPayload
      })
      expect(t.type).toBe('remark_switch')
      expect(t.priority).toBe(TaskPriority.Normal)
    })

    it('should create reopen task', () => {
      const t = createTask({
        type: 'reopen',
        payload: { leadId: 'L001', reason: 'follow-up' } as ReopenPayload
      })
      expect(t.type).toBe('reopen')
      expect(t.priority).toBe(TaskPriority.Low)
    })

    it('should create voice_process task (placeholder)', () => {
      const t = createTask({
        type: 'voice_process',
        payload: {}
      })
      expect(t.type).toBe('voice_process')
      expect(t.priority).toBe(TaskPriority.Low)
    })

    it('should create first_contact task with high priority', () => {
      const t = createTask({
        type: 'first_contact',
        payload: { message: 'hello' }
      })
      expect(t.type).toBe('first_contact')
      expect(t.priority).toBe(TaskPriority.High)
    })
  })

  describe('defaultPriorityFor', () => {
    const cases: [TaskType, TaskPriority][] = [
      ['reply_message', TaskPriority.High],
      ['first_contact', TaskPriority.High],
      ['send_message', TaskPriority.Normal],
      ['remark_switch', TaskPriority.Normal],
      ['add_friend', TaskPriority.Low],
      ['reopen', TaskPriority.Low],
      ['voice_process', TaskPriority.Low]
    ]
    it.each(cases)('%s → priority %i', (type, expected) => {
      expect(defaultPriorityFor(type)).toBe(expected)
    })
  })
})
