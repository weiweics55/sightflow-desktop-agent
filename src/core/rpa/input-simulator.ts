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

  /** 随机延迟 */
  randomDelayAsync(minMs?: number, maxMs?: number): Promise<void>

  /** 释放资源 */
  dispose(): void
}

// ==================== HardwareProvider (无涯键鼠 USB 硬件) ====================

let nativeHkm: any = null

function tryLoadNativeHkm(): boolean {
  if (nativeHkm) return true

  // 尝试加载 wyhkm.dll 的 Node.js 原生绑定
  // 如果项目有提供预编译的 wyhkm-addon，在此加载
  try {
    // 方案 1: 检查是否有预编译的 Node addon
    nativeHkm = require('../../resources/wyhkm-addon')
    console.log('[HardwareProvider] 已加载 wyhkm 原生绑定')
    return true
  } catch {
    // 方案 2: 尝试 koffi (跨平台 FFI，预编译二进制)
    try {
      const koffi = require('koffi')
      const dllPath = findWyhkmDll()
      if (!dllPath) return false

      const lib = koffi.load(dllPath)
      nativeHkm = {
        searchDevice: lib.func('HKMSearchDevice', 'uint32', ['uint32', 'uint32', 'uint32']),
        open: lib.func('HKMOpen', 'void*', ['uint32', 'uint32']),
        close: lib.func('HKMClose', 'bool', ['void*']),
        isOpen: lib.func('HKMIsOpen', 'bool', ['void*', 'uint32']),
        moveTo: lib.func('HKMMoveTo', 'bool', ['void*', 'int', 'int']),
        leftClick: lib.func('HKMLeftClick', 'bool', ['void*']),
        leftDoubleClick: lib.func('HKMLeftDoubleClick', 'bool', ['void*']),
        rightClick: lib.func('HKMRightClick', 'bool', ['void*']),
        leftDown: lib.func('HKMLeftDown', 'bool', ['void*']),
        leftUp: lib.func('HKMLeftUp', 'bool', ['void*']),
        keyPress: lib.func('HKMKeyPress', 'bool', ['void*', 'str16']),
        keyDown: lib.func('HKMKeyDown', 'bool', ['void*', 'str16']),
        keyUp: lib.func('HKMKeyUp', 'bool', ['void*', 'str16']),
        outputString: lib.func('HKMOutputString', 'bool', ['void*', 'str16']),
        releaseKeyboard: lib.func('HKMReleaseKeyboard', 'bool', ['void*']),
        releaseMouse: lib.func('HKMReleaseMouse', 'bool', ['void*']),
        setAbsMouseScrnRes: lib.func('HKMSetAbsMouseScrnRes', 'bool', ['void*', 'int', 'int']),
        setMousePosMaxOffset: lib.func('HKMSetMousePosMaxOffset', 'bool', ['void*', 'uint32']),
        setKeyInterval: lib.func('HKMSetKeyInterval', 'bool', ['void*', 'uint32', 'uint32']),
        setMouseInterval: lib.func('HKMSetMouseInterval', 'bool', ['void*', 'uint32', 'uint32']),
        setMouseSpeed: lib.func('HKMSetMouseSpeed', 'bool', ['void*', 'uint32']),
        delayRnd: lib.func('HKMDelayRnd', 'bool', ['void*', 'uint32', 'uint32']),
        getVersion: lib.func('HKMGetVersion', 'uint32', []),
        getError: lib.func('HKMGetError', 'uint32', ['void*'])
      }
      console.log('[HardwareProvider] 已通过 koffi 加载 wyhkm.dll')
      return true
    } catch {
      return false
    }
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
      console.warn('[HardwareProvider] wyhkm.dll 未找到或 FFI 不可用，硬件模式不可用')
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

      // 3. 配置反检测参数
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
    for (const char of text) {
      this.robot.keyTap(char)
      await delay(30 + Math.random() * 50)
    }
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

  async keyCombination(modifier: KeyModifier, key: string): Promise<void> {
    await this.provider.keyCombination(modifier, key)
  }

  async pressEnter(): Promise<void> {
    await this.provider.pressEnter()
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
