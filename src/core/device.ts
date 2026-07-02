// src/core/device.ts
// Business Atomic Device — 业务原子驱动层
//
// 当前主路径里，这个接口由 ChannelSession 依赖，用于统一访问宿主应用的感知与动作能力。
// 旧的 hook-based 编排已移除，宿主编排只保留 Runtime / Channel / Provider 这条主线。
//
// 当前实现：
// - `RPADevice` 用 VLM 测量 LayoutCache。
// - `BoxSelectDevice` 用用户框选结果测量 LayoutCache。
// 两条路径后续都通过 LayoutCache 消费位置。

import { AppType } from './rpa/types'
import { BBox } from './rpa/vision-utils'
import { RemarkPrefix } from './linghu/remark'
import { WechatStatus } from './ai-client'

export interface DesktopDevice {
  // ── 配置 ──
  setAppType(appType: AppType): void
  setApiKey(apiKey: string): void

  // ── 生命周期 ──
  // session 启停时由 GenericChannelSession 调用，给设备机会做缓存初始化 / 清理。
  // 默认实现可为 no-op；设备在 onSessionStop 里清掉布局和 baseline。
  onSessionStart?(): Promise<void> | void
  onSessionStop?(): Promise<void> | void

  // ── 感知层 ──

  /**
   * 启动时一次性布局测量。
   * VLM / box-select 都产出统一 LayoutCache，后续截图、diff、发送只消费 LayoutCache。
   */
  measureLayout(): Promise<{ success: boolean; error?: string }>

  /** 全窗口截图 → base64 */
  screenshot(): Promise<string>

  /**
   * Step 1 粗检测：聊天入口是否有红点？
   * 内部流程: 定位 chatEntranceArea / contactList → 局部 crop → 红点像素扫描。
   * 缺少未读切换位置时返回无未读，session 会回到 chatMain diff 轮询。
   */
  hasUnreadMessage(): Promise<{
    hasUnread: boolean
    chatEntranceArea?: { bbox: BBox; coordinates: [number, number] }
  }>

  /**
   * Step 2 细检测：第一个联系人头像是否有红点？
   * 内部流程: 定位 firstContact → 局部 crop → 红点扫描 + 边缘分析 + 自适应重试
   */
  isChatContactUnread(): Promise<{
    isUnread: boolean
    firstContactCoords?: [number, number]
  }>

  /**
   * 清除未读区域的坐标缓存（chatEntranceArea + firstContact）。
   * 清除未读区域缓存。
   */
  clearUnreadCache(): void

  // ── chatMainArea Diff 检测 ──

  /**
   * 保存当前 chatMainArea 截图作为 diff baseline
   * 在 channel 消费完 reply / skip 后调用
   */
  setChatBaseline(): Promise<boolean>

  /**
   * 检查 chatMainArea 是否有变化（和 baseline 对比）
   * 发现变化说明当前对话有新消息进来
   */
  hasChatAreaChanged(): Promise<{ hasDiff: boolean; hasBaseline: boolean }>

  /**
   * 清除 diff baseline
   */
  clearChatBaseline(): void

  // ── 动作层 ──

  /** 发送消息（clipboard paste + enter） */
  sendMessage(text: string): Promise<void>

  /**
   * 点击红点区域激活未读消息（视觉路线）
   * 微信场景双击，其他场景单击（具体由设备根据 appType 决定）
   */
  activeUnreadByClick(coordinates: [number, number]): Promise<void>

  /**
   * 点击联系人列表中的第一个联系人
   */
  clickUnreadContact(coordinates: [number, number]): Promise<void>

  /** 点击指定坐标 */
  clickAt(x: number, y: number): Promise<void>

  // ── 任务动作（可选，仅 RPADevice 实现） ──

  /**
   * 加好友：搜索微信号/手机号 → 添加到通讯录 → 填写验证/备注 → 发送申请。
   * 仅 RPADevice 实现；BoxSelectDevice 不支持。
   */
  addFriend?(
    searchQuery: string,
    verifyMessage?: string,
    remark?: string
  ): Promise<{ success: boolean; error?: string; outcome?: string }>

  /**
   * 主动咨询：在主界面搜索目标用户 → 进入会话 → 发送话术。
   * 与 sendMessage（仅当前会话发送）不同，这里会先定位目标用户。
   * 仅 RPADevice 实现。
   */
  sendMessageToTarget?(
    target: string,
    message: string
  ): Promise<{ success: boolean; error?: string }>

  /**
   * 检查窗口健康状态（窗口是否存在、是否响应）。
   * 初版只判窗口存在与否；返回 true=健康, false=异常。
   * 可选方法，默认返回 true。
   */
  getWindowHealth?(): Promise<boolean>

  /**
   * 微信界面状态（由 VLM 每次调用附带判定"是否正常"）变为异常时的回调。
   * 可选方法，仅持有 AIClient 的实现（如 RPADevice）需要实现。
   */
  setWechatStatusListener?(cb: (status: WechatStatus) => void): void

  /**
   * 检测联系人列表是否有变化（图像对比快速门控）。
   * 无变化时跳过后续 VLM 扫描，降低 API 调用频率。
   * 仅 RPADevice 实现。
   */
  hasContactListChanged?(): Promise<boolean>

  /**
   * 在联系人列表中找到第一个有未读消息且备注以 A- 开头的联系人。
   * 返回屏幕绝对坐标 + 完整用户名，用于后续点击和用户名核对。
   * 仅 RPADevice 实现。
   */
  findHandleableUnreadContact?(): Promise<{ coords: [number, number]; username: string } | null>

  /**
   * 点击联系人后，核对聊天页面顶部用户名是否与预期一致。
   * 仅 RPADevice 实现。
   */
  verifyOpenedContact?(expectedUsername: string): Promise<boolean>

  /**
   * 检测当前聊天窗口顶部备注前缀（VLM 识别）。
   * 返回 'A'=AI跟进 / 'R'=人工跟进 / 'Y'=已预约到店（中间态）/ null=未识别或无前缀。
   * 仅 RPADevice 实现。
   */
  detectRemarkPrefix?(): Promise<RemarkPrefix | null>

  /**
   * 切换备注前缀（默认 A-→R-，预约到店转人工；也支持反向切换）。
   * 先按当前备注 "{oldPrefix}-{leadId}" 找到并打开目标联系人会话，
   * 再进入联系人详情 → 设置备注 → 读当前 → 改为 "{newPrefix}-{leadId}" → 保存 → 校验。
   * 仅 RPADevice 实现。
   */
  switchRemarkToHuman?(
    leadId: string,
    oldPrefix?: RemarkPrefix,
    newPrefix?: RemarkPrefix
  ): Promise<{ success: boolean; error?: string }>
}
