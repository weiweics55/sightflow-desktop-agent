// src/core/rpa/input-simulator.ts
// InputSimulator — 统一输入模拟层
//
// 参照 C# 版 (WuyaHkmProvider + InputSimulator facade) 完整实现：
// 1. IInputSimulator 统一接口
// 2. HardwareProvider — 无涯键鼠 USB 硬件 (wyhkm.dll)
// 3. SystemProvider — RobotJS 系统级输入（降级方案）
// 4. InputSimulator facade — 硬件优先，自动降级到系统接口
//
// 优先级: USB 硬件 > RobotJS
// 反检测能力: 硬件芯片级 HID 模拟 > 系统 API > 无

import { delay, randomDelayIn, getRobot } from './util'

// ==================== 输入模拟模式 ====================

export type InputSimulationMode = 'hardware' | 'system' | 'disabled'

// ==================== 键盘修饰键 ====================

export interface KeyModifier {
  ctrl?: boolean
  alt?: boolean
  shift?: boolean
  win?: boolean
}

// ==================== IInputSimulator 统一接口 ====================

export interface IInputSimulator {
  /** 当前模式 */
  readonly mode: InputSimulationMode

  /** 是否已初始化 */
  readonly isInitialized: boolean

  /** 初始化 Provider */
  initAsync(): Promise<void>

  /** 移动鼠标到屏幕绝对坐标 */
  moveMouseTo(screenX: number, screenY: number): Promise<void>

  /** 左键单击 */
  leftClick(): Promise<void>

  /** 左键双击 */
  leftDoubleClick(): Promise<void>

  /** 右键单击 */
  rightClick(): Promise<void>

  /** 键盘输入文本 */
  typeText(text: string): Promise<void>

  /** 组合键 (如 Ctrl+V) */
  keyCombination(modifier: KeyModifier, key: string): Promise<void>

  /** 按 Enter */
  pressEnter(): Promise<void>

  /** 按下指定键（如 'escape', 'f4'） */
  pressKey(key: string): Promise<void>

  /** 随机延迟 */
  randomDelayAsync(minMs?: number, maxMs?: number): Promise<void>

  /** 释放资源 */
  dispose(): void
}

// ==================== HardwareProvider (无涯键鼠 USB 硬件) ====================

let nativeHkm: any = null

function tryLoadNativeHkm(): boolean {
  if (nativeHkm) return true

  // 方案 1: 检查是否有预编译的 Node addon
  try {
    nativeHkm = require('../../resources/wyhkm-addon')
    console.log('[HardwareProvider] 已加载 wyhkm 原生绑定')
    return true
  } catch {
    // 方案 1 不可用，继续方案 2
  }

  // 方案 2: 尝试 koffi (跨平台 FFI)
  let koffi: any
  try {
    koffi = require('koffi')
  } catch {
    console.warn(
      '[HardwareProvider] koffi 未安装，无法加载 wyhkm.dll。请执行: npm install koffi'
    )
    return false
  }

  const dllPath = findWyhkmDll()
  if (!dllPath) {
    console.warn('[HardwareProvider] wyhkm.dll 未找到，请确认 resources/wyhkm.dll 存在')
    return false
  }

  try {
    const lib = koffi.load(dllPath)
    nativeHkm = {
      // Windows BOOL = signed 32-bit int（koffi 无 bool32，用 int）
      searchDevice: lib.func('HKMSearchDevice', 'uint32', ['uint32', 'uint32', 'uint32']),
      open: lib.func('HKMOpen', 'void*', ['uint32', 'uint32']),
      close: lib.func('HKMClose', 'int', ['void*']),
      isOpen: lib.func('HKMIsOpen', 'int', ['void*', 'uint32']),
      moveTo: lib.func('HKMMoveTo', 'int', ['void*', 'int', 'int']),
      leftClick: lib.func('HKMLeftClick', 'int', ['void*']),
      leftDoubleClick: lib.func('HKMLeftDoubleClick', 'int', ['void*']),
      rightClick: lib.func('HKMRightClick', 'int', ['void*']),
      leftDown: lib.func('HKMLeftDown', 'int', ['void*']),
      leftUp: lib.func('HKMLeftUp', 'int', ['void*']),
      keyPress: lib.func('HKMKeyPress', 'int', ['void*', 'str16']),
      keyDown: lib.func('HKMKeyDown', 'int', ['void*', 'str16']),
      keyUp: lib.func('HKMKeyUp', 'int', ['void*', 'str16']),
      outputString: lib.func('HKMOutputString', 'int', ['void*', 'str16']),
      // HKMSetMode(lpDev, property, mode) — 3 参数
      setMode: lib.func('HKMSetMode', 'int', ['void*', 'uint32', 'uint32']),
      releaseKeyboard: lib.func('HKMReleaseKeyboard', 'int', ['void*']),
      releaseMouse: lib.func('HKMReleaseMouse', 'int', ['void*']),
      setAbsMouseScrnRes: lib.func('HKMSetAbsMouseScrnRes', 'int', ['void*', 'int', 'int']),
      setMousePosMaxOffset: lib.func('HKMSetMousePosMaxOffset', 'int', ['void*', 'uint32']),
      setKeyInterval: lib.func('HKMSetKeyInterval', 'int', ['void*', 'uint32', 'uint32']),
      setMouseInterval: lib.func('HKMSetMouseInterval', 'int', ['void*', 'uint32', 'uint32']),
      setMouseSpeed: lib.func('HKMSetMouseSpeed', 'int', ['void*', 'uint32']),
      delayRnd: lib.func('HKMDelayRnd', 'int', ['void*', 'uint32', 'uint32']),
      getVersion: lib.func('HKMGetVersion', 'uint32', []),
      getError: lib.func('HKMGetError', 'uint32', ['void*'])
    }
    console.log('[HardwareProvider] 已通过 koffi 加载 wyhkm.dll')
    return true
  } catch (e: any) {
    console.warn(
      '[HardwareProvider] koffi 加载 wyhkm.dll 失败:',
      e?.message || e
    )
    return false
  }
}

