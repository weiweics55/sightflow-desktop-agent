// src/core/rpa-device.ts
// RPADevice — DesktopDevice 的真实 RPA 实现
//
// 串联 screenshot-utils、input-utils、has-unread、vision-utils
// 所有感知和动作能力在这里汇聚

import { DesktopDevice } from './device'
import { AIClient, WechatStatus } from './ai-client'
import { AppType } from './rpa/types'
import { BBox } from './rpa/vision-utils'
import { RemarkPrefix } from './linghu/remark'
import { captureChatMainArea } from './rpa/screenshot-utils'
import {
  sendReplyAction,
  activeUnreadByClickAction,
  clickUnreadContactAction,
  createAddFriendSteps,
  sendFriendRequestAction,
  sendMessageToTargetAction,
  humanLikeMove,
  humanLikeClick
} from './rpa/input-utils'
import {
  hasUnreadMessage as hasUnreadMessageDetect,
  isChatContactUnread as isChatContactUnreadDetect
} from './rpa/has-unread'
import {
  setChatBaseline as setChatBaselineFn,
  checkChatAreaDiff,
  clearChatBaseline as clearChatBaselineFn
} from './rpa/image-compare'
import {
  clearLayoutCache,
  detectUnreadArea as detectUnreadAreaFn,
  detectWechatLayout,
  getInputAreaFromCache,
  getLayoutCache,
  setLayoutCache,
  detectAddFriendPlusButton,
  detectAddFriendMenuItem,
  detectAddFriendSearchBox,
  analyzeAddFriendResult,
  detectAddToContactsButton,
  verifySearchBoxInput,
  detectUserInChatList
} from './rpa/vision-utils'
import { getWechatWindowInfo } from './rpa/window-utils'

export class RPADevice implements DesktopDevice {
  private appType: AppType = 'wechat'
  private aiClient: AIClient | null = null
  private contactListSnapshot: Electron.NativeImage | null = null
  private wechatStatusListener: ((status: WechatStatus) => void) | null = null

  setAppType(appType: AppType): void {
    this.appType = appType
  }

  setApiKey(apiKey: string): void {
    if (!apiKey) return
    this.aiClient = new AIClient({ apiKey })
    this.aiClient.setOnWechatStatusChange(this.wechatStatusListener)
  }

  /** 微信界面状态（由 VLM 每次调用附带判定）变为异常时的回调。 */
  setWechatStatusListener(cb: (status: WechatStatus) => void): void {
    this.wechatStatusListener = cb
    this.aiClient?.setOnWechatStatusChange(cb)
  }

  // ── 生命周期 ──
  // 旧实现里 clearLayoutCache 由 WeChatChannelSession.onStop 调用。改用 GenericChannelSession 之后，
  // 把这个微信特定的清理动作下沉到设备的 onSessionStop hook 里，让 channel session 不必感知 appType。
  onSessionStop(): void {
    clearLayoutCache(this.appType)
  }

  // ── 感知层 ──

