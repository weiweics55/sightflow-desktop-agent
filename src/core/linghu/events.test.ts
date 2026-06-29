// events.test.ts — CRM 事件码单测
import { describe, it, expect } from 'vitest'
import { CRM_EVENTS, isCrmEvent, CrmEvent } from './events'

describe('events', () => {
  describe('CRM_EVENTS', () => {
    it('should contain v3.1 subset events', () => {
      expect(CRM_EVENTS).toContain('ADD_REQUEST_SENT')
      expect(CRM_EVENTS).toContain('FRIEND_ACCEPTED')
      expect(CRM_EVENTS).toContain('REPLY_SENT')
      expect(CRM_EVENTS).toContain('INTENT_Y_SCHEDULED')
      expect(CRM_EVENTS).toContain('REMARK_CHANGED_A_TO_R')
      expect(CRM_EVENTS).toContain('APPOINTMENT_CONFIRMED')
      expect(CRM_EVENTS).toContain('AI_HANDOVER_COMPLETE')
      expect(CRM_EVENTS).toContain('STATUS_IDLE')
      expect(CRM_EVENTS).toContain('STATUS_BUSY')
      expect(CRM_EVENTS).toContain('STATUS_LIMIT_REACHED')
      expect(CRM_EVENTS).toContain('STATUS_UI_ANOMALY')
      expect(CRM_EVENTS).toContain('VOICE_ESCALATE_TO_HUMAN')
      expect(CRM_EVENTS).toContain('FIRST_CONTACT_SENT')
      expect(CRM_EVENTS).toContain('REOPEN_TRIGGERED')
    })

    it('should be readonly (as const)', () => {
      // TypeScript compile-time check; runtime verify
      expect(Array.isArray(CRM_EVENTS)).toBe(true)
      expect(CRM_EVENTS.length).toBeGreaterThanOrEqual(20)
    })
  })

  describe('isCrmEvent', () => {
    it('should return true for valid events', () => {
      expect(isCrmEvent('ADD_REQUEST_SENT')).toBe(true)
      expect(isCrmEvent('REPLY_SENT')).toBe(true)
      expect(isCrmEvent('STATUS_IDLE')).toBe(true)
      expect(isCrmEvent('VOICE_ESCALATE_TO_HUMAN')).toBe(true)
    })

    it('should return false for invalid events', () => {
      expect(isCrmEvent('INVALID_EVENT')).toBe(false)
      expect(isCrmEvent('')).toBe(false)
      expect(isCrmEvent('unknown')).toBe(false)
    })

    it('should type-narrow in conditional', () => {
      const val: string = 'ADD_REQUEST_SENT'
      if (isCrmEvent(val)) {
        // TypeScript should narrow val to CrmEvent here
        const ev: CrmEvent = val
        expect(ev).toBe('ADD_REQUEST_SENT')
      } else {
        expect.fail('should have matched')
      }
    })
  })
})
