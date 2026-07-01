// src/core/rpa/wechat-db.ts
// 微信本地消息库读取器 —— DB 为主感知源的数据访问层。
//
// 设计原则：
//   1. **只读，绝不写库** —— 仅 SELECT，任何"动作"（发消息/改备注）都走 RPA。
//   2. **可选能力，优雅降级** —— SQLite(SQLCipher) 原生模块、数据目录、解密密钥
//      任一不可用，`create()` 即返回 null，由上层降级到 VLM 视觉感知。
//   3. **schema/cipher 容错** —— 所有 DB 操作 try/catch；`create()` 内 probe 校验，
//      schema 不匹配或密钥错误时返回 null 而非抛出。
//
// 关联方案: docs/plan/voice-parse-vbcable-feasibility.md（密钥一次性提取、读库零封号风险）
// 关联计划: 微信消息数据库读取 — 感知层优化方案

import * as path from 'path'
import * as os from 'os'
import * as fs from 'fs'

// ── 消息类型码（MSG.Type 子集，够感知用即可） ──

export const WeChatMsgType = {
  TEXT: 1,
  IMAGE: 3,
  VOICE: 34,
  VIDEO: 43,
  STICKER: 47,
  LOCATION: 48,
  APP: 49, // 链接 / 文件 / 小程序等
  CARD: 42,
  SYSTEM: 10000
} as const

// ── 数据模型 ──

/** 从 MSG 表读出的一条原始消息（仅取感知需要的列）。 */
export interface WeChatRawMessage {
  msgSvrId: string // 消息全局唯一 ID —— 用作去重游标
  talkerId: string // 会话对端 wxid
  isSender: boolean // true = 自己发出（防自我循环用）
  type: number // MSG.Type
  content: string // StrContent（文本或 XML）
  createTime: number // 秒级时间戳
  voicePath?: string // Type=34 时的 silk 文件绝对路径（若可解析）
}

/** 联系人元数据（取备注用于 A-/R- 前缀闸门）。 */
export interface WeChatContact {
  wxid: string
  nickName: string
  remark: string
}

export interface WeChatDbReaderOptions {
  /** 微信数据目录（含 Msg/ 与 MicroMsg.db）。缺省自动探测。 */
  dataDir?: string
  /** SQLCipher 密钥（hex）。缺省尝试 extractDbKey()。 */
  key?: string
  /** 当前登录账号 wxid（用于在多账号目录中定位）。 */
  selfWxid?: string
}

// ── 可选原生模块加载 ──
//
// 名字以变量传入 require，避免打包器静态解析可选原生模块（可能未安装）。
// 与 util.ts getRobot() / input-simulator.ts 的运行时 require 模式一致。
function requireOptional(moduleName: string): any {
  try {
    return require(moduleName)
  } catch {
    return null
  }
}

// ── 密钥提取（一次性） ──

/**
 * 一次性提取微信 DB 的 SQLCipher 密钥。
 *
 * 密钥由设备 + 账号参数推导，登录后在内存中固定不变 —— 提取一次即可缓存复用。
 * 真正的内存提取需平台相关能力（native / 外部工具），此处做成可插拔三级：
 *   1. 环境变量 / 已缓存密钥（LINGHU_WECHAT_DB_KEY）
 *   2. 可选 native 提取器模块（构建包含时）
 *   3. 都没有 → 返回 null（上层降级 VLM）
 *
 * 仅用于本地只读解密，不修改任何微信数据。
 */
export async function extractDbKey(): Promise<string | null> {
  // 1. 环境变量 / 配置直供（开发期，或已缓存的密钥）
  const envKey = process.env.LINGHU_WECHAT_DB_KEY
  if (envKey && envKey.trim()) return envKey.trim()

  // 2. 可选 native 提取器（构建未包含则跳过）
  const extractor = requireOptional('../../resources/wechat-key-extractor')
  if (extractor?.extract) {
    try {
      const k = await extractor.extract()
      if (k) return String(k)
    } catch {
      /* 提取失败 → 降级 */
    }
  }

  // 3. 无可用密钥 → 触发 VLM 降级
  return null
}

// ── 数据目录探测 ──

/** 探测微信 Files 根目录（Windows: 文档\WeChat Files）。 */
export function findWeChatFilesRoot(): string | null {
  const candidates = [
    path.join(os.homedir(), 'Documents', 'WeChat Files'),
    path.join(os.homedir(), 'OneDrive', 'Documents', 'WeChat Files')
  ]
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c
    } catch {
      /* ignore */
    }
  }
  return null
}

/** 在 Files 根目录下定位单个账号数据目录（含 Msg/ 子目录）。 */
function autoLocateDataDir(selfWxid?: string): string | null {
  const root = findWeChatFilesRoot()
  if (!root) return null
  try {
    const entries = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== 'All Users' && e.name !== 'Applet')
      .map((e) => e.name)
    if (entries.length === 0) return null
    const chosen = (selfWxid && entries.find((n) => n === selfWxid)) || entries[0]
    return path.join(root, chosen)
  } catch {
    return null
  }
}

// ── 读取器 ──

export class WeChatDbReader {
  private readonly Database: any
  private readonly key: string
  private readonly dataDir: string
  /** 已处理过的 msgSvrId（运行期去重，配合 cursorTime 收敛查询范围）。 */
  private readonly seen = new Set<string>()
  /** 游标：只取 createTime >= cursorTime 的消息，逐步前移。 */
  private cursorTime = 0

