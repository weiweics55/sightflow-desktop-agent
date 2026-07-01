# 微信语音内容解析方案 — 完整可行性分析

> 文档版本：v2.0  
> 日期：2026-06-29  
> 关联：CR-01 语音采集、`src/core/crm/crm-client.ts uploadVoice?`、`task-types.ts voice_process`

---

## 背景

项目当前 `voice_process` 任务类型和 `uploadVoice?` 均为占位实现（`reportEvent('VOICE_ESCALATE_TO_HUMAN')` 兜底）。本文分析将语音消息内容转为文字、供 AI 决策的完整技术路径，覆盖 VB-CABLE、Silk 文件、WeChat DB 三条路径的可行性与极端场景。

---

## 方案 A — VB-CABLE 音频路由录制

### 工作原理

将微信音频路由至 VB-CABLE 虚拟设备，由录音进程捕获后送 ASR：

```
微信语音播放 → Windows 音频引擎 → CABLE Input（虚拟输出）
                                          ↓
                              CABLE Output（虚拟输入）
                                          ↓
                         录音进程（ffmpeg WASAPI）
                                          ↓
                              ASR 服务 → 文字结果
```

### 技术实现

```bash
# WASAPI 方式（推荐，延迟低）
ffmpeg -f wasapi -i "CABLE Output" -ar 16000 -ac 1 output.wav
```

```typescript
function startRecording(outputPath: string): ChildProcess {
  return spawn('ffmpeg', [
    '-f', 'wasapi', '-i', 'CABLE Output',
    '-ar', '16000', '-ac', '1', '-t', '60',
    outputPath
  ])
}
```

### 关键问题

**1. 音频路由冲突**  
设为全局默认输出后所有应用音频均被截断。单应用路由（Win10+）无官方公开 API，需通过 `IAudioSessionManager2` COM 接口或第三方工具 `SoundVolumeView.exe` 实现，维护成本高。

**2. 触发时机控制复杂**  
需在 RPA 点击播放前后精确控制录音开关，语音长度 2~60 秒不等，需 RMS 静音检测判断结束。

**3. 依赖用户预安装**  
VB-CABLE 是内核级驱动，需管理员权限，无法静默部署。

**4. 仅捕获已触发播放的语音**  
RPA 必须先用 VLM 识别语音气泡并点击播放，历史消息无法批量处理。

### 评估

| 维度 | 评分 | 说明 |
|------|------|------|
| 实现难度 | ★★★☆☆ | 单应用路由需 COM/native addon |
| 可靠性 | ★★★☆☆ | 全局路由干扰，触发时机有误差 |
| 用户环境依赖 | ★★☆☆☆ | 需安装驱动 + 系统配置 |
| 综合推荐 | ★★☆☆☆ | 仅在必须实时录制通话时考虑 |

---

## 方案 B — WeChat Silk 文件解析

### 工作原理

微信语音消息落盘为 `.silk` 文件，解码后送 ASR：

```
文件路径：C:\Users\{用户}\Documents\WeChat Files\{wxid}\FileStorage\Voice\{日期}\{hash}.silk
```

### 致命缺陷：无法可靠关联发送者

Silk 文件名是哈希值，目录结构里没有发送者信息。以下极端场景会导致关联完全失效：

| 场景 | 问题 |
|------|------|
| **懒下载** | 部分微信版本语音文件需点击播放才落盘，文件监听拿不到 |
| **同一联系人多条未读语音** | 目录里有多个 silk 文件，无法判断顺序和对应关系 |
| **多联系人并发来消息** | RPA 处理 A 的聊天时，B 也收到了语音，silk 文件时间戳交叉，关联错乱 |
| **历史未读语音** | 联系人几小时前发的语音，silk 文件早已落盘，时间戳与"当前打开聊天"完全不匹配 |

**结论：** 单独使用 Silk 文件方案不可靠，必须配合能提供发送者信息的数据源。

---

## 方案 C — WeChat 本地数据库（推荐作为元数据来源）

### 数据库结构

微信本地 SQLite 消息数据库包含完整元数据：

```
C:\Users\{用户}\Documents\WeChat Files\{wxid}\Msg\Multi\MSG{n}.db
```

消息表关键字段：
```sql
SELECT MsgSvrID, TalkerId, CreateTime, Type, Content, BytesExtra
FROM MSG
WHERE Type = 34  -- 34 = 语音消息
ORDER BY CreateTime DESC
```

- `TalkerId`：发送者 wxid（**发送者身份来源**）
- `BytesExtra`：包含语音文件的相对路径（**直接指向对应 silk 文件**）
- `CreateTime`：消息时间戳

### 安全性评估

**封号风险：读数据库本身为零风险。**

| 操作 | 风险 | 原因 |
|------|------|------|
| 读加密 DB 文件（密文） | 无 | 纯本地 I/O，Tencent 服务器不可见 |
| 用密钥解密后读内容 | 无 | 仍是本地操作，无网络请求 |
| 从进程内存提取密钥 | 低 | 一次性操作，之后不再接触进程 |
| 修改 DB 内容 | 高 | 可能触发完整性校验，**坚决不做** |

