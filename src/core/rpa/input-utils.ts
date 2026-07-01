import { clipboard } from 'electron'
import { AppType } from './types'
import { getWindowInfo } from './window-utils'
import { getInputAreaFromCache } from './vision-utils'
import { AIClient } from '../ai-client'
import { RemarkPrefix } from '../linghu/remark'
const IS_WINDOWS = process.platform === 'win32'
const IS_MAC = process.platform === 'darwin'

import { delay, randomDelayIn, getRobot } from './util'
import { getInputSimulator } from './input-simulator'
import { getCloseButtonCoords } from './vision-utils'

// ── 窗口关闭工具：优先用缓存关闭按钮坐标鼠标点击，无坐标时降级按键 ──

/**
 * 关闭当前窗口/弹窗。
 * 策略：
 * 1. 有 VLM 缓存的关闭按钮坐标 → 鼠标移动过去点击关闭
 * 2. 无坐标 → 通过硬件/系统发送 Escape 键（硬件优先）
 *
 * @param appType 应用类型，用于查询缓存的关闭按钮坐标
 * @param fallbackKey 降级按键，默认 'escape'
 */
export async function closeWindow(
  appType: AppType,
  fallbackKey: string = 'escape'
): Promise<void> {
  const robot = getRobot()
  if (!robot) return

  const closeCoords = getCloseButtonCoords(appType)
  if (closeCoords) {
    console.log('[closeWindow] 使用缓存关闭按钮坐标:', closeCoords)
    await humanLikeMove(closeCoords[0], closeCoords[1])
    await randomDelayIn(80, 150)
    robot.mouseClick('left')
    await delay(300)
    return
  }

  // 无关闭按钮坐标 → 降级到按键关闭
  console.log('[closeWindow] 无缓存关闭按钮坐标，使用按键:', fallbackKey)
  const sim = getInputSimulator()
  if (sim.mode === 'hardware') {
    // 硬件模式：通过硬件发送按键
    await sim.pressKey(fallbackKey)
  } else {
    // 系统模式：通过 RobotJS 发送按键
    robot.keyTap(fallbackKey)
  }
  await delay(200)
}

// ── IME 辅助 ──

/** 当前是否为硬件 USB 模式（由硬件 DLL 控制输入节奏，不添加软件层文字输入延迟） */
const isHW = () => getInputSimulator().mode === 'hardware'

// 原版 whatsapp-agent-demo 的贝塞尔曲线仿人滑动
export async function humanLikeMove(
  targetX: number,
  targetY: number,
  options: {
    minSteps?: number
    maxSteps?: number
    baseDelay?: number
  } = {}
): Promise<void> {
  const robot = getRobot()
  if (!robot) return

  // 落点小范围随机偏移（±3px），避免每次点击都落在完全相同的像素坐标上
  const CLICK_JITTER_PX = 3
  targetX += (Math.random() - 0.5) * 2 * CLICK_JITTER_PX
  targetY += (Math.random() - 0.5) * 2 * CLICK_JITTER_PX

  const { minSteps = 5, maxSteps = 15, baseDelay = 2 } = options

  const startPos = robot.getMousePos()
  const dx = targetX - startPos.x
  const dy = targetY - startPos.y
  const distance = Math.sqrt(dx * dx + dy * dy)

  if (distance < 1) {
    robot.moveMouse(Math.round(targetX), Math.round(targetY))
    return
  }

  // 根据距离决定步数
  const steps = Math.min(
    maxSteps,
    Math.max(minSteps, Math.floor(distance / 40) + Math.floor(Math.random() * 3))
  )

  // 生成贝塞尔曲线控制点 (Cubic Bezier)
  const ctrl1X = startPos.x + dx * Math.random() * 0.5 + (Math.random() - 0.5) * distance * 0.2
  const ctrl1Y = startPos.y + dy * Math.random() * 0.5 + (Math.random() - 0.5) * distance * 0.2
  const ctrl2X =
    startPos.x + dx * (0.5 + Math.random() * 0.5) + (Math.random() - 0.5) * distance * 0.2
  const ctrl2Y =
    startPos.y + dy * (0.5 + Math.random() * 0.5) + (Math.random() - 0.5) * distance * 0.2

  for (let i = 1; i <= steps; i++) {
    const t = i / steps

    // 匀速转非线性 (Ease Out)
    const easeT = t * (2 - t)

    const mt = 1 - easeT
    const mt2 = mt * mt
    const mt3 = mt2 * mt
    const easeT2 = easeT * easeT
    const easeT3 = easeT2 * easeT

    // 贝塞尔曲线公式计算
    const x =
      mt3 * startPos.x + 3 * mt2 * easeT * ctrl1X + 3 * mt * easeT2 * ctrl2X + easeT3 * targetX
    const y =
      mt3 * startPos.y + 3 * mt2 * easeT * ctrl1Y + 3 * mt * easeT2 * ctrl2Y + easeT3 * targetY

    // 加入随机细微抖动 (±1像素)
    const jitterX = i === steps ? 0 : (Math.random() - 0.5) * 2
    const jitterY = i === steps ? 0 : (Math.random() - 0.5) * 2

    robot.moveMouse(Math.round(x + jitterX), Math.round(y + jitterY))

    // 变频延迟，模拟人类微停顿
    let stepDelay = baseDelay + Math.random() * 2
    if (i > steps * 0.8) stepDelay += 2

    await delay(stepDelay)
  }
}