  /**
   * 启动时一次性 VLM 布局测量（并行执行）
   *
   * 并行调两个 VLM 检测任务:
   * 1. detectUnreadArea — chatEntranceArea + firstContact（红点检测用）
   * 2. detectWechatLayout — searchInputBox + headerArea + chatMainArea（diff/搜索用）
   *
   * 检测完成后，从 chatMainArea 反推 inputArea（纯计算，无外部调用）
   */
  async measureLayout(): Promise<{ success: boolean; error?: string }> {
    if (!this.aiClient) {
      console.error('[RPADevice] aiClient 未初始化，无法测量布局')
      return { success: false, error: 'AI Client 未初始化' }
    }

    try {
      // 提前校验应用窗口，避免大模型成本和迷惑性报错
      const windowInfo = await getWechatWindowInfo(this.appType)
      if (!windowInfo) {
        const appName =
          this.appType === 'wechat' ? '微信' : this.appType === 'wework' ? '企业微信' : 'WhatsApp'
        return { success: false, error: `未找到${appName}窗口，请确保已打开且未被完全遮挡/最小化` }
      }

      console.log('[RPADevice] 开始布局测量（并行）...')

      const [unreadResult, layoutResult] = await Promise.allSettled([
        detectUnreadAreaFn(this.aiClient, this.appType),
        detectWechatLayout(this.aiClient, this.appType)
      ])

      // 检查结果
      const unreadOk = unreadResult.status === 'fulfilled' && unreadResult.value.success
      const layoutOk = layoutResult.status === 'fulfilled' && layoutResult.value.success

      console.log('[RPADevice] VLM 检测结果:', {
        detectUnreadArea: unreadOk ? '✓' : '✗',
        detectWechatLayout: layoutOk ? '✓' : '✗'
      })

      if (unreadResult.status === 'fulfilled' && unreadResult.value.success) {
        console.log('[RPADevice] 未读区域:', {
          chatEntrance: unreadResult.value.chatEntranceArea?.coordinates,
          firstContact: unreadResult.value.firstContact?.coordinates
        })
      } else {
        const error =
          unreadResult.status === 'rejected'
            ? unreadResult.reason
            : (unreadResult.value as any)?.error
        console.error('[RPADevice] 未读区域检测失败:', error)
      }

      if (layoutResult.status === 'fulfilled' && layoutResult.value.success) {
        console.log('[RPADevice] 主布局:', {
          searchInputBox: layoutResult.value.searchInputBox?.coordinates,
          headerArea: layoutResult.value.headerArea?.coordinates,
          chatMainArea: layoutResult.value.chatMainArea?.coordinates
        })

        // 从 chatMainArea 反推 inputArea（纯计算）
        const inputArea = getInputAreaFromCache(this.appType)
        if (inputArea) {
          console.log('[RPADevice] 输入框（反推）:', inputArea.coordinates)
        } else {
          console.warn('[RPADevice] 输入框反推失败')
        }
      } else {
        const error =
          layoutResult.status === 'rejected'
            ? layoutResult.reason
            : (layoutResult.value as any)?.error
        console.warn('[RPADevice] 主布局检测失败（非致命）:', error)
      }

      // 核心判定：后续截图 / diff / 发送都依赖主布局和输入框位置。
      // 未读区域可以缺失，缺失时 session 会退回当前会话 diff 轮询。
      if (!layoutOk) {
        const errorMsg =
          layoutResult.status === 'fulfilled' && !layoutResult.value.success
            ? layoutResult.value.error || '主布局检测失败'
            : '主布局检测失败'
        return { success: false, error: `布局测量失败: ${errorMsg}` }
      }

      const inputArea = getInputAreaFromCache(this.appType)
      if (!layoutResult.value.chatMainArea || !inputArea) {
        return { success: false, error: '布局测量失败: 缺少聊天区或输入框位置' }
      }

      console.log('[RPADevice] 布局测量完成 ✓')
      return { success: true }
    } catch (error: any) {
      console.error('[RPADevice] 布局测量异常:', error)
      return { success: false, error: String(error) }
    }
  }

  async screenshot(): Promise<string> {
    const image = await captureChatMainArea(this.appType)
    if (!image) {
      throw new Error('聊天区截图失败')
    }
    return image.toDataURL()
  }

  async hasUnreadMessage(): Promise<{
    hasUnread: boolean
    chatEntranceArea?: { bbox: BBox; coordinates: [number, number] }
  }> {
    if (!this.aiClient) {
      console.warn('[RPADevice] aiClient 未初始化，无法进行视觉检测')
      return { hasUnread: false }
    }

    const result = await hasUnreadMessageDetect(this.aiClient, this.appType)

    if (!result.success) {
      console.error('[RPADevice] hasUnreadMessage 失败:', result.error)
      return { hasUnread: false }
    }

    return {
      hasUnread: result.hasUnread || false,
      chatEntranceArea: result.chatEntranceArea
    }
  }

