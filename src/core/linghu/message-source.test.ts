// message-source.test.ts — 感知源纯逻辑单测（无需真实微信库）
import { describe, it, expect } from 'vitest'
import { WeChatRawMessage, WeChatContact, WeChatMsgType } from '../rpa/wechat-db'
import {
  classifyMsgType,
  DbMessageSource,
  MessageDbReader,
  ActionableMessage,
  mapSidecarType,
  SidecarMessageSource,
  FetchLike,
  isNonActionableTalker
} from './message-source'
import { shouldHandleChat } from './remark'

// ── fake 数据访问层 ──

class FakeReader implements MessageDbReader {
  private batches: WeChatRawMessage[][]
  private contacts: Map<string, WeChatContact>

  constructor(batches: WeChatRawMessage[][], contacts: WeChatContact[] = []) {
    this.batches = batches
    this.contacts = new Map(contacts.map((c) => [c.wxid, c]))
  }

  async pollNewMessages(): Promise<WeChatRawMessage[]> {
    return this.batches.shift() ?? []
  }

  async getContact(wxid: string): Promise<WeChatContact | null> {
    return this.contacts.get(wxid) ?? null
  }
}

function msg(over: Partial<WeChatRawMessage>): WeChatRawMessage {
  return {
    msgSvrId: 'm1',
    talkerId: 'wxid_a',
    isSender: false,
    type: WeChatMsgType.TEXT,
    content: '你好',
    createTime: 1000,
    ...over
  }
}

describe('classifyMsgType', () => {
  it('maps known WeChat type codes', () => {
    expect(classifyMsgType(WeChatMsgType.TEXT)).toBe('text')
    expect(classifyMsgType(WeChatMsgType.VOICE)).toBe('voice')
    expect(classifyMsgType(WeChatMsgType.IMAGE)).toBe('image')
    expect(classifyMsgType(WeChatMsgType.APP)).toBe('link')
  })

  it('falls back to other for unknown / system types', () => {
    expect(classifyMsgType(WeChatMsgType.SYSTEM)).toBe('other')
    expect(classifyMsgType(WeChatMsgType.VIDEO)).toBe('other')
    expect(classifyMsgType(99999)).toBe('other')
  })
})