/**
 * 仿人化的鼠标点击函数
 * 将点击分解为按下和抬起，并加入随机物理按压延迟
 * @param button 鼠标按键，默认 'left'
 */
export async function humanLikeClick(button: 'left' | 'right' = 'left'): Promise<void> {
  const robot = getRobot()
  if (!robot) return

  try {
    // 模拟按下
    robot.mouseToggle('down', button)

    // 模拟物理按压耗时 (50ms - 150ms)
    const pressDuration = 120 + Math.random() * 100
    await delay(Math.round(pressDuration))

    // 模拟抬起
    robot.mouseToggle('up', button)

    // 点击后的随机微小停顿，模拟人类反应
    const afterClickDelay = 50 + Math.random() * 100
    await delay(Math.round(afterClickDelay))
  } catch (error) {
    console.error('【拟人化点击】执行失败:', error)
    // 降级处理：如果异常，确保至少尝试点击
    robot.mouseClick(button)
  }
}

const getWeChatInputPosition = (bounds: any, scaleFactor: number) => {
  if (IS_WINDOWS) {
    const baseInputX = Math.round((bounds.x + bounds.width - 150) * scaleFactor)
    const baseInputY = Math.round((bounds.y + bounds.height - 40) * scaleFactor)
    return {
      inputX: baseInputX + (Math.random() - 0.5) * 20,
      inputY: baseInputY - Math.random() * 5
    }
  }
  const baseInputX = bounds.x + bounds.width - 250
  const baseInputY = bounds.y + bounds.height - 20
  return { inputX: baseInputX + (Math.random() - 0.5) * 20, inputY: baseInputY - Math.random() * 5 }
}

/**
 * 业务原子 2 — 核心实现：按给定坐标发送消息。
 * 1. 鼠标移动 + 单击聚焦输入框
 * 2. humanLikeType（硬件逐字 / 系统粘贴）
 * 3. Enter 发送
 * 4. 点击输入框上方的聊天记录区域，去掉输入框的输入焦点/光标状态——
 *    否则若对方在输入框仍处于聚焦状态时回复新消息，微信可能把该消息直接
 *    标记为已读（无红点），导致未读检测永远扫不到，漏掉这条新消息。
 */
export async function sendReplyByCoordsAction(
  x: number,
  y: number,
  text: string
): Promise<boolean> {
  const robot = getRobot()
  if (!robot) {
    console.error('[sendReplyByCoordsAction] RobotJS 缺失')
    return false
  }

  try {
    await humanLikeMove(x, y)
    await randomDelayIn(100, 200)

    robot.mouseClick('left')
    await randomDelayIn(200, 300)

    // 全选清空后再输入（确保覆盖旧内容）
    robot.keyTap('a', ['control'])
    await delay(80)
    robot.keyTap('backspace')
    await delay(120)
    await humanLikeType(text)
    await randomDelayIn(300, 500)

    robot.keyTap('enter')
    await randomDelayIn(200, 300)

    // 点击输入框正上方的聊天记录区域，移除输入框的输入焦点状态
    await humanLikeMove(x, y - 200)
    await randomDelayIn(100, 180)
    robot.mouseClick('left')

    return true
  } catch (err: any) {
    console.error('[sendReplyByCoordsAction] Failed:', err)
    return false
  }
}

/**
 * 业务原子 2：极简防检测回复模式（VLM 路线适配器）。
 * 从 layout cache 中找输入框坐标，缺失时回退到经验公式，最终调用 `sendReplyByCoordsAction`。
 */
export async function sendReplyAction(appType: AppType, text: string): Promise<boolean> {
  const windowInfo = await getWindowInfo(appType, false)
  if (!windowInfo || !windowInfo.bounds) {
    console.error('[sendReplyAction] 无法获取窗口信息')
    return false
  }

  let inputX: number | undefined
  let inputY: number | undefined

  // 优先从缓存获取输入框坐标（chatMainArea 反推）
  const inputArea = getInputAreaFromCache(appType)
  if (inputArea) {
    inputX = inputArea.coordinates[0] + (Math.random() - 0.5) * 10
    inputY = inputArea.coordinates[1] + (Math.random() - 0.5) * 4
    console.log(`[sendReplyAction] 使用缓存输入框坐标: (${inputX}, ${inputY})`)
  }

  // Fallback 处理
  if (inputX === undefined || inputY === undefined) {
    console.log('[sendReplyAction] 使用 Fallback 逻辑生成输入框坐标')
    const pos = getWeChatInputPosition(windowInfo.bounds, windowInfo.scaleFactor || 1)
    inputX = pos.inputX
    inputY = pos.inputY
  }

  return sendReplyByCoordsAction(inputX, inputY, text)
}

/**
 * 业务原子（主动咨询）：在主界面搜索框搜索目标用户 → 回车进入首个结果会话 → 发送话术。
 *
 * 与 sendReplyAction（仅在当前会话发送）不同，这里先定位目标用户。
 * 复用 humanLikeMove / humanLikeType / sendReplyAction，不重复造轮子。
 *
 * @param searchBoxCoords 主界面搜索框屏幕坐标（由 detectWechatLayout 提供）
 */