  async isChatContactUnread(): Promise<{
    isUnread: boolean
    firstContactCoords?: [number, number]
  }> {
    if (!this.aiClient) {
      console.warn('[RPADevice] aiClient 未初始化')
      return { isUnread: false }
    }

    const result = await isChatContactUnreadDetect(this.aiClient, this.appType)

    if (!result.success) {
      console.error('[RPADevice] isChatContactUnread 失败:', result.error)
      return { isUnread: false }
    }

    return {
      isUnread: result.isUnread || false,
      firstContactCoords: result.firstContact?.coordinates
    }
  }

  /**
   * 清除未读区域的 VLM 坐标缓存（chatEntranceArea + firstContact）
   * 连续检测失败时调用：强制下次 isChatContactUnread / hasUnreadMessage 重新 VLM 定位
   */
  clearUnreadCache(): void {
    const cache = getLayoutCache(this.appType)
    if (cache) {
      cache.chatEntranceArea = null
      cache.firstContact = null
      setLayoutCache(this.appType, cache)
      console.log('[RPADevice] 已清除未读区域缓存')
    }
  }

  // ── chatMainArea Diff 检测 ──

  async setChatBaseline(): Promise<boolean> {
    return setChatBaselineFn(this.appType)
  }

  async hasChatAreaChanged(): Promise<{ hasDiff: boolean; hasBaseline: boolean }> {
    return checkChatAreaDiff(this.appType)
  }

  clearChatBaseline(): void {
    clearChatBaselineFn()
  }

  // ── 动作层 ──

  async sendMessage(text: string): Promise<void> {
    const success = await sendReplyAction(this.appType, text)
    if (!success) {
      throw new Error('发送消息失败')
    }
  }

  /**
   * 主动咨询：在主界面搜索目标用户 → 进入会话 → 发送话术。
   * 先用 VLM 检测搜索框（并顺带把 chatMainArea→输入框坐标写入缓存），再执行搜索发送。
   */
  async sendMessageToTarget(
    target: string,
    message: string
  ): Promise<{ success: boolean; error?: string }> {
    if (!this.aiClient) {
      return { success: false, error: 'AI Client 未初始化' }
    }
    if (!target) {
      return { success: false, error: '缺少目标用户（微信号/手机号/备注名）' }
    }

    const windowInfo = await getWechatWindowInfo(this.appType)
    if (!windowInfo) {
      return { success: false, error: '未找到微信窗口，请确保已打开且未被遮挡/最小化' }
    }

    console.log('[RPADevice] ===== 开始主动咨询流程 =====', { target })

    // Phase 1: 先尝试 VLM 扫描左侧聊天列表，查找目标用户
    console.log('[RPADevice] 尝试在聊天列表中查找:', target)
    const scanResult = await detectUserInChatList(this.aiClient, target)
    if (scanResult.found && scanResult.coords) {
      console.log('[RPADevice] 在聊天列表中找到目标用户，直接点击进入会话')
      const { getRobot, delay } = await import('./rpa/util')
      const robot = getRobot()
      if (robot) {
        await humanLikeMove(scanResult.coords[0], scanResult.coords[1])
        await delay(150)
        await humanLikeClick()
        await delay(800)
        // 在会话输入框发送话术
        const { sendReplyAction } = await import('./rpa/input-utils')
        const sent = await sendReplyAction(this.appType, message)
        return sent ? { success: true } : { success: false, error: '主动咨询发送失败' }
      }
    }

    console.log('[RPADevice] 聊天列表中未找到，改用搜索方式')
    // VLM 检测主界面搜索框（同时填充 chatMainArea / 输入框缓存）
    const layout = await detectWechatLayout(this.aiClient, this.appType)
    if (!layout.success || !layout.searchInputBox) {
      return { success: false, error: `未检测到搜索框: ${layout.error || '未知'}` }
    }

    const ok = await sendMessageToTargetAction(
      layout.searchInputBox.coordinates,
      target,
      message,
      this.appType
    )
    return ok ? { success: true } : { success: false, error: '主动咨询发送失败' }
  }

