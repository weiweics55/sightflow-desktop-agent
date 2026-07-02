// src/core/rpa/vision-utils.ts
// VLM 视觉检测工具
//
// 用 AIClient.detectVision() 调豆包 VLM，解析返回的 bbox/point 坐标
// 检测微信/企微布局（聊天入口、联系人列表、输入框等）

import { app } from 'electron'
import { mkdir, writeFile, readdir, unlink } from 'fs/promises'
import { join } from 'path'
import { AIClient } from '../ai-client'
import { AppType, ScreenRect } from './types'
import { RemarkPrefix, parsePrefix } from '../linghu/remark'
import { captureWechatWindow, captureWindowByTitle, captureActiveWindow } from './screenshot-utils'
import {
  getWindowInfo,
  getWindowInfoSync,
  getWindowInfoByTitle,
  getActiveWindowInfo
} from './window-utils'

// 保留最近 N 张调试截图，超出后清理最旧的，避免长时间运行无限堆积磁盘。
const DEBUG_UNREAD_MAX_FILES = 200
const DEBUG_UNREAD_PREFIX = 'unread_detect_'
let debugUnreadDirEnsured = false

async function pruneDebugUnreadDir(dir: string): Promise<void> {
  const files = (await readdir(dir)).filter((f) => f.startsWith(DEBUG_UNREAD_PREFIX)).sort()
  const excess = files.length - DEBUG_UNREAD_MAX_FILES
  if (excess <= 0) return
  await Promise.all(
    files.slice(0, excess).map((f) => unlink(join(dir, f)).catch(() => undefined))
  )
}

/**
 * 调试用：把未读检测截图异步落盘（不阻塞检测流程），便于复盘 VLM 判断是否真的有
 * 未读标志。目录只在进程内首次调用时确保存在一次；超过 `DEBUG_UNREAD_MAX_FILES`
 * 张后清理最旧的文件。调用方不 await——这是旁路调试写入，不应拖慢感知主路径。
 */
async function saveDebugUnreadScreenshot(base64: string): Promise<void> {
  try {
    const dir = join(app.getPath('userData'), 'debug-unread')
    if (!debugUnreadDirEnsured) {
      await mkdir(dir, { recursive: true })
      debugUnreadDirEnsured = true
    }
    const data = base64.replace(/^data:image\/\w+;base64,/, '')
    const file = join(dir, `${DEBUG_UNREAD_PREFIX}${Date.now()}.jpg`)
    await writeFile(file, Buffer.from(data, 'base64'))
    await pruneDebugUnreadDir(dir)
  } catch (err) {
    console.warn('[VisionUtils] 未读检测截图落盘失败:', err)
  }
}

const IS_WINDOWS = process.platform === 'win32'

// ── 类型定义 ──

export type BBox = [number, number, number, number] // [x1, y1, x2, y2] 归一化 0-1000

export interface LayoutAreaItem {
  bbox?: BBox
  rect?: ScreenRect
  coordinates: [number, number] // 屏幕绝对坐标
  source?: 'vlm' | 'box-select' | 'derived'
}

export interface LayoutCache {
  // ── 未读检测区域（detectUnreadArea） ──
  chatEntranceArea: LayoutAreaItem | null // 聊天入口按钮（粗检测红点）
  firstContact: LayoutAreaItem | null // 联系人列表第一行（细检测红点）

  // ── 主布局区域（detectWechatLayout） ──
  searchInputBox: LayoutAreaItem | null // 搜索输入框
  headerArea: LayoutAreaItem | null // 对话窗口 header
  chatMainArea: LayoutAreaItem | null // 聊天记录区（diff 检测用）

  // ── 输入框区域（从 chatMainArea 反推） ──
  messageInputArea: LayoutAreaItem | null // 文字输入框（chatMainArea 底边 → 窗口底边）

  // ── 添加好友 UI 元素（detectAddFriend*） ──
  addFriendPlusBtn: LayoutAreaItem | null // + 按钮
  addFriendMenuItem: LayoutAreaItem | null // "添加朋友"菜单项
  addFriendSearchBox: LayoutAreaItem | null // 搜索输入框（添加朋友界面）
  addFriendSearchBtn: LayoutAreaItem | null // 搜索按钮（添加朋友界面）
  addToContactsBtn: LayoutAreaItem | null // "添加到通讯录"按钮
  addFriendDialogCache: FriendRequestDialogElements | null // 申请添加朋友对话框元素

  // ── 窗口关闭按钮（每次 VLM 检测都会附带返回） ──
  windowCloseBtn: LayoutAreaItem | null // 窗口右上角 X 关闭按钮

  timestamp: number
  appType: AppType
}

// ── 布局缓存（内存） ──

const layoutCacheMemory = new Map<AppType, LayoutCache>()

export function getLayoutCache(appType: AppType): LayoutCache | null {
  return layoutCacheMemory.get(appType) || null
}

export function setLayoutCache(appType: AppType, cache: LayoutCache): void {
  layoutCacheMemory.set(appType, cache)
}

export function clearLayoutCache(appType: AppType): void {
  layoutCacheMemory.delete(appType)
}

/** 获取缓存的窗口关闭按钮屏幕坐标 */
export function getCloseButtonCoords(appType: AppType): [number, number] | null {
  const cache = getLayoutCache(appType)
  return cache?.windowCloseBtn?.coordinates || null
}

// ── 关闭按钮检测辅助 ──

/** 附加到每个 VLM prompt 末尾的关闭按钮检测指令 */
const CLOSE_BTN_PROMPT_SUFFIX = [
  '',
  '另外，用 <point>x,y</point> 返回窗口关闭按钮（右上角 X）的中心坐标（0-1000 归一化）。',
  '如果找不到关闭按钮，返回 <point>0,0</point>。'
].join('\\n')

/**
 * 向 VLM prompt 追加关闭按钮检测指令
 */
function appendCloseBtnPrompt(prompt: string): string {
  return prompt + CLOSE_BTN_PROMPT_SUFFIX
}

/**
 * 从 VLM 返回文本中提取最后一个 <point> 作为关闭按钮坐标，
 * 自动更新 LayoutCache。返回屏幕绝对坐标或 null。
 */
function extractCloseBtnFromVlm(
  vlmText: string,
  bounds: { x: number; y: number; width: number; height: number },
  scaleFactor: number,
  appType: AppType
): [number, number] | null {
  const points = parsePoints(vlmText)
  if (points.length === 0) return null
  const lastPoint = points[points.length - 1]
  if (!lastPoint || (lastPoint[0] === 0 && lastPoint[1] === 0)) return null
  const coords = pointToScreenCoords(lastPoint, bounds, scaleFactor)
  const cache = getLayoutCache(appType) || ({} as LayoutCache)
  cache.windowCloseBtn = {
    bbox: [lastPoint[0], lastPoint[1], lastPoint[0], lastPoint[1]],
    coordinates: coords,
    source: 'vlm'
  }
  cache.timestamp = Date.now()
  cache.appType = appType
  setLayoutCache(appType, cache as LayoutCache)
  console.log('[VisionUtils] 关闭按钮坐标:', coords)
  return coords
}

// ── BBox / Point 解析 ──

/**
 * 从 VLM 返回文本中解析所有 <bbox> 标签
 * 支持格式:
 *   - <bbox>x1,y1,x2,y2</bbox>  (逗号分隔)
 *   - <bbox>x1 y1 x2 y2</bbox>  (空格分隔)
 * 坐标为归一化 0-1000
 */