/**
 * 在主界面搜索框中搜索目标并回车进入首个匹配会话（仅定位，不发送消息）。
 * 供 sendMessageToTargetAction / switchRemarkToHumanAction 共用。
 *
 * @param searchBoxCoords 主界面搜索框屏幕坐标（由 detectWechatLayout 提供）
 */
export async function openChatBySearch(
  searchBoxCoords: [number, number],
  target: string
): Promise<boolean> {
  const robot = getRobot()
  if (!robot) {
    console.error('[openChatBySearch] RobotJS 缺失')
    return false
  }

  try {
    // 1. 点击搜索框聚焦
    await humanLikeMove(searchBoxCoords[0], searchBoxCoords[1])
    await randomDelayIn(100, 180)
    robot.mouseClick('left')
    await randomDelayIn(200, 300)

    // 2. 全选清空后输入目标用户唯一 ID
    robot.keyTap('a', IS_MAC ? ['command'] : ['control'])
    await delay(80)
    robot.keyTap('backspace')
    await delay(120)
    await humanLikeType(target)
    await randomDelayIn(600, 1000) // 等待搜索结果加载

    // 3. 回车进入首个搜索结果会话
    robot.keyTap('enter')
    await delay(1200)
    return true
  } catch (err: any) {
    console.error('[openChatBySearch] 失败:', err)
    return false
  }
}

export async function sendMessageToTargetAction(
  searchBoxCoords: [number, number],
  target: string,
  message: string,
  appType: AppType
): Promise<boolean> {
  const opened = await openChatBySearch(searchBoxCoords, target)
  if (!opened) return false
  // 在会话输入框发送话术（沿用缓存输入框坐标 / 兜底公式）
  return await sendReplyAction(appType, message)
}

export type ClickPolicy = 'single' | 'double'

/**
 * 默认点击策略：单击聊天入口区域，展开联系人列表；
 * 后续由 findHandleableUnreadContact 找到目标联系人后再单击进入会话。
 */
export function defaultClickPolicy(_appType: AppType): ClickPolicy {
  return 'single'
}

/**
 * 业务原子 3：单击聊天入口区域，展开联系人列表（纯视觉路线）
 *
 * 正确流程：单击入口 → findHandleableUnreadContact 扫描列表 → clickUnreadContact 进入目标会话。
 * 旧签名 (coords, appType) 仍然支持；想显式指定策略时传第三个参数。
 */
export async function activeUnreadByClickAction(
  coordinates: [number, number],
  appType: AppType,
  clickPolicy?: ClickPolicy
): Promise<void> {
  const robot = getRobot()
  if (!robot) return

  const [centerX, centerY] = coordinates
  const policy: ClickPolicy = clickPolicy ?? defaultClickPolicy(appType)
  const isSingleClick = policy === 'single'

  console.log(`[activeUnreadByClick] ${isSingleClick ? '单击' : '双击'}红点`, {
    centerX,
    centerY,
    appType,
    policy
  })

  // 移动鼠标到红点中心（给 3px 内随机偏移，避免 VLM 定位偏差导致点空）
  const jitterX = centerX + (Math.random() - 0.5) * 6
  const jitterY = centerY + (Math.random() - 0.5) * 6
  await humanLikeMove(jitterX, jitterY)

  // 移动后的随机延迟（150-250ms）
  await randomDelayIn(150, 250)

  // 根据 policy 执行单击或双击
  robot.mouseClick('left')
  if (!isSingleClick) {
    // 双击：第二次点击，间隔 80-120ms
    await randomDelayIn(80, 120)
    robot.mouseClick('left')
  }
}

/**
 * 业务原子 4：点击联系人列表第一个未读联系人
 *
 * 参考 whatsapp-agent-demo 的 clickUnreadContact
 */
export async function clickUnreadContactAction(coordinates: [number, number]): Promise<void> {
  const robot = getRobot()
  if (!robot) return

  const [firstContactX, firstContactY] = coordinates
  console.log('[clickUnreadContact] 点击联系人', {
    firstContactX,
    firstContactY
  })

  // 移动鼠标到联系人位置（给 5px 内随机偏移）
  const jitterX = firstContactX + (Math.random() - 0.5) * 10
  const jitterY = firstContactY + (Math.random() - 0.5) * 10
  await humanLikeMove(jitterX, jitterY)
  await randomDelayIn(150, 250)

  // 点击左键
  robot.mouseClick('left')
  console.log('[clickUnreadContact] 点击完成')
  await randomDelayIn(150, 250)
}

// ── 仿人化打字：混合策略 ──
//   中文 → 剪贴板逐字粘贴（模拟真人挨个输入）
//   英文/数字 → 硬件 USB 直输（无额外延迟，速度由硬件 SetKeyInterval 控制）
//   系统模式 → 整段剪贴板粘贴（降级方案）

/** 判断字符是否为 ASCII（可直接通过硬件键盘模拟输出） */
function isAsciiChar(cp: string): boolean {
  return cp.codePointAt(0)! <= 0x7f
}

