// ai-client.test.ts — 微信界面状态子问题：解析/剥离 + 边沿触发判定纯函数单测
import { describe, it, expect } from 'vitest'
import { extractAndStripWechatStatus, shouldReportWechatStatusChange } from './ai-client'

describe('extractAndStripWechatStatus', () => {
  it('parses a normal tag and strips it from the text', () => {
    const { cleanText, status } = extractAndStripWechatStatus(
      '找到目标\n<wechat_status>normal</wechat_status>'
    )
    expect(status).toEqual({ isNormal: true })
    expect(cleanText).toBe('找到目标')
  })

  it('parses an abnormal tag with a reason and strips it', () => {
    const { cleanText, status } = extractAndStripWechatStatus(
      '{"username":"A-张三","coords":"1,2"}\n<wechat_status>abnormal:弹出风控提示框</wechat_status>'
    )
    expect(status).toEqual({ isNormal: false, reason: '弹出风控提示框' })
    expect(cleanText).toBe('{"username":"A-张三","coords":"1,2"}')
  })

  it('returns status: null and the text unchanged when the tag is missing', () => {
    const { cleanText, status } = extractAndStripWechatStatus('none')
    expect(status).toBeNull()
    expect(cleanText).toBe('none')
  })

  it('tolerates the tag appearing mid-response, not just at the end', () => {
    const { cleanText, status } = extractAndStripWechatStatus(
      '<wechat_status>normal</wechat_status>\n之后还有一些多余文字'
    )
    expect(status).toEqual({ isNormal: true })
    expect(cleanText).toBe('之后还有一些多余文字')
  })

  it('regression: stripping a status tag off a bare "none" response yields exactly "none"', () => {
    // detectHandleableUnreadContact 用 vlmResult.trim().toLowerCase() === 'none' 做精确匹配，
    // 这条用例直接编码"剥离后必须和未加子问题时逐字节一致"这条安全性质。
    const { cleanText, status } = extractAndStripWechatStatus(
      'none\n<wechat_status>normal</wechat_status>'
    )
    expect(cleanText.trim().toLowerCase()).toBe('none')
    expect(status).toEqual({ isNormal: true })
  })

  it('regression: exact-match enum responses (e.g. detectRemarkPrefix) survive stripping', () => {
    const { cleanText } = extractAndStripWechatStatus('A\n<wechat_status>abnormal:掉线提示</wechat_status>')
    expect(cleanText.trim().toUpperCase()).toBe('A')
  })
})

describe('shouldReportWechatStatusChange', () => {
  it('reports on the very first abnormal determination (previous unknown)', () => {
    expect(shouldReportWechatStatusChange(null, { isNormal: false })).toBe(true)
  })

  it('reports when transitioning from normal to abnormal', () => {
    expect(shouldReportWechatStatusChange({ isNormal: true }, { isNormal: false })).toBe(true)
  })

  it('does not report again while staying abnormal', () => {
    expect(shouldReportWechatStatusChange({ isNormal: false }, { isNormal: false })).toBe(false)
  })

  it('does not report on a normal determination', () => {
    expect(shouldReportWechatStatusChange(null, { isNormal: true })).toBe(false)
    expect(shouldReportWechatStatusChange({ isNormal: false }, { isNormal: true })).toBe(false)
  })

  it('reports again after recovering and then going abnormal a second time', () => {
    expect(shouldReportWechatStatusChange({ isNormal: false }, { isNormal: true })).toBe(false)
    expect(shouldReportWechatStatusChange({ isNormal: true }, { isNormal: false })).toBe(true)
  })
})