function findWyhkmDll(): string | null {
  const fs = require('fs')
  const path = require('path')

  // 搜索顺序: 项目 resources > 系统目录 > PATH
  const searchPaths = [
    path.join(__dirname, '../../resources/wyhkm.dll'),
    path.join(process.cwd(), 'resources/wyhkm.dll'),
    'C:\\Windows\\System32\\wyhkm.dll',
    'wyhkm.dll'
  ]

  for (const p of searchPaths) {
    if (fs.existsSync(p)) return p
  }
  return null
}

class HardwareProvider implements IInputSimulator {
  readonly mode: InputSimulationMode = 'hardware'
  private _isInitialized = false
  private hkmData: any = null

  get isInitialized(): boolean {
    return this._isInitialized
  }

  async initAsync(): Promise<void> {
    if (this._isInitialized) return

    if (!tryLoadNativeHkm()) {
      // 具体原因已在 tryLoadNativeHkm 中输出（koffi 未安装 / wyhkm.dll 未找到 / 加载失败）
      console.warn('[HardwareProvider] 硬件模式不可用，将降级为系统模拟')
      return
    }

    try {
      const HDT_KM = 1
      const HDT_ALL = 0
      const WildcardVidPid = 0x10000
      const DPIM_DISABLE = 3
      const DPIM_CURRENT = 4

      // 1. 搜索设备
      let deviceId = nativeHkm.searchDevice(WildcardVidPid, WildcardVidPid, HDT_KM)
      if (deviceId === 0xffffffff) {
        deviceId = nativeHkm.searchDevice(WildcardVidPid, WildcardVidPid, HDT_ALL)
      }
      if (deviceId === 0xffffffff) {
        console.warn('[HardwareProvider] 无涯键鼠盒子未检测到')
        return
      }

      // 2. 打开设备
      this.hkmData = nativeHkm.open(deviceId, DPIM_DISABLE)
      if (!this.hkmData) {
        this.hkmData = nativeHkm.open(deviceId, DPIM_CURRENT)
      }
      if (!this.hkmData) {
        console.warn('[HardwareProvider] 设备打开失败')
        return
      }

      // 3. 配置输出字符串模式 — 混合策略专用
      //    HKMSetMode(lpDev, property, mode)
      //
      //    property=4: 输出字符串编码
      //      mode 0 = ANSI (默认，中文乱码)
      //      mode 1 = UNICODE 键盘模拟 ✅ 用于 ASCII 字符直输
      //      mode 3 = UNICODE+手动模拟 (更快但更易受输入法干扰)
      //      mode 4 = 剪贴板粘贴 (会改写剪贴板，与 JS 逐字中文粘贴冲突！)
      //
      //    策略：优先 mode=1(UNICODE) → mode=3(UNICODE手动)
      //    中文由 JS 层剪贴板逐字粘贴处理，不走硬件 OutputString
      const STRING_ENCODING_PROP = 4
      const preferredModes = [1, 3] // UNICODE键盘 > UNICODE手动
      let setModeOk = false
      for (const m of preferredModes) {
        setModeOk = nativeHkm.setMode(this.hkmData, STRING_ENCODING_PROP, m)
        if (setModeOk) {
          const modeNames: Record<number, string> = {
            1: 'UNICODE键盘模拟',
            3: 'UNICODE手动模拟'
          }
          console.log(`[HardwareProvider] SetMode(4,${m})=OK → ${modeNames[m] || m}`)
          break
        }
        console.log(`[HardwareProvider] SetMode(4,${m})=FAIL, 尝试下一个...`)
      }
      if (!setModeOk) {
        console.warn('[HardwareProvider] ⚠️ SetMode 失败，ASCII 字符输出可能异常')
      }

      // 3b. 键盘异步模式：不等硬件完成就返回，大幅提升速度
      //     property=5: 键盘鼠标同步方式
      //       mode 1 = 键盘异步（不等键盘动作完成直接返回）
      const SYNC_MODE_PROP = 5
      const KEYBOARD_ASYNC = 1
      nativeHkm.setMode(this.hkmData, SYNC_MODE_PROP, KEYBOARD_ASYNC)
      console.log('[HardwareProvider] 键盘异步模式已启用（加速）')

      // 4. 配置反检测参数
      nativeHkm.setAbsMouseScrnRes(this.hkmData, 1920, 1080)
      nativeHkm.setMousePosMaxOffset(this.hkmData, 3)
      nativeHkm.setKeyInterval(this.hkmData, 100, 150)
      nativeHkm.setMouseInterval(this.hkmData, 90, 130)
      nativeHkm.setMouseSpeed(this.hkmData, 30)

      const version = nativeHkm.getVersion()
      this._isInitialized = true
      console.log(`[HardwareProvider] 无涯键鼠盒子初始化成功, firmware=v${version}`)
    } catch (err: any) {
      console.error('[HardwareProvider] 初始化失败:', err.message)
    }
  }