  private constructor(Database: any, dataDir: string, key: string) {
    this.Database = Database
    this.dataDir = dataDir
    this.key = key
    // 启动游标设为"此刻"，只处理启动后的新消息，避免回放历史。
    this.cursorTime = Math.floor(Date.now() / 1000)
  }

  /**
   * 工厂：装配成功返回实例；任一前置条件缺失返回 null（上层降级 VLM）。
   * 前置：原生 SQLite 模块 + 数据目录 + 密钥 + schema/解密自检全部通过。
   */
  static async create(opts: WeChatDbReaderOptions = {}): Promise<WeChatDbReader | null> {
    const Database = requireOptional('better-sqlite3-multiple-ciphers')
    if (!Database) return null // 原生模块缺失 → 降级

    const dataDir = opts.dataDir ?? autoLocateDataDir(opts.selfWxid)
    if (!dataDir) return null // 找不到数据目录 → 降级

    const key = opts.key ?? (await extractDbKey())
    if (!key) return null // 无密钥 → 降级

    const reader = new WeChatDbReader(Database, dataDir, key)
    if (!reader.probe()) return null // schema/解密自检失败 → 降级
    return reader
  }

  /** 打开一个加密 DB（只读），套用 WeChat 的 SQLCipher 参数。 */
  private openEncrypted(filePath: string): any {
    const db = new this.Database(filePath, { readonly: true, fileMustExist: true })
    // WeChat 使用 SQLCipher，密钥为原始 hex；以下 cipher 参数需按实机微信版本校准。
    // 任一参数不符会导致后续查询抛错，被 probe()/查询的 try/catch 捕获 → 降级。
    db.pragma(`key="x'${this.key}'"`)
    db.pragma('cipher_page_size = 4096')
    db.pragma('kdf_iter = 64000')
    db.pragma('cipher_hmac_algorithm = HMAC_SHA1')
    db.pragma('cipher_kdf_algorithm = PBKDF2_HMAC_SHA1')
    return db
  }

  /** 找到 MicroMsg.db（联系人库）。 */
  private microMsgPath(): string {
    return path.join(this.dataDir, 'Msg', 'MicroMsg.db')
  }

  /** 找到所有分片消息库（MSG0.db..MSGn.db）。 */
  private messageDbPaths(): string[] {
    const dir = path.join(this.dataDir, 'Msg', 'Multi')
    try {
      return fs
        .readdirSync(dir)
        .filter((n) => /^MSG\d+\.db$/i.test(n))
        .map((n) => path.join(dir, n))
    } catch {
      return []
    }
  }

  /** 自检：能否用密钥打开并查询联系人库（验证密钥 + schema）。 */
  private probe(): boolean {
    try {
      const db = this.openEncrypted(this.microMsgPath())
      try {
        db.prepare('SELECT UserName FROM Contact LIMIT 1').get()
        return true
      } finally {
        db.close()
      }
    } catch {
      return false // 密钥错误 / schema 不符 / 文件缺失 → 降级
    }
  }

  /**
   * 拉取游标之后的新消息（跨所有分片库），按时间升序。
   * 失败返回空数组（上层据此降级或本轮空跑）。
   */
  async pollNewMessages(): Promise<WeChatRawMessage[]> {
    const out: WeChatRawMessage[] = []
    const since = this.cursorTime
    let maxTime = since
    for (const dbPath of this.messageDbPaths()) {
      let db: any = null
      try {
        db = this.openEncrypted(dbPath)
        const rows: any[] = db
          .prepare(
            `SELECT MsgSvrID, StrTalker, IsSender, Type, StrContent, CreateTime
             FROM MSG
             WHERE CreateTime >= ?
             ORDER BY CreateTime ASC`
          )
          .all(since)
        for (const r of rows) {
          const msgSvrId = String(r.MsgSvrID ?? '')
          if (!msgSvrId || this.seen.has(msgSvrId)) continue
          this.seen.add(msgSvrId)
          const createTime = Number(r.CreateTime ?? 0)
          if (createTime > maxTime) maxTime = createTime
          out.push({
            msgSvrId,
            talkerId: String(r.StrTalker ?? ''),
            isSender: Number(r.IsSender ?? 0) === 1,
            type: Number(r.Type ?? 0),
            content: String(r.StrContent ?? ''),
            createTime
          })
        }
      } catch {
        /* 单个分片读失败 → 跳过该片 */
      } finally {
        try {
          db?.close()
        } catch {
          /* ignore */
        }
      }
    }
    // 游标前移到本批最大时间（含，靠 seen 去重防重复取边界消息）。
    this.cursorTime = maxTime
    out.sort((a, b) => a.createTime - b.createTime)
    return out
  }

  /** 读联系人备注（前缀闸门用）。读失败返回 null。 */
  async getContact(wxid: string): Promise<WeChatContact | null> {
    let db: any = null
    try {
      db = this.openEncrypted(this.microMsgPath())
      const row: any = db
        .prepare('SELECT UserName, NickName, Remark FROM Contact WHERE UserName = ?')
        .get(wxid)
      if (!row) return null
      return {
        wxid: String(row.UserName ?? wxid),
        nickName: String(row.NickName ?? ''),
        remark: String(row.Remark ?? '')
      }
    } catch {
      return null
    } finally {
      try {
        db?.close()
      } catch {
        /* ignore */
      }
    }
  }

  close(): void {
    // 每次查询都是开/关短连接，无长连接需释放；保留接口对称。
    this.seen.clear()
  }
}