/** 将文本按 ASCII/非ASCII 分组为连续段 */
interface TextSegment {
  text: string
  /** true=ASCII（硬件直输），false=非ASCII（中文，剪贴板逐字） */
  ascii: boolean
}

function splitMixedText(text: string): TextSegment[] {
  const chars = Array.from(text) // 按码点拆分
  const segments: TextSegment[] = []
  let i = 0
  while (i < chars.length) {
    const ascii = isAsciiChar(chars[i])
    let j = i + 1
    while (j < chars.length && isAsciiChar(chars[j]) === ascii) j++
    segments.push({ text: chars.slice(i, j).join(''), ascii })
    i = j
  }
  return segments
}

export interface HumanLikeTypeOptions {
  /**
   * 输入模式：
   * - 'instant': 混合策略（默认）— 中文剪贴板逐字 + 英文硬件直输
   * - 'sequential': 纯逐字输入（已废弃，保留兼容）
   * 默认：'instant'
   */
  mode?: 'instant' | 'sequential'
  /**
   * 中文逐字粘贴间隔（毫秒），仅对中文段有效。
   * 默认 40ms，实际在 [speedMs, speedMs×1.6] 随机浮动。
   */
  speedMs?: number
}

export async function humanLikeType(
  text: string,
  options: HumanLikeTypeOptions = {}
): Promise<void> {
  const { mode = 'instant', speedMs } = options
  const sim = getInputSimulator()

  if (mode === 'sequential') {
    return humanLikeTypeSequential(text, sim, speedMs)
  }

  // ── instant 模式（混合策略）──
  if (sim.mode === 'hardware') {
    return humanLikeTypeMixed(text, speedMs)
  }

  // 系统模式：整段剪贴板粘贴（降级方案）
  clipboard.writeText(text)
  if (!isHW()) await delay(50 + Math.random() * 60)
  console.log('[humanLikeType] 粘贴输入:', text.slice(0, 30) + (text.length > 30 ? '...' : ''))
  const robot = getRobot()
  if (!robot) {
    console.warn('[humanLikeType] RobotJS 未初始化，跳过输入')
    return
  }
  if (IS_MAC) {
    robot.keyTap('v', ['command'])
  } else {
    robot.keyTap('v', ['control'])
  }
  if (!isHW()) await delay(80 + Math.random() * 100)
  console.log('[humanLikeType] 粘贴完成')
}

// ── 混合策略核心实现 ──

async function humanLikeTypeMixed(text: string, speedMs?: number): Promise<void> {
  const sim = getInputSimulator()
  const segments = splitMixedText(text)
  const robot = getRobot()
  const modKey = IS_MAC ? 'command' : 'control'
  const cnDelay = speedMs ?? 40 // 中文逐字粘贴间隔

  console.log(
    '[humanLikeType mixed]',
    text.slice(0, 30) + (text.length > 30 ? '...' : ''),
    `| ${segments.length} 段:`,
    segments.map((s) => `${s.ascii ? 'EN' : 'CN'}×${s.text.length}`).join(', ')
  )

  for (const seg of segments) {
    if (seg.ascii) {
      // 英文/数字/符号 → 硬件 USB 整段直输，速度由硬件 SetKeyInterval 控制
      await sim.typeText(seg.text)
      // 仅等待硬件完成传输的最小时间（键盘异步模式已启用）
      await delay(Math.max(seg.text.length * 2, 20))
    } else {
      // 中文 → 剪贴板逐字粘贴，模拟真人挨个输入
      const chars = Array.from(seg.text)
      for (let i = 0; i < chars.length; i++) {
        clipboard.writeText(chars[i])
        await delay(10 + Math.random() * 15)
        if (robot) {
          robot.keyTap('v', [modKey])
        }
        // 随机浮动间隔，模拟真人打字节奏
        const d = cnDelay + Math.random() * cnDelay * 0.6
        await delay(Math.round(d))
      }
    }
  }

  console.log('[humanLikeType mixed] 完成')
}

// ── 纯依次输入（sequential，保留向后兼容）──

async function humanLikeTypeSequential(
  text: string,
  sim: ReturnType<typeof getInputSimulator>,
  speedMs?: number
): Promise<void> {
  const chars = Array.from(text)
  console.log(
    '[humanLikeType sequential] 逐字输入:',
    text.slice(0, 30) + (text.length > 30 ? '...' : ''),
    `共 ${chars.length} 个码点`
  )

  if (sim.mode === 'hardware') {
    const baseDelay = speedMs ?? 30
    for (let i = 0; i < chars.length; i++) {
      await sim.typeText(chars[i])
      const d = baseDelay + Math.random() * baseDelay * 0.6
      await delay(Math.round(d))
    }
    console.log('[humanLikeType sequential] 硬件逐字输入完成')
    return
  }

  // 系统模式：分块粘贴
  const robot = getRobot()
  if (!robot) {
    console.warn('[humanLikeType sequential] RobotJS 未初始化，跳过输入')
    return
  }

  const chunkSize = 2
  const baseDelay = speedMs ?? 60
  const modKey = IS_MAC ? 'command' : 'control'

  for (let i = 0; i < chars.length; i += chunkSize) {
    const chunk = chars.slice(i, i + chunkSize).join('')
    clipboard.writeText(chunk)
    await delay(20 + Math.random() * 30)
    robot.keyTap('v', [modKey])
    const d = baseDelay + Math.random() * baseDelay * 0.6
    await delay(Math.round(d))
  }
  console.log('[humanLikeType sequential] 系统分块粘贴完成')
}