  async moveMouseTo(screenX: number, screenY: number): Promise<void> {
    if (this._isInitialized && nativeHkm) nativeHkm.moveTo(this.hkmData, screenX, screenY)
  }

  async leftClick(): Promise<void> {
    if (this._isInitialized && nativeHkm) nativeHkm.leftClick(this.hkmData)
  }

  async leftDoubleClick(): Promise<void> {
    if (this._isInitialized && nativeHkm) nativeHkm.leftDoubleClick(this.hkmData)
  }

  async rightClick(): Promise<void> {
    if (this._isInitialized && nativeHkm) nativeHkm.rightClick(this.hkmData)
  }

  async typeText(text: string): Promise<void> {
    if (this._isInitialized && nativeHkm) nativeHkm.outputString(this.hkmData, text)
  }

  /**
   * 测试 Property=4 的所有 SetMode 组合（0-4），
   * 每次输出带模式编号的测试字符串，方便在微信窗口中观察效果。
   * 返回每个模式的 API 调用结果。
   */
  async testOutputModes(testText: string): Promise<
    { mode: number; name: string; setModeOk: boolean; outputOk: boolean; error?: string }[]
  > {
    if (!this._isInitialized || !nativeHkm || !this.hkmData) {
      return [{ mode: -1, name: '硬件未初始化', setModeOk: false, outputOk: false, error: 'HardwareProvider 未初始化' }]
    }

    const PROP = 4
    const modeNames: Record<number, string> = {
      0: 'ANSI (默认)',
      1: 'UNICODE 键盘模拟',
      2: 'ANSI 手动模拟',
      3: 'UNICODE 手动模拟',
      4: '剪贴板粘贴'
    }

    const results: { mode: number; name: string; setModeOk: boolean; outputOk: boolean; error?: string }[] = []

    for (let mode = 0; mode <= 4; mode++) {
      const name = modeNames[mode] || `未知模式${mode}`
      try {
        const setOk = nativeHkm.setMode(this.hkmData, PROP, mode)
        const label = `[Mode ${mode}] ${name}`
        const outText = `${label}: ${testText}`
        const outOk = nativeHkm.outputString(this.hkmData, outText)
        results.push({ mode, name, setModeOk: !!setOk, outputOk: !!outOk })
        console.log(`[HardwareProvider test] ${label} | SetMode=${setOk} OutputString=${outOk}`)
        // 模式间等待 1.5 秒，方便观察
        await delay(1500)
      } catch (err: any) {
        results.push({ mode, name, setModeOk: false, outputOk: false, error: err?.message || String(err) })
      }
    }

    // 恢复首选模式 mode=4
    nativeHkm.setMode(this.hkmData, PROP, 4)
    return results
  }