  /**
   * 检查微信窗口健康状态（窗口是否存在、是否最小化、标题匹配）。
   * 初版实现：判窗口存在且标题非空。
   */
  async getWindowHealth(): Promise<boolean> {
    try {
      const { getWechatWindowInfo } = await import('./rpa/window-utils')
      const info = await getWechatWindowInfo(this.appType)
      return info !== null && info.bounds !== null && info.bounds.width > 0
    } catch {
      return false
    }
  }

  /**
   * 在联系人列表中找到第一个备注以 A- 开头且有未读红点的联系人。
   * 点击前调用，避免点击后消除红点同步到手机端。
   */
  async hasContactListChanged(): Promise<boolean> {
    try {
      const { captureWechatWindow } = await import('./rpa/screenshot-utils')
      const { getLayoutCache } = await import('./rpa/vision-utils')
      const { hasImageChanged } = await import('./rpa/image-compare')

      const layout = getLayoutCache(this.appType)
      const windowInfo = await getWechatWindowInfo(this.appType)

      let crop: { x: number; y: number; width: number; height: number } | undefined
      if (windowInfo?.bounds && layout?.firstContact?.bbox) {
        const [x1, , x2] = layout.firstContact.bbox
        const wb = windowInfo.bounds
        const colX = Math.max(0, Math.floor((x1 / 1000) * wb.width) - 5)
        const colW = Math.min(wb.width - colX, Math.ceil(((x2 - x1) / 1000) * wb.width) + 10)
        crop = { x: colX, y: 0, width: colW, height: wb.height }
      }

      const result = await captureWechatWindow(this.appType, crop)
      if (!result.success || !result.nativeImage) return true

      const current = result.nativeImage
      if (!this.contactListSnapshot) {
        this.contactListSnapshot = current
        return true
      }

      const changed = hasImageChanged(this.contactListSnapshot, current, 0.3)
      if (changed) this.contactListSnapshot = current
      return changed
    } catch (err) {
      console.warn('[RPADevice] hasContactListChanged 失败:', err)
      return true
    }
  }

  async findHandleableUnreadContact(): Promise<{ coords: [number, number]; username: string } | null> {
    if (!this.aiClient) return null
    try {
      const { detectHandleableUnreadContact } = await import('./rpa/vision-utils')
      return await detectHandleableUnreadContact(this.aiClient, this.appType)
    } catch {
      return null
    }
  }

  async verifyOpenedContact(expectedUsername: string): Promise<boolean> {
    if (!this.aiClient) return false
    try {
      const { verifyChatUsername } = await import('./rpa/vision-utils')
      return await verifyChatUsername(this.aiClient, expectedUsername)
    } catch {
      return false
    }
  }

  /**
   * VLM 检测当前聊天窗口顶部备注前缀。
   * Phase 4: 用于未读路径的前缀闸门（R-/Y- 跳过，A-/null 正常处理）。
   */
  async detectRemarkPrefix(): Promise<RemarkPrefix | null> {
    if (!this.aiClient) return null
    try {
      const { detectRemarkPrefix } = await import('./rpa/vision-utils')
      return await detectRemarkPrefix(this.aiClient)
    } catch {
      return null
    }
  }