// ═══════════════════════════════════════════════════
// 添加好友流程
// ═══════════════════════════════════════════════════

export interface AddFriendSteps {
  clickPlusButton(plusCoords: [number, number]): Promise<void>
  clickMenuItem(menuCoords: [number, number]): Promise<void>
  clickSearchBox(searchCoords: [number, number]): Promise<void>
  typeSearchQuery(query: string): Promise<void>
  confirmSearch(searchBtnCoords?: [number, number]): Promise<void>
  /** 用鼠标点击窗口区域关闭可能残留的弹窗 */
  closeDialogs(): Promise<void>
}

export function createAddFriendSteps(): AddFriendSteps {
  const robot = getRobot()
  return {
    async clickPlusButton(plusCoords: [number, number]): Promise<void> {
      if (!robot) throw new Error('RobotJS 未初始化')
      console.log('[addFriend] Step 1: 点击 + 按钮', plusCoords)
      await humanLikeMove(plusCoords[0], plusCoords[1])
      await randomDelayIn(100, 180)
      robot.mouseClick('left')
      await delay(500)
    },
    async clickMenuItem(menuCoords: [number, number]): Promise<void> {
      if (!robot) throw new Error('RobotJS 未初始化')
      console.log('[addFriend] Step 2: 点击添加朋友菜单项', menuCoords)
      await humanLikeMove(menuCoords[0], menuCoords[1])
      await randomDelayIn(100, 180)
      robot.mouseClick('left')
      await delay(800)
    },
    async clickSearchBox(searchCoords: [number, number]): Promise<void> {
      if (!robot) throw new Error('RobotJS 未初始化')
      console.log('[addFriend] Step 3: 点击搜索输入框', searchCoords)
      await humanLikeMove(searchCoords[0], searchCoords[1])
      await randomDelayIn(100, 180)
      robot.mouseClick('left')
      await delay(300)
    },
    async typeSearchQuery(query: string): Promise<void> {
      if (!robot) throw new Error('RobotJS 未初始化')
      console.log('[addFriend] Step 4: 输入搜索词:', query)
      robot.keyTap('a', ['control'])
      if (!isHW()) await delay(80)
      robot.keyTap('backspace')
      if (!isHW()) await delay(120)
      await humanLikeType(query)
      if (!isHW()) await delay(400)
    },
    async confirmSearch(_searchBtnCoords?: [number, number]): Promise<void> {
      if (!robot) throw new Error('RobotJS 未初始化')
      console.log('[addFriend] Step 5: 按 Enter 触发搜索')
      robot.keyTap('enter')
      await delay(3000)
    },
    async closeDialogs(): Promise<void> {
      if (!robot) return
      console.log('[addFriend] 清理：关闭可能残留的弹窗...')
      try {
        // 优先用缓存关闭按钮坐标鼠标点击关闭，无坐标时降级 Escape 按键
        const appType: AppType = 'wechat'
        await closeWindow(appType, 'escape')
        await delay(300)
        await closeWindow(appType, 'escape')
        console.log('[addFriend] 弹窗清理完成')
      } catch (err: any) {
        console.warn('[addFriend] 弹窗清理异常:', err.message)
      }
    }
  }
}