  async keyCombination(modifier: KeyModifier, key: string): Promise<void> {
    if (!this._isInitialized || !nativeHkm) return
    if (modifier.ctrl) nativeHkm.keyDown(this.hkmData, 'LCTRL')
    if (modifier.alt) nativeHkm.keyDown(this.hkmData, 'LALT')
    if (modifier.shift) nativeHkm.keyDown(this.hkmData, 'LSHIFT')

    nativeHkm.keyPress(this.hkmData, key.toUpperCase())

    if (modifier.shift) nativeHkm.keyUp(this.hkmData, 'LSHIFT')
    if (modifier.alt) nativeHkm.keyUp(this.hkmData, 'LALT')
    if (modifier.ctrl) nativeHkm.keyUp(this.hkmData, 'LCTRL')
  }

  async pressEnter(): Promise<void> {
    if (this._isInitialized && nativeHkm) nativeHkm.keyPress(this.hkmData, 'ENTER')
  }

  async pressKey(key: string): Promise<void> {
    if (this._isInitialized && nativeHkm) nativeHkm.keyPress(this.hkmData, key.toUpperCase())
  }

  async randomDelayAsync(minMs = 200, maxMs = 800): Promise<void> {
    if (this._isInitialized && nativeHkm) {
      nativeHkm.delayRnd(this.hkmData, minMs, maxMs)
    } else {
      await randomDelayIn(minMs, maxMs)
    }
  }

  dispose(): void {
    if (this.hkmData && nativeHkm) {
      nativeHkm.releaseKeyboard(this.hkmData)
      nativeHkm.releaseMouse(this.hkmData)
      nativeHkm.close(this.hkmData)
      this.hkmData = null
    }
    this._isInitialized = false
  }
}

// ==================== SystemProvider (RobotJS 降级方案) ====================

class SystemProvider implements IInputSimulator {
  readonly mode: InputSimulationMode = 'system'
  private robot: any

  get isInitialized(): boolean {
    this.robot = getRobot()
    return !!this.robot
  }

  async initAsync(): Promise<void> {
    this.robot = getRobot()
    if (!this.robot) console.warn('[SystemProvider] RobotJS 不可用')
  }

  async moveMouseTo(screenX: number, screenY: number): Promise<void> {
    this.robot?.moveMouse(Math.round(screenX), Math.round(screenY))
  }

  async leftClick(): Promise<void> {
    this.robot?.mouseClick('left')
  }

  async leftDoubleClick(): Promise<void> {
    this.robot?.mouseClick('left')
    await delay(40 + Math.random() * 30)
    this.robot?.mouseClick('left')
  }

  async rightClick(): Promise<void> {
    this.robot?.mouseClick('right')
  }

  async typeText(text: string): Promise<void> {
    if (!this.robot) return
    // RobotJS keyTap 仅支持 ASCII 键名，不支持中文等 Unicode 字符。
    // 对纯 ASCII 文本可用 keyTap 逐字输入；含非 ASCII 字符时降级为剪贴板粘贴。
    const isAsciiOnly = /^[\x00-\x7F]*$/.test(text)
    if (isAsciiOnly) {
      for (const char of text) {
        this.robot.keyTap(char)
        await delay(30 + Math.random() * 50)
      }
      return
    }
    // 非 ASCII（中文等）：使用剪贴板粘贴
    const { clipboard } = require('electron')
    clipboard.writeText(text)
    await delay(40 + Math.random() * 50)
    if (process.platform === 'darwin') {
      this.robot.keyTap('v', ['command'])
    } else {
      this.robot.keyTap('v', ['control'])
    }
    await delay(60 + Math.random() * 80)
  }

  async keyCombination(modifier: KeyModifier, key: string): Promise<void> {
    if (!this.robot) return
    const mods: string[] = []
    if (modifier.ctrl) mods.push('control')
    if (modifier.alt) mods.push('alt')
    if (modifier.shift) mods.push('shift')
    // RobotJS keyTap with modifiers
    if (mods.length > 0) {
      // Fallback: simulate with keyToggle
      mods.forEach((m) => this.robot.keyToggle(m, 'down'))
      await delay(30)
      this.robot.keyTap(key)
      await delay(30)
      mods.reverse().forEach((m) => this.robot.keyToggle(m, 'up'))
    } else {
      this.robot.keyTap(key)
    }
  }