describe('DbMessageSource.pollNewMessages', () => {
  it('exposes db kind', () => {
    const src = new DbMessageSource(new FakeReader([]))
    expect(src.kind).toBe('db')
  })

  it('filters out messages sent by self (anti self-loop via IsSender)', async () => {
    const reader = new FakeReader([
      [
        msg({ msgSvrId: 'in', isSender: false, content: '对方消息' }),
        msg({ msgSvrId: 'out', isSender: true, content: '我发的' })
      ]
    ])
    const src = new DbMessageSource(reader)
    const got = await src.pollNewMessages()
    expect(got.map((m) => m.msgSvrId)).toEqual(['in'])
  })

  it('deduplicates by msgSvrId across polls (message-level cursor)', async () => {
    const dup = msg({ msgSvrId: 'same', content: '重复' })
    const reader = new FakeReader([[dup], [dup, msg({ msgSvrId: 'new', content: '新的' })]])
    const src = new DbMessageSource(reader)

    const first = await src.pollNewMessages()
    expect(first.map((m) => m.msgSvrId)).toEqual(['same'])

    // 第二批仍含 'same'（边界重叠）+ 'new'，应只产出 'new'
    const second = await src.pollNewMessages()
    expect(second.map((m) => m.msgSvrId)).toEqual(['new'])
  })

  it('classifies message kind and carries talkerId', async () => {
    const reader = new FakeReader([
      [
        msg({ msgSvrId: 't', type: WeChatMsgType.TEXT, talkerId: 'wxid_x' }),
        msg({ msgSvrId: 'v', type: WeChatMsgType.VOICE, talkerId: 'wxid_y' })
      ]
    ])
    const src = new DbMessageSource(reader)
    const got = await src.pollNewMessages()
    expect(got.find((m) => m.msgSvrId === 't')?.kind).toBe('text')
    expect(got.find((m) => m.msgSvrId === 't')?.talkerId).toBe('wxid_x')
    expect(got.find((m) => m.msgSvrId === 'v')?.kind).toBe('voice')
  })

  it('annotates remark prefix from contact (A-/R- gate input)', async () => {
    const reader = new FakeReader(
      [
        [
          msg({ msgSvrId: 'a', talkerId: 'wxid_ai' }),
          msg({ msgSvrId: 'r', talkerId: 'wxid_human' }),
          msg({ msgSvrId: 'n', talkerId: 'wxid_plain' })
        ]
      ],
      [
        { wxid: 'wxid_ai', nickName: '甲', remark: 'A-L001' },
        { wxid: 'wxid_human', nickName: '乙', remark: 'R-L002' },
        { wxid: 'wxid_plain', nickName: '丙', remark: '' }
      ]
    )
    const src = new DbMessageSource(reader)
    const got = await src.pollNewMessages()
    const byId = (id: string): ActionableMessage => got.find((m) => m.msgSvrId === id)!

    expect(byId('a').prefix).toBe('A')
    expect(byId('r').prefix).toBe('R')
    expect(byId('n').prefix).toBe(null)

    // 前缀闸门：R- 应跳过，A-/null 应处理
    expect(shouldHandleChat(byId('a').prefix)).toBe(true)
    expect(shouldHandleChat(byId('r').prefix)).toBe(false)
    expect(shouldHandleChat(byId('n').prefix)).toBe(true)
  })

  it('caches contact lookups (no remark for unknown talker)', async () => {
    const reader = new FakeReader([[msg({ msgSvrId: 'u', talkerId: 'wxid_unknown' })]])
    const src = new DbMessageSource(reader)
    const got = await src.pollNewMessages()
    expect(got[0].remark).toBe(null)
    expect(got[0].prefix).toBe(null)
  })

  it('filters out non-actionable talkers (official accounts / brand pseudo-sessions / group chats)', async () => {
    const reader = new FakeReader([
      [
        msg({ msgSvrId: 'gh', talkerId: 'gh_93119cc8064a', content: '公众号推送' }),
        msg({ msgSvrId: 'brand', talkerId: 'brandsessionholder', content: '品牌服务聚合' }),
        msg({ msgSvrId: 'fh', talkerId: 'filehelper', content: '文件传输助手' }),
        msg({ msgSvrId: 'group', talkerId: '20687351197@chatroom', content: '群聊消息' }),
        msg({ msgSvrId: 'real', talkerId: 'wxid_real_customer', content: '真实客户消息' })
      ]
    ])
    const src = new DbMessageSource(reader)
    const got = await src.pollNewMessages()
    expect(got.map((m) => m.msgSvrId)).toEqual(['real'])
  })
})

describe('isNonActionableTalker', () => {
  it('flags official accounts (gh_ prefix), brand pseudo-sessions, and filehelper', () => {
    expect(isNonActionableTalker('gh_93119cc8064a')).toBe(true)
    expect(isNonActionableTalker('brandsessionholder')).toBe(true)
    expect(isNonActionableTalker('brandservicesessionholder')).toBe(true)
    expect(isNonActionableTalker('filehelper')).toBe(true)
  })

  it('flags group chats and folded-group placeholder sessions', () => {
    expect(isNonActionableTalker('20687351197@chatroom')).toBe(true)
    expect(isNonActionableTalker('@placeholder_foldgroup')).toBe(true)
  })

  it('does not flag real contacts', () => {
    expect(isNonActionableTalker('wxid_real_customer')).toBe(false)
    expect(isNonActionableTalker('wxid_d13z7ar6h7r512')).toBe(false)
  })
})

// ── Sidecar 源 ──

/** fake fetch：probe(limit=1) 返回 []，poll(limit=500) 依次返回 batches。 */
function fakeFetch(batches: unknown[][], opts: { ok?: boolean; throws?: boolean } = {}): FetchLike {
  let i = 0
  return async (url: string) => {
    if (opts.throws) throw new Error('connrefused')
    if (url.includes('limit=1')) return { ok: opts.ok ?? true, json: async () => [] }
    const batch = batches[i++] ?? []
    return { ok: opts.ok ?? true, json: async () => batch }
  }
}

function sidecarMsg(over: Record<string, unknown>): Record<string, unknown> {
  return {
    timestamp: 1000,
    username: 'wxid_a',
    chat: '甲',
    sender: '甲',
    is_group: false,
    type: '文本',
    content: '你好',
    ...over
  }
}

describe('mapSidecarType', () => {
  it('maps Chinese type labels to kinds', () => {
    expect(mapSidecarType('文本')).toBe('text')
    expect(mapSidecarType('图片')).toBe('image')
    expect(mapSidecarType('语音')).toBe('voice')
    expect(mapSidecarType('链接/文件')).toBe('link')
    expect(mapSidecarType('小程序')).toBe('link')
    expect(mapSidecarType('系统')).toBe('other')
    expect(mapSidecarType(undefined)).toBe('other')
  })
})