export async function sendFriendRequestAction(
  verifyMessage?: string,
  remark?: string,
  aiClient?: AIClient | null,
  appType?: AppType,
  addBtnCoords?: [number, number]
): Promise<{ result: 'sent' | 'blocked' | 'rate_limited' | 'error' }> {
  const robot = getRobot()
  if (!robot) throw new Error('RobotJS 未初始化')

  // Step 6: 点击添加到通讯录按钮
  if (addBtnCoords) {
    console.log('[addFriend] Step 6: GhostCursor 点击添加到通讯录按钮', addBtnCoords)
    await humanLikeMove(addBtnCoords[0], addBtnCoords[1])
    await randomDelayIn(100, 200)
    robot.mouseClick('left')
  } else {
    console.log('[addFriend] Step 6: 无添加按钮坐标，跳过')
    return { result: 'error' }
  }
  await delay(1800)

  // VLM 检测对话框元素
  let verifyCoords: [number, number] | undefined
  let remarkCoords: [number, number] | undefined
  let sendBtnCoords: [number, number] | undefined

  if (aiClient && appType) {
    try {
      console.log('[addFriend] VLM 检测申请添加朋友对话框...')
      const { detectFriendRequestDialog } = await import('./vision-utils')
      const dialogResult = await detectFriendRequestDialog(aiClient, appType)
      if (dialogResult.success && dialogResult.elements) {
        verifyCoords = dialogResult.elements.verifyInputBox.coordinates
        remarkCoords = dialogResult.elements.remarkInputBox?.coordinates
        sendBtnCoords = dialogResult.elements.sendButton?.coordinates
        console.log('[addFriend] 对话框元素:', {
          verify: verifyCoords,
          remark: remarkCoords,
          send: sendBtnCoords
        })
      }
    } catch (err) {
      console.warn('[addFriend] VLM 对话框检测失败:', err)
    }
  }

  // 填写验证消息（先，验证消息在对话框上方）
  if (verifyMessage) {
    console.log('[addFriend] 准备填写验证消息:', verifyMessage)
    if (verifyCoords) {
      console.log('[addFriend] Step 7: 点击验证消息输入框', verifyCoords)
      await humanLikeMove(verifyCoords[0], verifyCoords[1])
      await randomDelayIn(100, 180)
      robot.mouseClick('left')
      if (!isHW()) await delay(300)
    }
    console.log('[addFriend] 填写验证消息:', verifyMessage)
    robot.keyTap('a', ['control'])
    if (!isHW()) await delay(80)
    robot.keyTap('backspace')
    if (!isHW()) await delay(120)
    await humanLikeType(verifyMessage)
    if (!isHW()) await delay(400)
  }

  // 填写备注（后，备注在对话框下方）
  if (remark) {
    if (remarkCoords) {
      console.log('[addFriend] Step 8: 点击备注输入框', remarkCoords)
      await humanLikeMove(remarkCoords[0], remarkCoords[1])
      await randomDelayIn(100, 180)
      robot.mouseClick('left')
      await delay(300)
    } else {
      robot.keyTap('tab')
      if (!isHW()) await delay(150)
    }
    console.log('[addFriend] 填写备注:', remark)
    robot.keyTap('a', ['control'])
    if (!isHW()) await delay(80)
    robot.keyTap('backspace')
    if (!isHW()) await delay(100)
    await humanLikeType(remark)
    if (!isHW()) await delay(400)
  }

  // 二次验证对话框输入内容
  if (aiClient && appType && (verifyMessage || remark)) {
    try {
      const { verifyDialogInputs } = await import('./vision-utils')
      const check = await verifyDialogInputs(aiClient, appType, verifyMessage, remark)
      if (verifyMessage && !check.verifyOk) {
        console.warn('[addFriend] 验证消息内容验证失败，重新输入')
        if (verifyCoords) {
          await humanLikeMove(verifyCoords[0], verifyCoords[1])
          await randomDelayIn(100, 180)
          robot.mouseClick('left')
        }
        robot.keyTap('a', ['control'])
        if (!isHW()) await delay(80)
        robot.keyTap('backspace')
        if (!isHW()) await delay(120)
        await humanLikeType(verifyMessage)
        if (!isHW()) await delay(400)
      }
      if (remark && !check.remarkOk) {
        console.warn('[addFriend] 备注内容验证失败，重新输入')
        if (remarkCoords) {
          await humanLikeMove(remarkCoords[0], remarkCoords[1])
          await randomDelayIn(100, 180)
          robot.mouseClick('left')
        }
        robot.keyTap('a', ['control'])
        if (!isHW()) await delay(80)
        robot.keyTap('backspace')
        if (!isHW()) await delay(100)
        await humanLikeType(remark)
        if (!isHW()) await delay(400)
      }
    } catch (err) {
      console.warn('[addFriend] 对话框输入验证失败，继续发送:', err)
    }
  }

  // 点击确定
  if (sendBtnCoords) {
    console.log('[addFriend] Step 9: 点击确定按钮', sendBtnCoords)
    await humanLikeMove(sendBtnCoords[0], sendBtnCoords[1])
    await randomDelayIn(100, 180)
    robot.mouseClick('left')
  }
  await delay(800)

  // 分析申请结果
  if (aiClient && appType) {
    try {
      const { analyzeAddRequestResult } = await import('./vision-utils')
      const requestResult = await analyzeAddRequestResult(aiClient, appType)
      console.log('[addFriend] 申请结果:', requestResult)
      if (requestResult === 'blocked') return { result: 'blocked' }
      if (requestResult === 'rate_limited') return { result: 'rate_limited' }
      if (requestResult === 'error') return { result: 'error' }
    } catch (err) {
      console.warn('[addFriend] 申请结果分析失败，默认视为已发送:', err)
    }
  }

  console.log('[addFriend] 发送好友请求完成')
  return { result: 'sent' }
}

/**
 * Phase 5: 切换备注前缀（默认 A-→R-，预约到店转人工；也支持反向切换用于测试）。
 * 流程：先按当前备注 "{oldPrefix}-{leadId}" 找到并打开目标联系人会话
 *      → 点击聊天窗口顶部联系人名称 → 点击右侧信息面板头像弹出资料卡
 *      → 点击资料卡「...」→ 点击「设置备注和标签」→ 读当前备注 → 改为 "{newPrefix}-{leadId}" → 保存。
 * 复用 createAddFriendSteps 的 VLM 分步定位模式 + humanLikeType 输入。
 *
 * @param appType 应用类型，默认微信，用于查找搜索框布局缓存
 */