export function parseBBoxes(text: string): BBox[] {
  if (!text) return []
  const bboxes: BBox[] = []

  // 1. 先尝试逗号分隔格式（标准格式）
  let regex = /<bbox>\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*<\/bbox>/gi
  let match: RegExpExecArray | null

  while ((match = regex.exec(text)) !== null) {
    const x1 = Number(match[1])
    const y1 = Number(match[2])
    const x2 = Number(match[3])
    const y2 = Number(match[4])
    if ([x1, y1, x2, y2].every((v) => Number.isFinite(v))) {
      bboxes.push([Math.round(x1), Math.round(y1), Math.round(x2), Math.round(y2)])
    }
  }

  // 2. 如果没有找到逗号分隔的格式，尝试空格分隔
  if (bboxes.length === 0) {
    regex = /<bbox>\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*<\/bbox>/gi

    while ((match = regex.exec(text)) !== null) {
      const x1 = Number(match[1])
      const y1 = Number(match[2])
      const x2 = Number(match[3])
      const y2 = Number(match[4])
      if ([x1, y1, x2, y2].every((v) => Number.isFinite(v))) {
        bboxes.push([Math.round(x1), Math.round(y1), Math.round(x2), Math.round(y2)])
      }
    }
  }

  return bboxes
}

/**
 * 从 VLM 返回文本中解析 <point> 标签
 * 格式: <point>x y</point> 或 <point>x,y</point>  (归一化 0-1000)
 */
export function parsePoint(text: string): [number, number] | null {
  const regex = /<point>\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*<\/point>/i
  const match = regex.exec(text)
  if (!match) return null

  return [Math.round(parseFloat(match[1])), Math.round(parseFloat(match[2]))]
}

/**
 * 从 VLM 返回文本中解析所有 <point> 标签
 * 用于对话框检测中同时获取「取消」和「确定」两个按钮
 */
export function parsePoints(text: string): Array<[number, number]> {
  const points: Array<[number, number]> = []
  const regex = /<point>\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*<\/point>/gi
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    const x = Number(match[1])
    const y = Number(match[2])
    if (Number.isFinite(x) && Number.isFinite(y)) {
      points.push([Math.round(x), Math.round(y)])
    }
  }
  return points
}

// ── 坐标转换 ──

/**
 * 归一化 bbox (0-1000) → 屏幕绝对坐标（中心点）
 *
 * 关键平台差异：
 * - macOS: robotjs 用逻辑像素坐标
 * - Windows: robotjs 用物理像素坐标
 */
export function bboxToScreenCoords(
  bbox: BBox,
  bounds: { x: number; y: number; width: number; height: number },
  scaleFactor: number
): [number, number] {
  const [x1, y1, x2, y2] = bbox

  // 归一化 → 相对于窗口的逻辑像素
  const logicalX = ((x1 + x2) / 2 / 1000) * bounds.width
  const logicalY = ((y1 + y2) / 2 / 1000) * bounds.height

  if (IS_WINDOWS) {
    // Windows: robotjs 用物理像素
    const screenX = Math.round((bounds.x + logicalX) * scaleFactor)
    const screenY = Math.round((bounds.y + logicalY) * scaleFactor)
    return [screenX, screenY]
  } else {
    // macOS: robotjs 用逻辑像素
    const screenX = Math.round(bounds.x + logicalX)
    const screenY = Math.round(bounds.y + logicalY)
    return [screenX, screenY]
  }
}

/**
 * 归一化 point (0-1000) → 屏幕绝对坐标
 */
export function pointToScreenCoords(
  point: [number, number],
  bounds: { x: number; y: number; width: number; height: number },
  scaleFactor: number
): [number, number] {
  const [px, py] = point

  const logicalX = (px / 1000) * bounds.width
  const logicalY = (py / 1000) * bounds.height

  if (IS_WINDOWS) {
    return [
      Math.round((bounds.x + logicalX) * scaleFactor),
      Math.round((bounds.y + logicalY) * scaleFactor)
    ]
  } else {
    return [Math.round(bounds.x + logicalX), Math.round(bounds.y + logicalY)]
  }
}

/**
 * 归一化 bbox (0-1000) → 相对于窗口的逻辑像素 crop 区域
 * （用于 captureWechatWindow 的 crop 参数）
 */
export function bboxToCropBounds(
  bbox: BBox,
  windowBounds: { width: number; height: number }
): { x: number; y: number; width: number; height: number } {
  const [bx1, by1, bx2, by2] = bbox

  const x1 = (bx1 / 1000) * windowBounds.width
  const y1 = (by1 / 1000) * windowBounds.height
  const x2 = (bx2 / 1000) * windowBounds.width
  const y2 = (by2 / 1000) * windowBounds.height

  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1)
  }
}

// ── VLM 布局检测 Prompt ──

const UNREAD_AREA_PROMPTS: Record<'wechat' | 'wework', { prompt: string; targets: string[] }> = {
  wechat: {
    prompt: `你是一个微信布局解析专家。

## 微信桌面端布局
- 最左侧一列是导航栏，从上到下前三个按钮：头像、聊天入口💬、联系人
- 聊天入口按钮区域：包含💬图标和可能的红色圆形数字角标
- 左侧第二列是聊天联系人列表，第一行是最新消息的联系人，头像右上角可能有红色未读气泡

## 你的职责
帮我框选以下两个区域，每个区域用 <bbox>x1,y1,x2,y2</bbox> 格式，坐标范围 0-1000：
1. 【聊天入口按钮区域】— 导航栏中的聊天按钮，包含图标和红色角标
2. 【聊天联系人列表第一行】— 第一个联系人的头像区域，包含头像和红色未读气泡`,
    targets: ['【聊天入口按钮区域】', '【聊天联系人列表第一行】']
  },
  wework: {
    prompt: `你是一个企业微信布局解析专家。

## 企业微信桌面端布局（三栏式）
- 左侧导航栏：顶部用户头像、功能菜单（消息/通讯录/邮件/日程/工作台），系统分组
- 中间消息列表：顶部搜索框，下方是联系人消息列表，有未读红点
- 右侧聊天区

## 你的职责
帮我框选以下两个区域，每个区域用 <bbox>x1,y1,x2,y2</bbox> 格式，坐标范围 0-1000：
1. 【消息按钮区域】— 左侧导航栏中的消息按钮区域，包含按钮和红色角标
2. 【消息列表第一行】— 中间消息列表第一条消息项的头像区域`,
    targets: ['【消息按钮区域】', '【消息列表第一行】']
  }
}

// ── 核心检测函数 ──

/**
 * 检测聊天入口区域和第一个联系人（用于红点检测的"两步走"）
 *
 * 返回: chatEntranceArea (Step 1 粗检测区域) + firstContact (Step 2 细检测区域)
 * 结果写入 LayoutCache
 */