  /**
   * 切换备注前缀（默认 A-→R-，预约到店转人工；也支持反向切换）。
   * Phase 5: 先按当前备注找到并打开目标联系人会话 → 进入详情 → 设置备注 → 保存 → 校验。
   */
  async switchRemarkToHuman(
    leadId: string,
    oldPrefix: RemarkPrefix = 'A',
    newPrefix: RemarkPrefix = 'R'
  ): Promise<{ success: boolean; error?: string }> {
    if (!this.aiClient) return { success: false, error: 'AI 客户端未初始化' }
    try {
      const { switchRemarkToHumanAction } = await import('./rpa/input-utils')
      const ok = await switchRemarkToHumanAction(
        leadId,
        this.aiClient,
        oldPrefix,
        newPrefix,
        this.appType
      )
      return ok ? { success: true } : { success: false, error: '备注切换失败（未找到目标联系人或 VLM 定位/校验失败）' }
    } catch (e: any) {
      return { success: false, error: e?.message || String(e) }
    }
  }

  /**
   * 单击聊天入口区域展开联系人列表（视觉路线）
   * 后续由 findHandleableUnreadContact 找目标联系人，clickUnreadContact 进入会话
   */
  async activeUnreadByClick(coordinates: [number, number]): Promise<void> {
    await activeUnreadByClickAction(coordinates, this.appType)
  }

  /**
   * 点击联系人列表中的第一个联系人
   */
  async clickUnreadContact(coordinates: [number, number]): Promise<void> {
    await clickUnreadContactAction(coordinates)
  }

  async clickAt(x: number, y: number): Promise<void> {
    await clickUnreadContactAction([x, y])
  }

  // ── 添加好友流程 ──

