// src/core/rpa/voice-utils.ts
// 语音消息处理 —— silk 解码 + ASR 转写。
//
// 配合 DB 感知源：MSG.Type=34 的语音消息有 .silk 文件落盘，
//   silk → WAV(pilk) → ASR → 文本，之后与文本消息同等处理。
// 任一环节不可用（pilk 未装 / ASR 未配 / 文件缺失）→ 返回 null，
//   上层据此降级为 voice_process 转人工兜底。
//
// 关联方案: docs/plan/voice-parse-vbcable-feasibility.md（Silk 文件解析）
// 关联计划: 微信消息数据库读取 — 感知层优化方案

import * as fs from 'fs'

// 运行时 require，避免打包器静态解析可选原生/外部模块（可能未安装）。
function requireOptional(moduleName: string): any {
  try {
    return require(moduleName)
  } catch {
    return null
  }
}

/**
 * silk → WAV。成功返回 wav 路径，失败返回 null（pilk 缺失 / 文件无效）。
 * pilk 为可选依赖；缺失即降级。
 */
export async function decodeSilkToWav(silkPath: string): Promise<string | null> {
  if (!silkPath || !fileExists(silkPath)) return null
  const pilk = requireOptional('pilk')
  if (!pilk?.decode) return null

  const wavPath = silkPath.replace(/\.silk$/i, '') + '.wav'
  try {
    // pilk.decode(input, output) — 微信 silk(v3) → wav，采样率默认 24000。
    await pilk.decode(silkPath, wavPath)
    return fileExists(wavPath) ? wavPath : null
  } catch {
    return null
  }
}

/** ASR 转写器：注入式，便于不同后端（火山 / Whisper / 百度）与单测。 */
export interface VoiceTranscriber {
  /** wav 文件 → 文本；不可用或失败返回 null。 */
  transcribe(wavPath: string): Promise<string | null>
}

/**
 * 端到端：silk 文件 → 文本。
 * 任一步骤失败返回 null（上层转人工兜底）。
 */
export async function transcribeVoice(
  silkPath: string,
  transcriber: VoiceTranscriber | null | undefined
): Promise<string | null> {
  if (!transcriber) return null
  const wavPath = await decodeSilkToWav(silkPath)
  if (!wavPath) return null
  try {
    const text = await transcriber.transcribe(wavPath)
    return text && text.trim() ? text.trim() : null
  } catch {
    return null
  }
}

function fileExists(p: string): boolean {
  try {
    return fs.existsSync(p)
  } catch {
    return false
  }
}