export async function detectUnreadArea(
  aiClient: AIClient,
  appType: AppType
): Promise<{
  success: boolean
  chatEntranceArea?: { bbox: BBox; coordinates: [number, number] }
  firstContact?: { bbox: BBox; coordinates: [number, number] }
  error?: string
}> {
  try {
    // 1. 截图
    const screenshotResult = await captureWechatWindow(appType)
    if (!screenshotResult.success || !screenshotResult.screenshotBase64) {
      return { success: false, error: screenshotResult.error || '截图失败' }
    }

    // 2. 获取窗口信息（用于坐标转换）
    const windowInfo = await getWindowInfo(appType, false)
    if (!windowInfo?.bounds || !windowInfo?.scaleFactor) {
      return { success: false, error: '获取窗口信息失败' }
    }

    // 3. 选择 prompt
    const promptKey = appType === 'wework' ? 'wework' : 'wechat'
    const config = UNREAD_AREA_PROMPTS[promptKey]

    // 4. 调 VLM
    console.log('[VisionUtils] 调用 VLM 检测未读区域...')
    const fullPrompt = appendCloseBtnPrompt(config.prompt)
    const vlmResult = await aiClient.detectVision(fullPrompt, screenshotResult.screenshotBase64)
    console.log('[VisionUtils] VLM 返回:', vlmResult.slice(0, 300))

    // 5. 解析 bbox
    const bboxes = parseBBoxes(vlmResult)
    const { bounds, scaleFactor } = windowInfo
    extractCloseBtnFromVlm(vlmResult, bounds, scaleFactor, appType)
    if (bboxes.length === 0) {
      return { success: false, error: '未检测到任何区域' }
    }

    // 6. chatEntranceArea — 第一个 bbox
    const chatEntranceCoords = bboxToScreenCoords(bboxes[0], bounds, scaleFactor)
    const chatEntranceArea = { bbox: bboxes[0], coordinates: chatEntranceCoords }

    // 7. firstContact — 第二个 bbox（如果有）
    let firstContact: { bbox: BBox; coordinates: [number, number] } | null = null
    if (bboxes[1]) {
      const firstContactCoords = bboxToScreenCoords(bboxes[1], bounds, scaleFactor)
      firstContact = { bbox: bboxes[1], coordinates: firstContactCoords }
    }

    // 8. 更新缓存
    const existingCache = getLayoutCache(appType)
    setLayoutCache(appType, {
      ...(existingCache || {
        searchInputBox: null,
        headerArea: null,
        chatMainArea: null,
        messageInputArea: null
      }),
      chatEntranceArea,
      firstContact,
      timestamp: Date.now(),
      appType
    } as LayoutCache)

    console.log('[VisionUtils] 未读区域检测完成', {
      chatEntranceArea: chatEntranceArea.coordinates,
      firstContact: firstContact?.coordinates
    })

    return { success: true, chatEntranceArea, firstContact: firstContact || undefined }
  } catch (error: any) {
    console.error('[VisionUtils] 检测失败:', error)
    return { success: false, error: error?.message || String(error) }
  }
}

/**
 * 获取未读区域（优先用缓存，没有则调 VLM 检测）
 */
export async function getUnreadArea(
  aiClient: AIClient,
  appType: AppType
): Promise<{
  chatEntranceArea: { bbox: BBox; coordinates: [number, number] } | null
  firstContact: { bbox: BBox; coordinates: [number, number] } | null
}> {
  const cache = getLayoutCache(appType)

  // 有完整 VLM bbox 缓存直接返回。box-select 写入的 rect-only 区域不能用于红点 bbox 检测。
  if (cache?.chatEntranceArea?.bbox && cache?.firstContact?.bbox) {
    return {
      chatEntranceArea: {
        bbox: cache.chatEntranceArea.bbox,
        coordinates: cache.chatEntranceArea.coordinates
      },
      firstContact: { bbox: cache.firstContact.bbox, coordinates: cache.firstContact.coordinates }
    }
  }

  // 没有缓存，调 VLM 检测
  console.log('[VisionUtils] 缓存不存在，开始 VLM 检测')
  const result = await detectUnreadArea(aiClient, appType)

  if (!result.success) {
    console.error('[VisionUtils] 检测失败:', result.error)
    return {
      chatEntranceArea: cache?.chatEntranceArea?.bbox
        ? { bbox: cache.chatEntranceArea.bbox, coordinates: cache.chatEntranceArea.coordinates }
        : null,
      firstContact: cache?.firstContact?.bbox
        ? { bbox: cache.firstContact.bbox, coordinates: cache.firstContact.coordinates }
        : null
    }
  }

  return {
    chatEntranceArea: result.chatEntranceArea || null,
    firstContact: result.firstContact || null
  }
}

/**
 * 从 chatMainArea 反推输入框区域（纯计算，无外部调用）
 *
 * 原理：
 * - 窗口右侧 = chatMainArea（聊天记录区）+ InputArea（文字输入区）上下排列
 * - InputArea.x1 = chatMainArea.x1（同宽左边）
 * - InputArea.x2 = chatMainArea.x2（同宽右边）
 * - InputArea.y1 = chatMainArea.y2（chatMainArea 底边 = InputArea 顶边）
 * - InputArea.y2 = 1000（窗口底边）
 */
export function getInputAreaFromCache(appType: AppType): LayoutAreaItem | null {
  const cache = getLayoutCache(appType)

  // 已有 messageInputArea 直接返回
  if (cache?.messageInputArea) {
    return cache.messageInputArea
  }

  // 从 chatMainArea 反推
  if (!cache?.chatMainArea) {
    console.warn('[VisionUtils] chatMainArea 不存在，无法反推 inputArea')
    return null
  }

  if (!cache.chatMainArea.bbox) {
    console.warn('[VisionUtils] chatMainArea 没有 bbox，无法反推 inputArea')
    return null
  }

  const [x1, _y1, x2, y2] = cache.chatMainArea.bbox
  const inputBbox: BBox = [x1, y2, x2, 1000] // chatMainArea 底边 → 窗口底边

  // 需要窗口信息来转换坐标
  // 这里用 chatMainArea 的坐标来估算：inputArea 中心 = (x1+x2)/2, (y2+1000)/2
  // 但更精确的方式是拿窗口 bounds 转换
  const windowInfo = getWindowInfoSync(appType)
  if (!windowInfo?.bounds) {
    console.warn('[VisionUtils] 窗口信息不可用，使用粗略坐标估算')
    return null
  }

  const { bounds, scaleFactor } = windowInfo
  const coordinates = bboxToScreenCoords(inputBbox, bounds, scaleFactor)
  const messageInputArea: LayoutAreaItem = { bbox: inputBbox, coordinates }

  // 写入缓存
  setLayoutCache(appType, {
    ...cache,
    messageInputArea,
    timestamp: Date.now()
  })

  console.log('[VisionUtils] 从 chatMainArea 反推 inputArea:', {
    chatMainArea: cache.chatMainArea.bbox,
    inputArea: inputBbox,
    coordinates
  })

  return messageInputArea
}

// ── 布局主检测 Prompt ──

const LAYOUT_DETECT_PROMPTS: Record<'wechat' | 'wework', { prompt: string; targets: string[] }> = {
  wechat: {
    prompt: `你是一个微信布局解析专家。你熟知微信桌面端的布局。

## 微信桌面端布局
- 最左侧一列是导航栏
- 左侧第二列是聊天联系人列表，顶部是搜索输入框
- 第三列是对话区域，由上中下三部分组成：顶部是 header（显示对话人名称），中间是聊天记录区，底部是文字输入区域

## 你的职责
帮我框选以下三个区域，每个区域用 <bbox>x1,y1,x2,y2</bbox> 格式，坐标范围 0-1000：
1. 【搜索输入框】— 聊天联系人列表顶部的搜索栏
2. 【对话窗口header区域】— 对话区域最顶上一条，显示当前对话人的名称
3. 【聊天记录区】— 对话区域中间部分，显示历史聊天气泡的区域`,
    targets: ['【搜索输入框】', '【对话窗口header区域】', '【聊天记录区】']
  },
  wework: {
    prompt: `你是一个企业微信布局解析专家。企业微信Mac客户端界面是三栏式布局：

- 左侧导航栏：顶部用户头像，功能菜单（消息/通讯录/邮件/日程/工作台）
- 中间消息列表：顶部搜索框+加号，下面是消息项
- 右侧聊天区：顶部header、中间聊天记录区、底部输入框

## 你的职责
帮我框选以下三个区域，每个区域用 <bbox>x1,y1,x2,y2</bbox> 格式，坐标范围 0-1000：
1. 【搜索输入框】— 中间消息列表顶部的搜索栏
2. 【右侧聊天区顶部】— 右侧聊天区最顶上一条，显示当前聊天人/群名
3. 【聊天记录区】— 右侧聊天区中间部分，显示聊天气泡的区域`,
    targets: ['【搜索输入框】', '【右侧聊天区顶部】', '【聊天记录区】']
  }
}

