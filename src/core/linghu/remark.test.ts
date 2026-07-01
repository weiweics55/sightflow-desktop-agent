// remark.test.ts — 备注前缀解析纯函数单测
import { describe, it, expect } from 'vitest'
import {
  buildAiRemark,
  switchToHuman,
  parsePrefix,
  extractLeadId,
  shouldHandleChat
} from './remark'

describe('remark utils', () => {
  describe('buildAiRemark', () => {
    it('should build A- prefix remark from leadId', () => {
      expect(buildAiRemark('L001')).toBe('A-L001')
      expect(buildAiRemark('abc123')).toBe('A-abc123')
    })

    it('should handle empty leadId', () => {
      expect(buildAiRemark('')).toBe('A-')
    })
  })

  describe('parsePrefix', () => {
    it('should return A for A- prefix', () => {
      expect(parsePrefix('A-L001')).toBe('A')
      expect(parsePrefix('A- test user')).toBe('A')
    })

    it('should return R for R- prefix', () => {
      expect(parsePrefix('R-L001')).toBe('R')
      expect(parsePrefix('R-John')).toBe('R')
    })

    it('should return Y for Y- prefix', () => {
      expect(parsePrefix('Y-L001')).toBe('Y')
      expect(parsePrefix('Y-John')).toBe('Y')
    })

    it('should return null for non-linghu remarks', () => {
      expect(parsePrefix('普通备注')).toBe(null)
      expect(parsePrefix('')).toBe(null)
      expect(parsePrefix('a-L001')).toBe(null) // 小写不匹配
      expect(parsePrefix('y-L001')).toBe(null) // 小写不匹配，前缀均为大写
      expect(parsePrefix('AR-xxx')).toBe(null)
    })
  })

  describe('switchToHuman', () => {
    it('should switch A- to R- keeping same leadId', () => {
      expect(switchToHuman('A-L001')).toBe('R-L001')
      expect(switchToHuman('A-cust_42')).toBe('R-cust_42')
    })

    it('should re-switch R- to R- (idempotent)', () => {
      expect(switchToHuman('R-L001')).toBe('R-L001')
    })

    it('should return null for non-linghu remarks', () => {
      expect(switchToHuman('普通备注')).toBe(null)
      expect(switchToHuman('')).toBe(null)
    })
  })

  describe('extractLeadId', () => {
    it('should extract leadId from A- prefix', () => {
      expect(extractLeadId('A-L001')).toBe('L001')
      expect(extractLeadId('A-customer_99')).toBe('customer_99')
    })

    it('should extract leadId from R- prefix', () => {
      expect(extractLeadId('R-L001')).toBe('L001')
    })

    it('should extract leadId from Y- prefix', () => {
      expect(extractLeadId('Y-L001')).toBe('L001')
    })

    it('should return null when no prefix', () => {
      expect(extractLeadId('hello')).toBe(null)
      expect(extractLeadId('')).toBe(null)
    })

    it('should return null when prefix but empty id', () => {
      expect(extractLeadId('A-')).toBe(null)
      expect(extractLeadId('R-')).toBe(null)
      expect(extractLeadId('Y-')).toBe(null)
    })
  })

  describe('shouldHandleChat', () => {
    it('should handle A- (AI mode)', () => {
      expect(shouldHandleChat('A')).toBe(true)
    })

    it('should handle null (unmarked)', () => {
      expect(shouldHandleChat(null)).toBe(true)
    })

    it('should skip R- (human mode)', () => {
      expect(shouldHandleChat('R')).toBe(false)
    })

    it('should skip Y- (booked, awaiting handover)', () => {
      expect(shouldHandleChat('Y')).toBe(false)
    })
  })
})