  async pressEnter(): Promise<void> {
    this.robot?.keyTap('enter')
  }

  async pressKey(key: string): Promise<void> {
    this.robot?.keyTap(key.toLowerCase())
  }

  async randomDelayAsync(minMs = 200, maxMs = 800): Promise<void> {
    await randomDelayIn(minMs, maxMs)
  }

  dispose(): void {
    // RobotJS 无需显式释放
  }
}

// ==================== InputSimulator Facade (硬件优先 + 自动降级) ====================

export class InputSimulator implements IInputSimulator {
  private provider: IInputSimulator
  private hardwareProvider: HardwareProvider
  private systemProvider: SystemProvider
  private _mode: InputSimulationMode = 'system'

  constructor() {
    this.hardwareProvider = new HardwareProvider()
    this.systemProvider = new SystemProvider()
    this.provider = this.systemProvider
  }

  get mode(): InputSimulationMode {
    return this._mode
  }
  get isInitialized(): boolean {
    return this.provider.isInitialized
  }

  /**
   * 初始化——优先尝试硬件，失败自动降级到系统接口
   */
  async initAsync(): Promise<void> {
    // 1. 尝试硬件初始化
    console.log('[InputSimulator] 尝试初始化 USB 硬件...')
    await this.hardwareProvider.initAsync()

    if (this.hardwareProvider.isInitialized) {
      this.provider = this.hardwareProvider
      this._mode = 'hardware'
      console.log('[InputSimulator] ✅ 使用硬件模式 (无涯键鼠盒子)')
      return
    }

    // 2. 降级到系统接口
    console.log('[InputSimulator] ⚠️  硬件不可用，降级到系统接口 (RobotJS)')
    await this.systemProvider.initAsync()
    this.provider = this.systemProvider
    this._mode = 'system'
  }

  /**
   * 强制切换到指定模式
   */
  async setModeAsync(preferred: InputSimulationMode): Promise<void> {
    const previous = this.provider

    if (preferred === 'hardware') {
      await this.hardwareProvider.initAsync()
      if (this.hardwareProvider.isInitialized) {
        this.provider = this.hardwareProvider
        this._mode = 'hardware'
      }
    } else {
      await this.systemProvider.initAsync()
      this.provider = this.systemProvider
      this._mode = 'system'
    }

    previous.dispose()
  }

  /** 检测硬件 USB 是否物理连接 */
  static isHardwareAvailable(): boolean {
    return findWyhkmDll() !== null && tryLoadNativeHkm()
  }

  // ==================== 委托方法 ====================

  async moveMouseTo(screenX: number, screenY: number): Promise<void> {
    await this.provider.moveMouseTo(screenX, screenY)
  }

  async leftClick(): Promise<void> {
    await this.provider.leftClick()
  }

  async leftDoubleClick(): Promise<void> {
    await this.provider.leftDoubleClick()
  }

  async rightClick(): Promise<void> {
    await this.provider.rightClick()
  }

  async typeText(text: string): Promise<void> {
    await this.provider.typeText(text)
  }

  /**
   * 测试 Property=4 的 SetMode 模式 0~4，在每个模式下输出带编号的测试字符串。
   * 仅硬件模式可用；系统模式返回错误提示。
   */
  async testOutputModes(testText: string): Promise<
    { mode: number; name: string; setModeOk: boolean; outputOk: boolean; error?: string }[]
  > {
    if (this._mode !== 'hardware') {
      return [{ mode: -1, name: '系统模式', setModeOk: false, outputOk: false, error: '当前为系统模式(RobotJS)，SetMode 测试仅支持硬件模式' }]
    }
    return this.hardwareProvider.testOutputModes(testText)
  }

  async keyCombination(modifier: KeyModifier, key: string): Promise<void> {
    await this.provider.keyCombination(modifier, key)
  }

  async pressEnter(): Promise<void> {
    await this.provider.pressEnter()
  }

  async pressKey(key: string): Promise<void> {
    await this.provider.pressKey(key)
  }

  async randomDelayAsync(minMs = 200, maxMs = 800): Promise<void> {
    await this.provider.randomDelayAsync(minMs, maxMs)
  }

  dispose(): void {
    this.provider.dispose()
  }
}

// ==================== 全局单例 ====================

let simulatorInstance: InputSimulator | null = null

export function getInputSimulator(): InputSimulator {
  if (!simulatorInstance) {
    simulatorInstance = new InputSimulator()
  }
  return simulatorInstance
}