/**
 * 检测微信/企微主布局：搜索输入框 + header区域 + 聊天记录区
 * 结果写入 LayoutCache
 */
export async function detectWechatLayout(
  aiClient: AIClient,
  appType: AppType
): Promise<{
  success: boolean
  searchInputBox?: LayoutAreaItem
  headerArea?: LayoutAreaItem
  chatMainArea?: LayoutAreaItem
  error?: string
}> {
  try {
    console.log('[VisionUtils] 开始微信布局检测...')

    // 1. 截图
    const screenshotResult = await captureWechatWindow(appType)
    if (!screenshotResult.success || !screenshotResult.screenshotBase64) {
      return { success: false, error: screenshotResult.error || '截图失败' }
    }

    // 2. 获取窗口信息
    const windowInfo = await getWindowInfo(appType, false)
    if (!windowInfo?.bounds || !windowInfo?.scaleFactor) {
      return { success: false, error: '获取窗口信息失败' }
    }

    // 3. 选择 prompt
    const promptKey = appType === 'wework' ? 'wework' : 'wechat'
    const config = LAYOUT_DETECT_PROMPTS[promptKey]

    // 4. 调 VLM
    console.log('[VisionUtils] 调用 VLM 检测布局...')
    const fullPrompt = appendCloseBtnPrompt(config.prompt)
    const vlmResult = await aiClient.detectVision(fullPrompt, screenshotResult.screenshotBase64)
    console.log('[VisionUtils] VLM 布局检测返回:', vlmResult.slice(0, 300))

    // 5. 解析 bbox
    const bboxes = parseBBoxes(vlmResult)
    const { bounds, scaleFactor } = windowInfo
    extractCloseBtnFromVlm(vlmResult, bounds, scaleFactor, appType)
    if (bboxes.length === 0) {
      return { success: false, error: '布局检测未返回任何区域' }
    }

    // 6. 转换坐标
    const searchInputBox: LayoutAreaItem | undefined = bboxes[0]
      ? { bbox: bboxes[0], coordinates: bboxToScreenCoords(bboxes[0], bounds, scaleFactor) }
      : undefined

    const headerArea: LayoutAreaItem | undefined = bboxes[1]
      ? { bbox: bboxes[1], coordinates: bboxToScreenCoords(bboxes[1], bounds, scaleFactor) }
      : undefined

    const chatMainArea: LayoutAreaItem | undefined = bboxes[2]
      ? { bbox: bboxes[2], coordinates: bboxToScreenCoords(bboxes[2], bounds, scaleFactor) }
      : undefined

    // 7. 更新缓存
    const existingCache = getLayoutCache(appType)
    setLayoutCache(appType, {
      ...(existingCache || {
        chatEntranceArea: null,
        firstContact: null,
        messageInputArea: null
      }),
      searchInputBox: searchInputBox || null,
      headerArea: headerArea || null,
      chatMainArea: chatMainArea || null,
      timestamp: Date.now(),
      appType
    } as LayoutCache)

    console.log('[VisionUtils] 布局检测完成', {
      searchInputBox: searchInputBox?.coordinates,
      headerArea: headerArea?.coordinates,
      chatMainArea: chatMainArea?.coordinates
    })

    return { success: true, searchInputBox, headerArea, chatMainArea }
  } catch (error: any) {
    console.error('[VisionUtils] 布局检测失败:', error)
    return { success: false, error: error?.message || String(error) }
  }
}

// ── 申请添加朋友 对话框元素类型 ──

export interface FriendRequestDialogElements {
  verifyInputBox: { bbox: BBox; coordinates: [number, number] }
  remarkInputBox: { bbox: BBox; coordinates: [number, number] } | null
  sendButton: { bbox: BBox; coordinates: [number, number] } | null
  dialogArea: { bbox: BBox }
}

// ── 检测 + 按钮 ──

export async function detectAddFriendPlusButton(
  aiClient: AIClient,
  appType: AppType
): Promise<{ success: boolean; coordinates?: [number, number]; error?: string }> {
  const cached = getLayoutCache(appType)
  if (cached?.addFriendPlusBtn) {
    const windowInfo = getWindowInfoSync(appType)
    if (windowInfo?.bounds && windowInfo?.scaleFactor && cached.addFriendPlusBtn.bbox) {
      const coords = bboxToScreenCoords(
        cached.addFriendPlusBtn.bbox,
        windowInfo.bounds,
        windowInfo.scaleFactor
      )
      console.log('[VisionUtils] + 按钮（缓存命中）:', coords)
      return { success: true, coordinates: coords }
    }
    if (cached.addFriendPlusBtn.coordinates) {
      console.log('[VisionUtils] + 按钮（缓存坐标）:', cached.addFriendPlusBtn.coordinates)
      return { success: true, coordinates: cached.addFriendPlusBtn.coordinates }
    }
  }
  try {
    const screenshotResult = await captureWechatWindow(appType)
    if (!screenshotResult.success || !screenshotResult.screenshotBase64) {
      return { success: false, error: screenshotResult.error || '截图失败' }
    }
    const windowInfo = await getWindowInfo(appType, false)
    if (!windowInfo?.bounds || !windowInfo?.scaleFactor) {
      return { success: false, error: '获取窗口信息失败' }
    }
    const prompt = [
      '你是一个微信桌面端布局解析专家。',
      '',
      '## 微信桌面端（三栏式布局）',
      '- 最左侧：导航栏（头像、聊天、联系人等图标）',
      '- 中间栏：聊天联系人列表，顶部有搜索框，搜索框右侧有一个「+」加号按钮',
      '- 右侧栏：聊天对话区',
      '',
      '## 你的任务',
      '在截图中找到中间栏顶部的「+」加号按钮（在搜索框右侧），用 <point>x,y</point> 返回它的中心点坐标（0-1000 归一化）。',
      '只返回一个 <point> 标签。'
    ].join('\\n')

    console.log('[VisionUtils] VLM 检测 + 按钮...')
    const fullPrompt = appendCloseBtnPrompt(prompt)
    const vlmResult = await aiClient.detectVision(fullPrompt, screenshotResult.screenshotBase64)
    console.log('[VisionUtils] + 按钮 VLM 返回:', vlmResult.slice(0, 200))
    const point = parsePoint(vlmResult)
    const { bounds, scaleFactor } = windowInfo
    extractCloseBtnFromVlm(vlmResult, bounds, scaleFactor, appType)
    if (!point) return { success: false, error: '未检测到 + 按钮' }
    const coordinates = pointToScreenCoords(point, bounds, scaleFactor)
    console.log('[VisionUtils] + 按钮坐标:', coordinates)
    const cache = getLayoutCache(appType) || ({} as LayoutCache)
    setLayoutCache(appType, {
      ...cache,
      addFriendPlusBtn: {
        bbox: [point[0], point[1], point[0], point[1]],
        coordinates,
        source: 'vlm'
      },
      timestamp: Date.now(),
      appType
    })
    return { success: true, coordinates }
  } catch (error: any) {
    return { success: false, error: error?.message || String(error) }
  }
}

// ── 检测添加朋友菜单项 ──