  async addFriend(
    searchQuery: string,
    verifyMessage?: string,
    remark?: string
  ): Promise<{ success: boolean; error?: string; outcome?: string }> {
    if (!this.aiClient) {
      return { success: false, error: 'AI Client 未初始化' }
    }
    console.log('[RPADevice] ===== 开始添加好友流程 =====')
    console.log('[RPADevice] 搜索词:', searchQuery, '验证消息:', verifyMessage, '备注:', remark)

    const steps = createAddFriendSteps()
    let result: { success: boolean; error?: string; outcome?: string }

    try {
      // Step 1: VLM 检测 + 按钮
      console.log('[RPADevice] --- Step 1: VLM 检测 + 按钮 ---')
      const plusResult = await detectAddFriendPlusButton(this.aiClient, this.appType)
      if (!plusResult.success || !plusResult.coordinates) {
        result = { success: false, error: `未检测到+按钮: ${plusResult.error}` }
        return result
      }
      await steps.clickPlusButton(plusResult.coordinates)

      // Step 2: 检测添加朋友菜单
      console.log('[RPADevice] --- Step 2: VLM 检测添加朋友菜单 ---')
      const menuResult = await detectAddFriendMenuItem(this.aiClient, this.appType)
      if (!menuResult.success || !menuResult.coordinates) {
        result = { success: false, error: `未检测到添加朋友菜单: ${menuResult.error}` }
        return result
      }
      await steps.clickMenuItem(menuResult.coordinates)

      // Step 3: 检测搜索输入框
      console.log('[RPADevice] --- Step 3: VLM 检测搜索输入框 ---')
      const searchResult = await detectAddFriendSearchBox(this.aiClient, this.appType)
      if (!searchResult.success || !searchResult.coordinates) {
        result = { success: false, error: `未检测到搜索框: ${searchResult.error}` }
        return result
      }
      await steps.clickSearchBox(searchResult.coordinates)

      // Step 4: 输入搜索词
      console.log('[RPADevice] --- Step 4: 输入搜索词 ---')
      await steps.typeSearchQuery(searchQuery)

      // Step 4b: 二次验证搜索框内容
      console.log('[RPADevice] --- Step 4b: 验证搜索词输入 ---')
      const verifyInput = await verifySearchBoxInput(this.aiClient, this.appType, searchQuery)
      if (!verifyInput.matches) {
        console.warn('[RPADevice] 搜索词验证失败，重新输入:', verifyInput.actual, '->', searchQuery)
        await steps.clickSearchBox(searchResult.coordinates)
        await steps.typeSearchQuery(searchQuery)
      }

      // Step 5: 确认搜索
      console.log('[RPADevice] --- Step 5: 确认搜索 ---')
      await steps.confirmSearch(searchResult.searchButtonCoords)

      // Step 6: 分析搜索结果
      console.log('[RPADevice] --- Step 6: VLM 分析搜索结果 ---')
      const analysis = await analyzeAddFriendResult(this.aiClient, this.appType)
      console.log('[RPADevice] 搜索结果:', analysis)
      if (!analysis.success) {
        result = { success: false, error: `搜索结果分析失败: ${analysis.error}` }
        return result
      }

      switch (analysis.resultType) {
        case 'found': {
          console.log('[RPADevice] --- Step 7: VLM 定位添加到通讯录按钮 ---')
          const btnResult = await detectAddToContactsButton(this.aiClient!, this.appType)
          if (!btnResult.success || !btnResult.coordinates) {
            // 添加朋友界面没有发现「添加到通讯录」文字/按钮，表示添加好友失败
            const failReason = `添加好友失败: 未在添加朋友界面找到「添加到通讯录」按钮 — ${btnResult.error || '可能对方已设置隐私限制或账号异常'}`
            console.error('[RPADevice]', failReason)
            result = { success: false, error: failReason }
            return result
          }
          const addBtnCoords = btnResult.coordinates
          console.log('[RPADevice] 添加到通讯录按钮坐标:', addBtnCoords)

          console.log('[RPADevice] --- Step 8: 点击按钮 + 填写申请对话框 ---')
          const reqResult = await sendFriendRequestAction(
            verifyMessage,
            remark,
            this.aiClient,
            this.appType,
            addBtnCoords
          )
          if (reqResult.result === 'blocked') {
            result = { success: false, error: '申请被拉黑', outcome: 'blocked' }
          } else if (reqResult.result === 'rate_limited') {
            result = { success: false, error: '添加频率受限', outcome: 'rate_limited' }
          } else if (reqResult.result === 'error') {
            result = { success: false, error: '申请发送失败', outcome: 'error' }
          } else {
            result = { success: true, outcome: 'sent' }
          }
          return result
        }
        case 'already_sent':
          result = { success: true, error: analysis.description, outcome: 'already_sent' }
          return result
        case 'already_friend':
          result = { success: true, error: analysis.description, outcome: 'already_friend' }
          return result
        case 'loading': {
          console.log('[RPADevice] 搜索结果加载中，再等2秒...')
          await new Promise((r) => setTimeout(r, 2000))
          const retry = await analyzeAddFriendResult(this.aiClient!, this.appType)
          if (retry.resultType === 'found') {
            const btnResult2 = await detectAddToContactsButton(this.aiClient!, this.appType)
            if (!btnResult2.success || !btnResult2.coordinates) {
              result = { success: false, error: '重试后仍未检测到添加到通讯录按钮' }
              return result
            }
            const reqResult2 = await sendFriendRequestAction(
              verifyMessage,
              remark,
              this.aiClient,
              this.appType,
              btnResult2.coordinates
            )
            result = reqResult2.result === 'sent'
              ? { success: true, outcome: 'sent' }
              : { success: false, error: `申请失败: ${reqResult2.result}`, outcome: reqResult2.result }
            return result
          }
          result = { success: false, error: retry.description || '搜索结果未显示' }
          return result
        }
        case 'not_found':
          result = { success: false, error: `未找到用户: ${analysis.description}`, outcome: 'not_found' }
          return result
        default:
          result = { success: false, error: analysis.description || '未知搜索结果' }
          return result
      }
    } catch (err: any) {
      console.error('[RPADevice] 添加好友异常:', err)
      result = { success: false, error: String(err), outcome: 'error' }
      return result
    } finally {
      // 清理：按 Escape 关闭可能残留的「添加朋友」和「申请添加朋友」弹窗
      await steps.closeDialogs()
    }
  }
}