封号逻辑在**服务端行为检测**（消息发送频率、加好友模式等），与读本地文件无关。当前项目 RPA 的截图/点击操作比读本地文件更容易被行为检测到。

### 密钥提取：一次性操作

WeChat DB 使用 SQLCipher 加密，密钥由固定参数（设备 ID + 账号信息）推导，**不随每次启动变化**。

```
首次初始化（仅一次）
  → attach WeChat 进程内存，提取密钥
  → 加密存入 electron-store（系统密钥链保护）
  → detach，之后永不再接触进程内存

后续每次读 DB
  → 从 electron-store 取出密钥
  → 直接用 better-sqlite3 + SQLCipher 打开 DB
  → 全程不接触 WeChat 进程，等同于普通文件 I/O
```

密钥在以下情况才需重新提取：微信重装、账号切换、微信大版本升级改变密钥推导算法。

### 技术实现

```typescript
// src/core/rpa/wechat-db.ts

import Database from 'better-sqlite3'

export interface VoiceMessage {
  msgSvrId: string
  talkerId: string      // 发送者 wxid
  createTime: number    // Unix 时间戳
  silkPath: string      // 对应 silk 文件绝对路径
}

export function queryUnreadVoiceMessages(dbPath: string, key: string): VoiceMessage[] {
  const db = new Database(dbPath)
  db.pragma(`key="${key}"`)   // SQLCipher 解密

  const rows = db.prepare(`
    SELECT MsgSvrID, TalkerId, CreateTime, BytesExtra
    FROM MSG
    WHERE Type = 34 AND Status = 0   -- 34=语音, 0=未读
    ORDER BY CreateTime ASC
  `).all()

  db.close()
  return rows.map(parseSilkPath)
}
```

### 完整流程

```
WeChat DB（Type=34，未读）
  → 查到 { talkerId, silkPath, createTime }
  → 发送者确定（talkerId）
  → 按路径直接读 silk 文件（无需时间戳猜测）
  → pilk 解码 silk → WAV
  → ASR 服务 → 文字
  → voice_process 任务携带 { sender: talkerId, text }
  → analyzeMessage → reply_message 任务
```

---

## 方案 D — RPA 上下文 + WASAPI（无 DB，备选）

如果不做 DB 方案，可利用 RPA 已有的上下文：

- RPA 打开某联系人聊天窗口时，**发送者已从 chat header 拿到**（`detectRemarkPrefix` 已实现）
- VLM 检测到语音气泡后，RPA 点击播放
- 同一时刻启动 WASAPI Loopback 录制
- 静音检测结束后停止录音

**缺点：**
- 需要用户实际播放才能录制（历史语音需逐条点击）
- 静音检测有误判风险
- 多条语音需串行处理，效率低

---

## 方案对比总结

| 方案 | 发送者识别 | 实现难度 | 可靠性 | 用户依赖 | 推荐度 |
|------|-----------|---------|--------|---------|--------|
| VB-CABLE 全局路由 | RPA context | 复杂 | 中 | 需安装驱动 | ★★☆☆☆ |
| Silk 文件（单独） | **无法可靠识别** | 低 | 低 | 无 | ★☆☆☆☆ |
| **WeChat DB + Silk** | **DB 直接提供** | 中 | **最高** | 无额外安装 | **★★★★★** |
| RPA context + WASAPI | RPA header | 中 | 中 | 无额外安装 | ★★★☆☆ |

---

## 推荐实施路径

### 阶段一：WeChat DB + Silk 文件（CR-01 正式实现）

**改动文件：**

| 文件 | 改动 |
|------|------|
| `src/core/rpa/wechat-db.ts`（新增） | `queryUnreadVoiceMessages()` + `extractDbKey()` |
| `src/core/rpa/voice-utils.ts`（新增） | `decodeSilkToWav()` |
| `src/core/orchestrator.ts` | 启动时提取/加载 DB 密钥 |
| `src/core/tasks/task-executor.ts` | `voice_process` 分支：DB查询 → silk解码 → ASR → analyzeMessage → reply_message |
| `src/core/crm/mock-crm-client.ts` | 实现 `uploadVoice?` |
| `package.json` | 新增 `better-sqlite3`、`pilk` |

**预计工作量：** 约 2~3 天，300~400 行代码（密钥提取逻辑是难点）。

### 阶段二（可选）：WASAPI 实时通话录制

仅在业务明确需要捕获**语音通话**内容时评估，属于不同需求场景。

---

## 结论

> **推荐方案 C（WeChat DB + Silk 文件）**。
>
> - Silk 文件单独使用因无法可靠识别发送者而不可靠
> - VB-CABLE 用户侧配置负担重
> - WeChat DB 读取对 Tencent 服务器不可见，密钥一次性提取后完全是普通文件 I/O，风险极低
> - DB 直接提供发送者 wxid 和 silk 文件路径，彻底消除时间戳猜测的歧义