export async function detectAddFriendMenuItem(
  aiClient: AIClient,
  appType: AppType
): Promise<{ success: boolean; coordinates?: [number, number]; error?: string }> {
  const cached = getLayoutCache(appType)
  if (cached?.addFriendMenuItem?.coordinates) {
    console.log('[VisionUtils] 菜单项（缓存命中）:', cached.addFriendMenuItem.coordinates)
    return { success: true, coordinates: cached.addFriendMenuItem.coordinates }
  }
  try {
    const screenshotResult = await captureWechatWindow(appType)
    if (!screenshotResult.success || !screenshotResult.screenshotBase64) {
      return { success: false, error: screenshotResult.error || '截图失败' }
    }
    const windowInfo = await getWindowInfo(appType, false)
    if (!windowInfo?.bounds || !windowInfo?.scaleFactor) {
      return { success: false, error: '获取窗口信息失败' }
    }
    const prompt = [
      '你是一个微信桌面端布局解析专家。',
      '',
      '## 场景',
      '用户点击了微信中间栏顶部的「+」按钮，现在弹出了一个下拉菜单。',
      '',
      '## 菜单中可能的选项',
      '- 发起群聊',
      '- 添加朋友',
      '- 扫一扫',
      '- 收付款',
      '',
      '## 你的任务',
      '在截图中找到「添加朋友」菜单项，用 <point>x,y</point> 返回它的中心点坐标（0-1000 归一化）。',
      '只返回一个 <point> 标签。如果找不到，返回 <point>0,0</point>。'
    ].join('\\n')

    console.log('[VisionUtils] VLM 检测菜单项...')
    const fullPrompt = appendCloseBtnPrompt(prompt)
    const vlmResult = await aiClient.detectVision(fullPrompt, screenshotResult.screenshotBase64)
    console.log('[VisionUtils] 菜单 VLM 返回:', vlmResult.slice(0, 200))
    const point = parsePoint(vlmResult)
    const { bounds, scaleFactor } = windowInfo
    extractCloseBtnFromVlm(vlmResult, bounds, scaleFactor, appType)
    if (!point || (point[0] === 0 && point[1] === 0)) {
      return { success: false, error: '未检测到添加朋友菜单项' }
    }
    const coordinates = pointToScreenCoords(point, bounds, scaleFactor)
    console.log('[VisionUtils] 添加朋友菜单坐标:', coordinates)
    const cache = getLayoutCache(appType) || ({} as LayoutCache)
    setLayoutCache(appType, {
      ...cache,
      addFriendMenuItem: {
        bbox: [point[0], point[1], point[0], point[1]],
        coordinates,
        source: 'vlm'
      },
      timestamp: Date.now(),
      appType
    })
    return { success: true, coordinates }
  } catch (error: any) {
    return { success: false, error: error?.message || String(error) }
  }
}

// ── 检测添加朋友界面的搜索框 ──

export async function detectAddFriendSearchBox(
  aiClient: AIClient,
  appType: AppType
): Promise<{
  success: boolean
  coordinates?: [number, number]
  searchButtonCoords?: [number, number]
  error?: string
}> {
  // 添加朋友界面是独立子窗口，不使用主窗口缓存
  try {
    const ADD_FRIEND_TITLES = ['添加朋友']
    const screenshotResult = await captureWindowByTitle(ADD_FRIEND_TITLES)
    if (!screenshotResult.success || !screenshotResult.screenshotBase64) {
      return { success: false, error: screenshotResult.error || '截图失败' }
    }
    const windowInfo = await getWindowInfoByTitle(ADD_FRIEND_TITLES)
    if (!windowInfo?.bounds || !windowInfo?.display?.scaleFactor) {
      return { success: false, error: '获取添加朋友窗口信息失败' }
    }
    const prompt = [
      '你是一个微信桌面端布局解析专家。',
      '',
      '## 场景',
      '微信桌面端已打开「添加朋友」界面。',
      '',
      '## 你的任务',
      '1. 找到搜索输入框（写有"微信号/手机号"占位文字），用 <bbox>x1,y1,x2,y2</bbox> 框选（0-1000 归一化）',
      '2. 找到「搜索」按钮，用 <point>x,y</point> 返回它的中心坐标',
      '先返回 bbox 标签，再返回 point 标签。'
    ].join('\\n')

    console.log('[VisionUtils] VLM 检测添加朋友界面...')
    const fullPrompt = appendCloseBtnPrompt(prompt)
    const vlmResult = await aiClient.detectVision(fullPrompt, screenshotResult.screenshotBase64)
    console.log('[VisionUtils] 界面 VLM 返回:', vlmResult.slice(0, 300))
    const bboxes = parseBBoxes(vlmResult)
    const { bounds } = windowInfo
    const scaleFactor = windowInfo.display.scaleFactor
    extractCloseBtnFromVlm(vlmResult, bounds, scaleFactor, appType)
    if (bboxes.length === 0) return { success: false, error: '未检测到搜索输入框' }
    const coordinates = bboxToScreenCoords(bboxes[0], bounds, scaleFactor)
    const point = parsePoint(vlmResult)
    let searchButtonCoords: [number, number] | undefined
    if (point && !(point[0] === 0 && point[1] === 0)) {
      searchButtonCoords = pointToScreenCoords(point, bounds, scaleFactor)
    }
    console.log('[VisionUtils] 搜索框坐标:', coordinates, '搜索按钮:', searchButtonCoords)
    const cache = getLayoutCache(appType) || ({} as LayoutCache)
    const updated: LayoutCache = {
      ...cache,
      addFriendSearchBox: { bbox: bboxes[0], coordinates, source: 'vlm' },
      timestamp: Date.now(),
      appType
    }
    if (searchButtonCoords) {
      updated.addFriendSearchBtn = {
        bbox: [0, 0, 0, 0],
        coordinates: searchButtonCoords,
        source: 'vlm'
      }
    }
    setLayoutCache(appType, updated)
    return { success: true, coordinates, searchButtonCoords }
  } catch (error: any) {
    return { success: false, error: error?.message || String(error) }
  }
}

// ── 分析添加好友搜索结果 ──

export async function analyzeAddFriendResult(
  aiClient: AIClient,
  _appType: AppType
): Promise<{
  success: boolean
  resultType: 'found' | 'not_found' | 'already_friend' | 'already_sent' | 'loading' | 'unknown'
  description: string
  error?: string
}> {
  try {
    const ADD_FRIEND_TITLES = ['添加朋友']
    const screenshotResult = await captureWindowByTitle(ADD_FRIEND_TITLES)
    if (!screenshotResult.success || !screenshotResult.screenshotBase64) {
      return {
        success: false,
        resultType: 'unknown',
        description: '',
        error: screenshotResult.error || '截图失败'
      }
    }
    const prompt = [
      '你是一个微信桌面端分析专家。',
      '',
      '## 场景',
      '用户在微信「添加朋友」界面输入了微信号/手机号后按回车搜索，现在看到的是搜索后的界面。',
      '',
      '## 可能的界面状态：',
      '1. 找到了用户 — 显示用户头像、昵称、微信号，以及绿色的「添加到通讯录」按钮',
      '2. 该用户不存在 — 显示"用户不存在"或"无法找到该用户"等提示',
      '3. 已是好友 — 显示"已添加"或"发消息"按钮',
      '4. 申请已发送 — 显示"已发送"、"等待验证"或"已申请"',
      '5. 加载中 — 界面还在显示搜索框或加载动画',
      '',
      '## 你的任务',
      '分析截图并返回JSON: {"resultType":"found|not_found|already_friend|already_sent|loading|unknown","description":"简短中文描述"}'
    ].join('\\n')

    console.log('[VisionUtils] VLM 分析搜索结果...')
    const vlmResult = await aiClient.detectVision(prompt, screenshotResult.screenshotBase64)
    console.log('[VisionUtils] 搜索结果分析:', vlmResult.slice(0, 300))
    const jsonMatch = vlmResult.match(/\{[\s\S]*"resultType"[\s\S]*\}/)
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0])
        return { success: true, ...parsed }
      } catch {
        /* fall through */
      }
    }
    const text = vlmResult.toLowerCase()
    if (text.includes('found') || text.includes('找到') || text.includes('添加到通讯录')) {
      return { success: true, resultType: 'found', description: '已找到该用户' }
    }
    if (
      text.includes('not_found') ||
      text.includes('不存在') ||
      text.includes('未找到') ||
      text.includes('无法找到')
    ) {
      return { success: true, resultType: 'not_found', description: '未找到该用户' }
    }
    if (
      text.includes('already_friend') ||
      text.includes('已添加') ||
      text.includes('已是好友') ||
      text.includes('发消息')
    ) {
      return { success: true, resultType: 'already_friend', description: '已经是好友关系' }
    }
    if (
      text.includes('already_sent') ||
      text.includes('已发送') ||
      text.includes('等待验证') ||
      text.includes('已申请')
    ) {
      return { success: true, resultType: 'already_sent', description: '好友申请已发送' }
    }
    if (text.includes('loading') || text.includes('加载') || text.includes('搜索中')) {
      return { success: true, resultType: 'loading', description: '搜索结果加载中' }
    }
    return { success: true, resultType: 'unknown', description: vlmResult.slice(0, 200) }
  } catch (error: any) {
    return {
      success: false,
      resultType: 'unknown',
      description: '',
      error: error?.message || String(error)
    }
  }
}