export async function switchRemarkToHumanAction(
  leadId: string,
  aiClient: AIClient,
  oldPrefix: RemarkPrefix = 'A',
  newPrefix: RemarkPrefix = 'R',
  appType: AppType = 'wechat'
): Promise<boolean> {
  const robot = getRobot()
  if (!robot) return false

  try {
    // Step 0: 先定位目标联系人（当前会话未必是目标），按当前备注搜索并打开会话
    const searchTarget = `${oldPrefix}-${leadId}`
    console.log('[remarkSwitch] Step 0: 定位目标联系人...', searchTarget)
    const { detectUserInChatList, detectWechatLayout, verifyChatUsername } = await import(
      './vision-utils'
    )

    const scanResult = await detectUserInChatList(aiClient, searchTarget)
    if (scanResult.found && scanResult.coords) {
      console.log('[remarkSwitch] 在聊天列表中找到目标联系人，直接点击进入会话')
      await humanLikeMove(scanResult.coords[0], scanResult.coords[1])
      await randomDelayIn(100, 180)
      robot.mouseClick('left')
      await delay(800)
    } else {
      console.log('[remarkSwitch] 聊天列表中未找到，改用搜索方式')
      const layout = await detectWechatLayout(aiClient, appType)
      if (!layout.success || !layout.searchInputBox) {
        console.warn('[remarkSwitch] 未检测到搜索框，无法定位目标联系人')
        return false
      }
      const opened = await openChatBySearch(layout.searchInputBox.coordinates, searchTarget)
      if (!opened) {
        console.warn('[remarkSwitch] 搜索定位目标联系人失败')
        return false
      }
    }

    // 校验当前打开的会话确实是目标联系人，避免修改到错误的联系人备注
    const verified = await verifyChatUsername(aiClient, searchTarget)
    if (!verified) {
      console.warn('[remarkSwitch] 校验会话联系人失败，未确认为目标联系人，终止操作')
      return false
    }

    // Step 1: 点击聊天窗口顶部的联系人名称，展开右侧信息面板
    console.log('[remarkSwitch] Step 1: 点击聊天窗口顶部联系人名称...')
    const { captureActiveWindow } = await import('./screenshot-utils')
    const { getActiveWindowInfo } = await import('./window-utils')
    const { parsePoint, pointToScreenCoords } = await import('./vision-utils')

    const screenshotHeader = await captureActiveWindow()
    if (!screenshotHeader.success || !screenshotHeader.screenshotBase64) return false
    const winInfoHeader = await getActiveWindowInfo()
    if (!winInfoHeader?.bounds || !winInfoHeader?.display?.scaleFactor) return false

    const promptHeader =
      '微信聊天窗口顶部，联系人名称文字所在的位置（聊天标题栏）。用 <point>x,y</point> 返回名称文字中心坐标（0-1000归一化）。'
    const vlmHeader = await aiClient.detectVision(promptHeader, screenshotHeader.screenshotBase64)
    const headerNamePt = parsePoint(vlmHeader)
    if (!headerNamePt || (headerNamePt[0] === 0 && headerNamePt[1] === 0)) {
      console.warn('[remarkSwitch] 未检测到聊天窗口顶部联系人名称')
      return false
    }
    const headerCoords = pointToScreenCoords(
      headerNamePt,
      winInfoHeader.bounds,
      winInfoHeader.display.scaleFactor
    )
    await humanLikeMove(headerCoords[0], headerCoords[1])
    await randomDelayIn(100, 180)
    robot.mouseClick('left')
    await delay(1000)

    // Step 2: 点击右侧信息面板中的联系人头像，弹出联系人资料卡
    console.log('[remarkSwitch] Step 2: 点击右侧联系人头像...')
    const screenshot1 = await captureActiveWindow()
    if (!screenshot1.success || !screenshot1.screenshotBase64) return false
    const winInfo1 = await getActiveWindowInfo()
    if (!winInfo1?.bounds || !winInfo1?.display?.scaleFactor) return false

    const prompt1 =
      '微信聊天窗口右侧信息面板（会话详情栏）中，顶部联系人头像的位置。用 <point>x,y</point> 返回头像中心坐标（0-1000归一化）。'
    const vlm1 = await aiClient.detectVision(prompt1, screenshot1.screenshotBase64)
    const avatarPt = parsePoint(vlm1)
    if (!avatarPt || (avatarPt[0] === 0 && avatarPt[1] === 0)) {
      console.warn('[remarkSwitch] 未检测到右侧联系人头像')
      return false
    }
    const avatarCoords = pointToScreenCoords(
      avatarPt,
      winInfo1.bounds,
      winInfo1.display.scaleFactor
    )
    await humanLikeMove(avatarCoords[0], avatarCoords[1])
    await randomDelayIn(100, 180)
    robot.mouseClick('left')
    await delay(1000)

    // Step 3: 点击弹出的联系人资料卡右上角「...」更多按钮
    console.log('[remarkSwitch] Step 3: 点击资料卡「...」更多按钮...')
    const screenshot2 = await captureActiveWindow()
    if (!screenshot2.success || !screenshot2.screenshotBase64) return false
    const winInfo2 = await getActiveWindowInfo()
    if (!winInfo2?.bounds || !winInfo2?.display?.scaleFactor) return false

    const prompt2 =
      '弹出的联系人资料卡右上角「...」更多选项按钮的位置。用 <point>x,y</point> 返回其中心坐标（0-1000归一化）。'
    const vlm2 = await aiClient.detectVision(prompt2, screenshot2.screenshotBase64)
    const moreBtnPt = parsePoint(vlm2)
    if (!moreBtnPt || (moreBtnPt[0] === 0 && moreBtnPt[1] === 0)) {
      console.warn('[remarkSwitch] 未检测到资料卡「...」按钮')
      return false
    }
    const moreBtnCoords = pointToScreenCoords(
      moreBtnPt,
      winInfo2.bounds,
      winInfo2.display.scaleFactor
    )
    await humanLikeMove(moreBtnCoords[0], moreBtnCoords[1])
    await randomDelayIn(100, 180)
    robot.mouseClick('left')
    await delay(600)

    // Step 4: 在弹出菜单中点击「设置备注和标签」
    console.log('[remarkSwitch] Step 4: 查找设置备注和标签菜单项...')
    const screenshot3 = await captureActiveWindow()
    if (!screenshot3.success || !screenshot3.screenshotBase64) return false
    const winInfo3 = await getActiveWindowInfo()
    if (!winInfo3?.bounds || !winInfo3?.display?.scaleFactor) return false

    const prompt3 =
      '弹出菜单中「设置备注和标签」选项的位置。用 <point>x,y</point> 返回其中心坐标（0-1000归一化）。如果找不到返回 <point>0,0</point>。'
    const vlm3 = await aiClient.detectVision(prompt3, screenshot3.screenshotBase64)
    const remarkMenuPt = parsePoint(vlm3)
    if (!remarkMenuPt || (remarkMenuPt[0] === 0 && remarkMenuPt[1] === 0)) {
      console.warn('[remarkSwitch] 未找到设置备注和标签')
      return false
    }
    const menuCoords = pointToScreenCoords(
      remarkMenuPt,
      winInfo3.bounds,
      winInfo3.display.scaleFactor
    )
    await humanLikeMove(menuCoords[0], menuCoords[1])
    await randomDelayIn(100, 180)
    robot.mouseClick('left')
    await delay(1000)

    // Step 5: 在「设置备注和标签」窗口读取并修改备注名
    console.log('[remarkSwitch] Step 5: 读取并修改备注...')
    const screenshot4 = await captureActiveWindow()
    if (!screenshot4.success || !screenshot4.screenshotBase64) return false

    const prompt4 = [
      '你是一个微信桌面端分析专家。',
      '当前是微信「设置备注和标签」弹窗。',
      '',
      '## 任务',
      '1. 找到「备注名」输入框（通常已有文字），用 <bbox>x1,y1,x2,y2</bbox> 框选它',
      '2. 用 <point>x,y</point> 返回「完成」按钮坐标',
      '',
      '按 bbox, point 顺序输出。'
    ].join('\\n')
    const vlm4 = await aiClient.detectVision(prompt4, screenshot4.screenshotBase64)
    const { parseBBoxes, parsePoints } = await import('./vision-utils')
    const bboxes = parseBBoxes(vlm4)
    const pts = parsePoints(vlm4)
    if (bboxes.length === 0) {
      console.warn('[remarkSwitch] 未检测到备注名输入框')
      return false
    }
    const winInfo4 = await getActiveWindowInfo()
    if (!winInfo4?.bounds || !winInfo4?.display?.scaleFactor) return false
    const { bboxToScreenCoords } = await import('./vision-utils')
    const remarkBoxCoords = bboxToScreenCoords(
      bboxes[0],
      winInfo4.bounds,
      winInfo4.display.scaleFactor
    )

    // 点击备注名输入框 → 全选清空 → 输入新备注 R-{leadId}
    await humanLikeMove(remarkBoxCoords[0], remarkBoxCoords[1])
    await randomDelayIn(100, 180)
    robot.mouseClick('left')
    await delay(300)
    robot.keyTap('a', ['control'])
    await delay(80)
    robot.keyTap('backspace')
    await delay(100)
    const newRemark = `${newPrefix}-${leadId}`
    await humanLikeType(newRemark)
    await delay(400)

    // Step 6: 保存（点击完成按钮）
    if (pts.length > 0) {
      const savePt = pts[pts.length - 1]
      if (!(savePt[0] === 0 && savePt[1] === 0)) {
        const saveCoords = pointToScreenCoords(
          savePt,
          winInfo4.bounds,
          winInfo4.display.scaleFactor
        )
        await humanLikeMove(saveCoords[0], saveCoords[1])
        await randomDelayIn(100, 180)
        robot.mouseClick('left')
        await delay(1200)
      }
    } else {
      // 没有检测到完成按钮，跳过
      console.log('[remarkSwitch] 未检测到完成按钮')
    }

    // Step 7: 点击聊天窗口顶部联系人名称（复用 Step 1 坐标），关闭所有浮层窗口回到聊天窗口
    await humanLikeMove(headerCoords[0], headerCoords[1])
    await randomDelayIn(100, 180)
    robot.mouseClick('left')
    await delay(300)

    console.log(`[remarkSwitch] 备注切换完成: ${oldPrefix}-→${newPrefix}-`, leadId)
    return true
  } catch (e: any) {
    console.error('[remarkSwitch] 切换异常:', e?.message || e)
    return false
  }
}