describe('SidecarMessageSource', () => {
  it('create() returns instance when sidecar reachable, null otherwise', async () => {
    const ok = await SidecarMessageSource.create({ fetchImpl: fakeFetch([]) })
    expect(ok?.kind).toBe('db')

    const notOk = await SidecarMessageSource.create({ fetchImpl: fakeFetch([], { ok: false }) })
    expect(notOk).toBe(null)

    const threw = await SidecarMessageSource.create({ fetchImpl: fakeFetch([], { throws: true }) })
    expect(threw).toBe(null)
  })

  it('maps /api/history messages and derives prefix from chat (remark)', async () => {
    const fetchImpl = fakeFetch([
      [
        sidecarMsg({ username: 'wxid_ai', chat: 'A-L001', content: '在吗', type: '文本' }),
        sidecarMsg({ username: 'wxid_human', chat: 'R-L002', content: '好的', type: '文本' })
      ]
    ])
    const src = await SidecarMessageSource.create({ fetchImpl })
    const got = await src!.pollNewMessages()
    const ai = got.find((m) => m.talkerId === 'wxid_ai')!
    const human = got.find((m) => m.talkerId === 'wxid_human')!
    expect(ai.kind).toBe('text')
    expect(ai.text).toBe('在吗')
    expect(ai.prefix).toBe('A')
    expect(human.prefix).toBe('R')
    expect(shouldHandleChat(human.prefix)).toBe(false)
  })

  it('skips self-sent messages (sender=me)', async () => {
    const fetchImpl = fakeFetch([
      [
        sidecarMsg({ username: 'wxid_a', content: '对方', sender: '甲' }),
        sidecarMsg({ username: 'wxid_a', content: '我发的', sender: 'me' })
      ]
    ])
    const src = await SidecarMessageSource.create({ fetchImpl })
    const got = await src!.pollNewMessages()
    expect(got.map((m) => m.text)).toEqual(['对方'])
  })

  it('deduplicates the same message across polls', async () => {
    const dup = sidecarMsg({ timestamp: 2000, username: 'wxid_a', content: '重复' })
    const fresh = sidecarMsg({ timestamp: 2001, username: 'wxid_a', content: '新的' })
    const src = await SidecarMessageSource.create({ fetchImpl: fakeFetch([[dup], [dup, fresh]]) })
    const first = await src!.pollNewMessages()
    expect(first.map((m) => m.text)).toEqual(['重复'])
    const second = await src!.pollNewMessages()
    expect(second.map((m) => m.text)).toEqual(['新的'])
  })

  it('filters out official-account / brand pseudo-session duplicates (real-world bug: same push under gh_* and brandsessionholder)', async () => {
    const fetchImpl = fakeFetch([
      [
        sidecarMsg({ username: 'gh_93119cc8064a', chat: '界面新闻', content: '网易CC直播将停运' }),
        sidecarMsg({
          username: 'brandsessionholder',
          chat: 'brandsessionholder',
          content: '网易CC直播将停运'
        }),
        sidecarMsg({ username: 'filehelper', chat: '文件传输助手', content: '你好呀' }),
        sidecarMsg({ username: 'wxid_real', chat: 'A-L001', content: '真实客户咨询' })
      ]
    ])
    const src = await SidecarMessageSource.create({ fetchImpl })
    const got = await src!.pollNewMessages()
    expect(got.map((m) => m.talkerId)).toEqual(['wxid_real'])
  })

  it('filters out group chats and folded-group duplicates (real-world bug: 微信折叠群聊 fires twice for one event)', async () => {
    const fetchImpl = fakeFetch([
      [
        sidecarMsg({
          username: '20687351197@chatroom',
          chat: '某群',
          content: '群里的消息',
          is_group: true
        }),
        sidecarMsg({
          username: '@placeholder_foldgroup',
          chat: '@placeholder_foldgroup',
          content: '群里的消息',
          is_group: true
        }),
        sidecarMsg({ username: 'wxid_real', chat: 'A-L001', content: '真实客户咨询' })
      ]
    ])
    const src = await SidecarMessageSource.create({ fetchImpl })
    const got = await src!.pollNewMessages()
    expect(got.map((m) => m.talkerId)).toEqual(['wxid_real'])
  })
})