// ── 检测添加到通讯录按钮 ──

export async function detectAddToContactsButton(
  aiClient: AIClient,
  appType: AppType
): Promise<{ success: boolean; coordinates?: [number, number]; error?: string }> {
  // 添加到通讯录按钮在「添加朋友」子窗口中，不使用主窗口缓存
  try {
    const ADD_FRIEND_TITLES = ['添加朋友']
    const screenshotResult = await captureWindowByTitle(ADD_FRIEND_TITLES)
    if (!screenshotResult.success || !screenshotResult.screenshotBase64) {
      return { success: false, error: screenshotResult.error || '截图失败' }
    }
    const windowInfo = await getWindowInfoByTitle(ADD_FRIEND_TITLES)
    if (!windowInfo?.bounds || !windowInfo?.display?.scaleFactor) {
      return { success: false, error: '获取添加朋友窗口信息失败' }
    }
    const prompt = [
      '你是一个微信桌面端分析专家。',
      '',
      '## 场景',
      '用户在微信「添加朋友」界面搜索了一个微信号，现在看到搜索结果页面。',
      '中间显示用户头像、昵称、微信号，下方有一个绿色的「添加到通讯录」按钮。',
      '',
      '## 你的任务',
      '找到绿色的「添加到通讯录」按钮，用 <point>x,y</point> 返回它的中心坐标（0-1000 归一化）。',
      '如果找不到该按钮，返回 <point>0,0</point>。'
    ].join('\\n')

    console.log('[VisionUtils] VLM 检测添加到通讯录按钮...')
    const fullPrompt = appendCloseBtnPrompt(prompt)
    const vlmResult = await aiClient.detectVision(fullPrompt, screenshotResult.screenshotBase64)
    console.log('[VisionUtils] 按钮 VLM 返回:', vlmResult.slice(0, 200))
    const point = parsePoint(vlmResult)
    const { bounds } = windowInfo
    const scaleFactor = windowInfo.display.scaleFactor
    extractCloseBtnFromVlm(vlmResult, bounds, scaleFactor, appType)
    if (!point || (point[0] === 0 && point[1] === 0)) {
      return { success: false, error: '未找到添加到通讯录按钮' }
    }
    const coordinates = pointToScreenCoords(point, bounds, scaleFactor)
    console.log('[VisionUtils] 添加到通讯录按钮坐标:', coordinates)
    const cache = getLayoutCache(appType) || ({} as LayoutCache)
    setLayoutCache(appType, {
      ...cache,
      addToContactsBtn: {
        bbox: [point[0], point[1], point[0], point[1]],
        coordinates,
        source: 'vlm'
      },
      timestamp: Date.now(),
      appType
    })
    return { success: true, coordinates }
  } catch (error: any) {
    return { success: false, error: error?.message || String(error) }
  }
}

// ── 检测申请添加朋友对话框 ──

export async function detectFriendRequestDialog(
  aiClient: AIClient,
  appType: AppType
): Promise<{ success: boolean; elements?: FriendRequestDialogElements; error?: string }> {
  // 申请添加朋友是独立弹窗，点击「添加到通讯录」后自动成为前台窗口
  // 用 captureActiveWindow 而非按标题查找，因为弹窗标题可能与父窗口相同
  try {
    const screenshotResult = await captureActiveWindow()
    if (!screenshotResult.success || !screenshotResult.screenshotBase64) {
      return { success: false, error: screenshotResult.error || '截图失败' }
    }
    const windowInfo = await getActiveWindowInfo()
    if (!windowInfo?.bounds || !windowInfo?.display?.scaleFactor) {
      return { success: false, error: '获取申请添加朋友窗口信息失败' }
    }
    // VLM prompt: 找验证消息输入框、备注输入框的双 bbox，以及底部「取消」「确定」按钮的双 point
    const prompt = [
      '你是一个微信桌面端布局解析专家。',
      '',
      '## 场景',
      '微信「申请添加朋友」Qt弹窗。白色背景，覆盖在微信窗口中间。',
      '',
      '## 弹窗元素（从上到下）：',
      '- 验证消息输入框 — 大的多行文本区域',
      '- 备注输入框 — 单行输入框，左侧有"备注"标签',
      '- 底部两个按钮：左边灰色「取消」、右边绿色「确定」',
      '',
      '## 你的任务，按顺序输出：',
      '1. 用 <bbox>x1,y1,x2,y2</bbox> 框选验证消息输入框（0-1000归一化）',
      '2. 用 <bbox>x1,y1,x2,y2</bbox> 框选备注输入框，找不到则输出 <bbox>0,0,0,0</bbox>',
      '3. 用 <point>x,y</point> 返回「取消」按钮中心坐标',
      '4. 用 <point>x,y</point> 返回「确定」按钮中心坐标',
      '按 bbox, bbox, point, point 顺序输出。',
      '',
      '另外，用 <point>x,y</point> 返回窗口右上角 X 关闭按钮的中心坐标（0-1000 归一化）。'
    ].join('\\n')

    console.log('[VisionUtils] VLM 检测申请添加朋友对话框...')
    const vlmResult = await aiClient.detectVision(prompt, screenshotResult.screenshotBase64)
    console.log('[VisionUtils] 对话框 VLM 返回:', vlmResult.slice(0, 400))
    const bboxes = parseBBoxes(vlmResult)
    if (bboxes.length === 0) return { success: false, error: '未检测到对话框元素' }
    const { bounds } = windowInfo
    const scaleFactor = windowInfo.display.scaleFactor

    // 额外提取关闭按钮（最后一个 point）
    extractCloseBtnFromVlm(vlmResult, bounds, scaleFactor, appType)

    const verifyCoords = bboxToScreenCoords(bboxes[0], bounds, scaleFactor)
    const verifyInputBox = { bbox: bboxes[0], coordinates: verifyCoords }

    let remarkInputBox: FriendRequestDialogElements['remarkInputBox'] = null
    if (bboxes[1]) {
      const [rx1, ry1, rx2, ry2] = bboxes[1]
      if (!(rx1 === 0 && ry1 === 0 && rx2 === 0 && ry2 === 0)) {
        const remarkCoords = bboxToScreenCoords(bboxes[1], bounds, scaleFactor)
        remarkInputBox = { bbox: bboxes[1], coordinates: remarkCoords }
      }
    }

    // 解析底部按钮：取所有 point
    // 顺序: 取消(point[N-3]) → 确定(point[N-2]) → 关闭(point[N-1])
    const points = parsePoints(vlmResult)
    let sendButton: FriendRequestDialogElements['sendButton'] = null
    // 确定按钮 = 倒数第2个 point（最后一个是关闭按钮）
    const confirmIdx = points.length >= 2 ? points.length - 2 : points.length - 1
    if (points.length >= 1 && confirmIdx >= 0) {
      const confirmPt = points[confirmIdx]
      if (!(confirmPt[0] === 0 && confirmPt[1] === 0)) {
        const sendCoords = pointToScreenCoords(confirmPt, bounds, scaleFactor)
        sendButton = { bbox: [confirmPt[0], confirmPt[1], confirmPt[0], confirmPt[1]], coordinates: sendCoords }
      }
    }
    if (!sendButton) {
      console.warn('[VisionUtils] 确定按钮未检测到！VLM原始返回:', vlmResult.slice(0, 500))
    }

    const elements: FriendRequestDialogElements = {
      verifyInputBox,
      remarkInputBox,
      sendButton,
      dialogArea: { bbox: bboxes[0] }
    }
    const cache = getLayoutCache(appType) || ({} as LayoutCache)
    setLayoutCache(appType, {
      ...cache,
      addFriendDialogCache: elements,
      timestamp: Date.now(),
      appType
    })
    console.log('[VisionUtils] 对话框元素:', {
      verify: verifyInputBox.coordinates,
      remark: remarkInputBox?.coordinates,
      send: sendButton?.coordinates
    })
    return { success: true, elements }
  } catch (error: any) {
    return { success: false, error: error?.message || String(error) }
  }
}

// ── 加好友流程：输入验证 + 结果判断 ──

/**
 * 验证搜索框内容是否与预期一致（用于搜索输入后的二次校验）。
 */
export async function verifySearchBoxInput(
  aiClient: AIClient,
  _appType: AppType,
  expected: string
): Promise<{ matches: boolean; actual: string }> {
  try {
    const { captureWindowByTitle } = await import('./screenshot-utils')
    const shot = await captureWindowByTitle(['添加朋友'])
    const base64 = shot.success ? shot.screenshotBase64 : null

    let screenshotBase64 = base64
    if (!screenshotBase64) {
      const { captureActiveWindow } = await import('./screenshot-utils')
      const active = await captureActiveWindow()
      screenshotBase64 = active.screenshotBase64 ?? null
    }
    if (!screenshotBase64) return { matches: false, actual: '' }

    const prompt =
      '微信"添加朋友"搜索窗口中，搜索输入框当前显示的文字是什么？\n只输出文字内容，若为空输出 empty。'
    const result = await aiClient.detectVision(prompt, screenshotBase64)
    const actual = result.trim()
    const matches =
      actual.toLowerCase() !== 'empty' &&
      actual.toLowerCase().includes(expected.trim().toLowerCase())
    console.log('[VisionUtils] verifySearchBoxInput:', { expected, actual, matches })
    return { matches, actual }
  } catch (err) {
    console.warn('[VisionUtils] verifySearchBoxInput 失败:', err)
    return { matches: true, actual: '' } // 失败时默认通过，不阻断流程
  }
}

/**
 * 验证申请添加朋友对话框中的输入内容是否正确。
 */
export async function verifyDialogInputs(
  aiClient: AIClient,
  _appType: AppType,
  expectedVerify?: string,
  expectedRemark?: string
): Promise<{ verifyOk: boolean; remarkOk: boolean }> {
  try {
    const { captureActiveWindow } = await import('./screenshot-utils')
    const shot = await captureActiveWindow()
    if (!shot.screenshotBase64) return { verifyOk: true, remarkOk: true }

    const prompt = [
      '在"申请添加朋友"对话框中，读取：',
      '1. 验证消息大文本框中的内容',
      '2. 备注输入框中的内容（若无备注框输出 none）',
      '以 JSON 格式回复：{"verify": "内容或empty", "remark": "内容或empty或none"}'
    ].join('\n')

    const raw = await aiClient.detectVision(prompt, shot.screenshotBase64)
    let parsed: { verify?: string; remark?: string } = {}
    try {
      const jsonMatch = raw.match(/\{[\s\S]*\}/)
      if (jsonMatch) parsed = JSON.parse(jsonMatch[0])
    } catch {
      console.warn('[VisionUtils] verifyDialogInputs JSON 解析失败:', raw)
      return { verifyOk: true, remarkOk: true }
    }

    const verifyOk = !expectedVerify ||
      (!!parsed.verify && parsed.verify.toLowerCase() !== 'empty' &&
       parsed.verify.includes(expectedVerify.slice(0, 8)))
    const remarkOk = !expectedRemark ||
      (!!parsed.remark && parsed.remark.toLowerCase() !== 'empty' &&
       parsed.remark.toLowerCase() !== 'none' &&
       parsed.remark.includes(expectedRemark.slice(0, 8)))

    console.log('[VisionUtils] verifyDialogInputs:', { parsed, verifyOk, remarkOk })
    return { verifyOk, remarkOk }
  } catch (err) {
    console.warn('[VisionUtils] verifyDialogInputs 失败:', err)
    return { verifyOk: true, remarkOk: true }
  }
}

/**
 * 点击"确定"发送好友申请后，判断界面状态（申请结果）。
 */
export async function analyzeAddRequestResult(
  aiClient: AIClient,
  _appType: AppType
): Promise<'sent' | 'blocked' | 'rate_limited' | 'still_open' | 'error'> {
  try {
    const { captureActiveWindow } = await import('./screenshot-utils')
    const shot = await captureActiveWindow()
    if (!shot.screenshotBase64) return 'sent'

    const prompt = [
      '点击"确定"发送好友申请后，判断当前界面状态：',
      '- sent：对话框已关闭，申请已发送',
      '- blocked：提示被拉黑或无法添加此用户',
      '- rate_limited：提示添加太频繁或超出限制',
      '- still_open：申请对话框仍然打开（未成功发送）',
      '- error：其他错误提示',
      '只输出以上一个关键词。'
    ].join('\n')

    const raw = await aiClient.detectVision(prompt, shot.screenshotBase64)
    const trimmed = raw.trim().toLowerCase()
    console.log('[VisionUtils] analyzeAddRequestResult:', trimmed)

    if (trimmed.includes('blocked')) return 'blocked'
    if (trimmed.includes('rate_limited') || trimmed.includes('rate')) return 'rate_limited'
    if (trimmed.includes('still_open') || trimmed.includes('still')) return 'still_open'
    if (trimmed.includes('error')) return 'error'
    return 'sent'
  } catch (err) {
    console.warn('[VisionUtils] analyzeAddRequestResult 失败，默认视为已发送:', err)
    return 'sent'
  }
}

// ── 点击前预检：找联系人列表中第一个 A- 未读联系人 ──

/**
 * 在联系人列表中找到第一个有未读消息且备注以 A- 开头的联系人。
 * 返回屏幕绝对坐标 + 完整用户名，用于后续点击和用户名核对。
 * 未读标志：联系人头像右上角有红点和数字（收紧条件，避免"名称加粗/消息
 * 预览加粗"这类主观视觉线索导致 VLM 误判无红点的联系人为未读）。
 *
 * A- 前缀由 prompt 文字约束 VLM 遵守，但 VLM 可能幻觉/忽略指令（如把群聊
 * 名当成匹配项返回），因此这里额外做代码层强制校验（parsePrefix === 'A'），
 * 不满足则视为未找到，不再信任 VLM 的裸输出。
 */
export async function detectHandleableUnreadContact(
  aiClient: AIClient,
  appType: AppType
): Promise<{ coords: [number, number]; username: string } | null> {
  try {
    const screenshotResult = await captureWechatWindow(appType)
    if (!screenshotResult.success || !screenshotResult.screenshotBase64) return null

    void saveDebugUnreadScreenshot(screenshotResult.screenshotBase64)

    const windowInfo = await getWindowInfo(appType, false)
    if (!windowInfo?.bounds || !windowInfo?.scaleFactor) return null

    const prompt = [
      '你是一个微信桌面端分析专家。',
      '',
      '## 任务',
      '在微信聊天列表（左侧联系人面板）中，找到同时满足以下两个条件的联系人（列表中位置最靠上的）：',
      '条件1：联系人名称或备注以 "A-" 开头（如 "A-张三"）。',
      '条件2：该联系人头像右上角有红点和数字。',
      '',
      '## 输出格式',
      '找到时，以 JSON 格式输出（不要输出任何其他内容）：',
      '{"username": "联系人完整名称（含A-前缀）", "coords": "x,y"}',
      '其中 x,y 是该联系人在图片中的中心坐标（0-1000 归一化）。',
      '',
      '未找到时，输出：none'
    ].join('\n')

    const vlmResult = await aiClient.detectVision(prompt, screenshotResult.screenshotBase64)
    console.log('[VisionUtils] detectHandleableUnreadContact VLM 返回:', vlmResult.trim())

    if (vlmResult.trim().toLowerCase() === 'none') return null

    // 解析 JSON 格式响应
    const jsonMatch = vlmResult.match(/\{[\s\S]*"username"[\s\S]*"coords"[\s\S]*\}/)
    if (!jsonMatch) {
      console.warn('[VisionUtils] detectHandleableUnreadContact 未返回 JSON 格式，视为未找到')
      return null
    }

    const parsed = JSON.parse(jsonMatch[0]) as { username: string; coords: string }
    const username = (parsed.username ?? '').trim()
    const [cx, cy] = (parsed.coords ?? '').split(',').map(Number)
    if (!username || isNaN(cx) || isNaN(cy)) return null

    // 代码层强制校验 A- 前缀，防止 VLM 幻觉/忽略指令（如把群聊名当成匹配项返回）
    if (parsePrefix(username) !== 'A') {
      console.warn('[VisionUtils] detectHandleableUnreadContact 返回的联系人不含 A- 前缀，拒绝:', username)
      return null
    }

    const coords = pointToScreenCoords([cx, cy], windowInfo.bounds, windowInfo.scaleFactor)
    return { coords, username }
  } catch (error) {
    console.error('[VisionUtils] detectHandleableUnreadContact 失败:', error)
    return null
  }
}

/**
 * 点击联系人后，核对聊天页面顶部显示的用户名是否与预期一致。
 * 防止 VLM 坐标误差点到错误联系人。
 */
export async function verifyChatUsername(
  aiClient: AIClient,
  expectedUsername: string
): Promise<boolean> {
  try {
    const { captureActiveWindow } = await import('./screenshot-utils')
    const screenshotResult = await captureActiveWindow()
    if (!screenshotResult.success || !screenshotResult.screenshotBase64) return false

    const prompt = [
      '查看微信聊天窗口顶部的联系人名称区域。',
      '只输出该联系人的完整备注名或昵称，不要输出任何其他内容。'
    ].join('\n')

    const vlmResult = await aiClient.detectVision(prompt, screenshotResult.screenshotBase64)
    const actualName = vlmResult.trim()
    console.log(`[VisionUtils] verifyChatUsername VLM 返回: "${actualName}"，预期: "${expectedUsername}"`)

    const a = actualName.toLowerCase()
    const e = expectedUsername.toLowerCase()
    const matched = a === e || a.includes(e) || e.includes(a)
    console.log(`[VisionUtils] verifyChatUsername 核对: ${matched ? '✓ 一致' : '✗ 不一致'}`)
    return matched
  } catch (err) {
    console.warn('[VisionUtils] verifyChatUsername 失败:', err)
    return false
  }
}

// ── 检测聊天窗口备注前缀（A-/R-/Y-，均为大写）──

export async function detectRemarkPrefix(
  aiClient: AIClient
): Promise<RemarkPrefix | null> {
  try {
    const { captureActiveWindow } = await import('./screenshot-utils')
    const screenshotResult = await captureActiveWindow()
    if (!screenshotResult.success || !screenshotResult.screenshotBase64) return null

    const prompt = [
      '你是一个微信桌面端分析专家。',
      '',
      '## 场景',
      '当前正在查看微信聊天窗口。窗口顶部显示当前联系人的昵称或备注名。',
      '',
      '## 你的任务',
      '查看聊天窗口顶部的联系人名称/备注区域。',
      '如果名称以 "A-" 开头，输出 "A"；',
      '如果名称以 "R-" 开头，输出 "R"；',
      '如果名称以 "Y-" 开头，输出 "Y"；',
      '否则输出 "null"。',
      '',
      '只输出 A、R、Y 或 null，不要输出其他内容。'
    ].join('\\n')

    const vlmResult = await aiClient.detectVision(prompt, screenshotResult.screenshotBase64)
    console.log('[VisionUtils] detectRemarkPrefix VLM 返回:', vlmResult.trim())
    const trimmed = vlmResult.trim().toUpperCase()
    if (trimmed === 'A') return 'A'
    if (trimmed === 'R') return 'R'
    if (trimmed === 'Y') return 'Y'
    console.log('[VisionUtils] detectRemarkPrefix 未匹配 A/R/Y，返回 null')
    return null
  } catch (err) {
    console.warn('[VisionUtils] detectRemarkPrefix 失败:', err)
    return null
  }
}

// ── 扫描左侧聊天列表查找目标用户 ──

export async function detectUserInChatList(
  aiClient: AIClient,
  targetName: string
): Promise<{ found: boolean; coords?: [number, number] }> {
  try {
    const { captureActiveWindow } = await import('./screenshot-utils')
    const screenshotResult = await captureActiveWindow()
    if (!screenshotResult.success || !screenshotResult.screenshotBase64) {
      return { found: false }
    }

    const prompt = [
      '你是一个微信桌面端分析专家。',
      '',
      '## 场景',
      '微信主界面。左侧是聊天联系人列表，每一行显示联系人头像和名称/备注。',
      '',
      '## 你的任务',
      `在左侧聊天列表中查找名称为 "${targetName}" 的联系人。`,
      '如果找到了，用 <point>x,y</point> 返回该行在列表中的中心坐标（0-1000归一化）。',
      `如果没找到 "${targetName}"，输出 <point>0,0</point>。`,
      '',
      '只输出 point 坐标，不要输出其他内容。'
    ].join('\\n')

    const vlmResult = await aiClient.detectVision(prompt, screenshotResult.screenshotBase64)
    const { parsePoint } = await import('./vision-utils')
    const pt = parsePoint(vlmResult)
    if (!pt || (pt[0] === 0 && pt[1] === 0)) {
      return { found: false }
    }

    const { getActiveWindowInfo } = await import('./window-utils')
    const winInfo = await getActiveWindowInfo()
    if (!winInfo?.bounds || !winInfo?.display?.scaleFactor) {
      return { found: false }
    }

    const { pointToScreenCoords } = await import('./vision-utils')
    const coords = pointToScreenCoords(pt, winInfo.bounds, winInfo.display.scaleFactor)
    console.log(`[VisionUtils] 在聊天列表中找到 "${targetName}"，坐标:`, coords)
    return { found: true, coords: coords as [number, number] }
  } catch {
    return { found: false }
  }
}
