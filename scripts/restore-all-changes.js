// scripts/restore-all-changes.js
// 一次性恢复所有文件的所有改动（使用 fs.readFileSync/writeFileSync 避免编码问题）
const fs = require('fs');
const path = require('path');

const BASE = path.resolve(__dirname, '..', 'src');

function read(p) { return fs.readFileSync(path.resolve(BASE, p), 'utf8'); }
function write(p, c) { fs.writeFileSync(path.resolve(BASE, p), c, 'utf8'); console.log('Wrote:', p); }

// ────────────────────────────────────────────────────
// 1. core/device.ts — 添加 addFriend 方法签名
// ────────────────────────────────────────────────────
{
  let c = read('core/device.ts');
  if (!c.includes('addFriend')) {
    c = c.replace(
      '/** 点击指定坐标 */\n  clickAt(',
      `  /** 添加好友（完整流程：点击+ → 菜单 → 搜索 → 添加到通讯录 → 填写对话框 → 确定） */\n  addFriend?(searchQuery: string, verifyMessage?: string, remark?: string): Promise<{ success: boolean; error?: string }>;\n\n  /** 点击指定坐标 */\n  clickAt(`
    );
    write('core/device.ts', c);
  }
}

// ────────────────────────────────────────────────────
// 2. core/rpa-device.ts — 完整恢复（含 addFriend 实现）
// ────────────────────────────────────────────────────
{
  let c = read('core/rpa-device.ts');
  if (!c.includes('addFriend')) {
    // 更新 imports
    c = c.replace(
      "import { sendReplyAction, activeUnreadByClickAction, clickUnreadContactAction } from './rpa/input-utils'",
      "import { sendReplyAction, activeUnreadByClickAction, clickUnreadContactAction, createAddFriendSteps, sendFriendRequestAction } from './rpa/input-utils'"
    );
    c = c.replace(
      "import {\n  clearLayoutCache,\n  detectUnreadArea as detectUnreadAreaFn,\n  detectWechatLayout,\n  getInputAreaFromCache,\n  getLayoutCache,\n  setLayoutCache,\n} from './rpa/vision-utils'",
      `import {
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
} from './rpa/vision-utils'`
    );
    // 在文件末尾 } 前添加 addFriend 方法
    const addFriendCode = `

  // ── 添加好友流程 ──

  async addFriend(searchQuery: string, verifyMessage?: string, remark?: string): Promise<{ success: boolean; error?: string }> {
    if (!this.aiClient) {
      return { success: false, error: 'AI Client 未初始化' }
    }
    console.log('[RPADevice] ===== 开始添加好友流程 =====')
    console.log('[RPADevice] 搜索词:', searchQuery, '验证消息:', verifyMessage)

    try {
      // Step 1: VLM 检测 + 按钮
      console.log('[RPADevice] --- Step 1: VLM 检测 + 按钮 ---')
      const plusResult = await detectAddFriendPlusButton(this.aiClient, this.appType)
      if (!plusResult.success || !plusResult.coordinates) {
        return { success: false, error: \`未检测到+按钮: \${plusResult.error}\` }
      }
      const steps = createAddFriendSteps()
      await steps.clickPlusButton(plusResult.coordinates)

      // Step 2: 检测添加朋友菜单
      console.log('[RPADevice] --- Step 2: VLM 检测添加朋友菜单 ---')
      const menuResult = await detectAddFriendMenuItem(this.aiClient, this.appType)
      if (!menuResult.success || !menuResult.coordinates) {
        return { success: false, error: \`未检测到添加朋友菜单: \${menuResult.error}\` }
      }
      await steps.clickMenuItem(menuResult.coordinates)

      // Step 3: 检测搜索输入框
      console.log('[RPADevice] --- Step 3: VLM 检测搜索输入框 ---')
      const searchResult = await detectAddFriendSearchBox(this.aiClient, this.appType)
      if (!searchResult.success || !searchResult.coordinates) {
        return { success: false, error: \`未检测到搜索框: \${searchResult.error}\` }
      }
      await steps.clickSearchBox(searchResult.coordinates)

      // Step 4: 输入搜索词
      console.log('[RPADevice] --- Step 4: 输入搜索词 ---')
      await steps.typeSearchQuery(searchQuery)

      // Step 5: 确认搜索
      console.log('[RPADevice] --- Step 5: 确认搜索 ---')
      await steps.confirmSearch(searchResult.searchButtonCoords)

      // Step 6: 分析搜索结果
      console.log('[RPADevice] --- Step 6: VLM 分析搜索结果 ---')
      const analysis = await analyzeAddFriendResult(this.aiClient, this.appType)
      console.log('[RPADevice] 搜索结果:', analysis)
      if (!analysis.success) {
        return { success: false, error: \`搜索结果分析失败: \${analysis.error}\` }
      }

      switch (analysis.resultType) {
        case 'found': {
          console.log('[RPADevice] --- Step 7: VLM 定位添加到通讯录按钮 ---')
          const btnResult = await detectAddToContactsButton(this.aiClient!, this.appType)
          if (!btnResult.success || !btnResult.coordinates) {
            return { success: false, error: \`未检测到添加到通讯录按钮: \${btnResult.error || '未知'}\` }
          }
          const addBtnCoords = btnResult.coordinates
          console.log('[RPADevice] 添加到通讯录按钮坐标:', addBtnCoords)

          console.log('[RPADevice] --- Step 8: 点击按钮 + 填写申请对话框 ---')
          await sendFriendRequestAction(verifyMessage, remark, this.aiClient, this.appType, addBtnCoords)
          return { success: true, error: undefined }
        }
        case 'already_sent':
        case 'already_friend':
          return { success: true, error: analysis.description }
        case 'loading':
          console.log('[RPADevice] 搜索结果加载中，再等2秒...')
          await new Promise(r => setTimeout(r, 2000))
          const retry = await analyzeAddFriendResult(this.aiClient!, this.appType)
          if (retry.resultType === 'found') {
            const btnResult2 = await detectAddToContactsButton(this.aiClient!, this.appType)
            if (!btnResult2.success || !btnResult2.coordinates) {
              return { success: false, error: '重试后仍未检测到添加到通讯录按钮' }
            }
            await sendFriendRequestAction(verifyMessage, remark, this.aiClient, this.appType, btnResult2.coordinates)
            return { success: true }
          }
          return { success: false, error: retry.description || '搜索结果未显示' }
        case 'not_found':
          return { success: false, error: \`未找到用户: \${analysis.description}\` }
        default:
          return { success: false, error: analysis.description || '未知搜索结果' }
      }
    } catch (err: any) {
      console.error('[RPADevice] 添加好友异常:', err)
      return { success: false, error: String(err) }
    }
  }
`;
    // Insert before the last closing }
    const lastBrace = c.lastIndexOf('}');
    c = c.slice(0, lastBrace) + addFriendCode + '\n}\n';
    write('core/rpa-device.ts', c);
  }
}

// ────────────────────────────────────────────────────
// 3. core/rpa/input-utils.ts — 恢复 createAddFriendSteps + sendFriendRequestAction
// ────────────────────────────────────────────────────
{
  let c = read('core/rpa/input-utils.ts');
  if (!c.includes('sendFriendRequestAction')) {
    const addFriendCode = `

// ═══════════════════════════════════════════════════
// 添加好友流程
// ═══════════════════════════════════════════════════

export interface AddFriendSteps {
  clickPlusButton(plusCoords: [number, number]): Promise<void>
  clickMenuItem(menuCoords: [number, number]): Promise<void>
  clickSearchBox(searchCoords: [number, number]): Promise<void>
  typeSearchQuery(query: string): Promise<void>
  confirmSearch(searchBtnCoords?: [number, number]): Promise<void>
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
      robot.keyTap('a', ['control']); await delay(80)
      robot.keyTap('backspace'); await delay(120)
      await humanLikeType(query)
      await delay(400)
    },
    async confirmSearch(_searchBtnCoords?: [number, number]): Promise<void> {
      if (!robot) throw new Error('RobotJS 未初始化')
      console.log('[addFriend] Step 5: 按 Enter 触发搜索')
      robot.keyTap('enter')
      await delay(3000)
    }
  }
}

export async function sendFriendRequestAction(
  verifyMessage?: string,
  remark?: string,
  aiClient?: AIClient | null,
  appType?: AppType,
  addBtnCoords?: [number, number]
): Promise<void> {
  const robot = getRobot()
  if (!robot) throw new Error('RobotJS 未初始化')

  // Step 6: 点击添加到通讯录按钮
  if (addBtnCoords) {
    console.log('[addFriend] Step 6: GhostCursor 点击添加到通讯录按钮', addBtnCoords)
    await humanLikeMove(addBtnCoords[0], addBtnCoords[1])
    await randomDelayIn(100, 200)
    robot.mouseClick('left')
  } else {
    console.log('[addFriend] Step 6: Tab 导航到添加按钮')
    for (let i = 0; i < 3; i++) { robot.keyTap('tab'); await delay(150) }
    robot.keyTap('enter')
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
        console.log('[addFriend] 对话框元素:', { verify: verifyCoords, remark: remarkCoords, send: sendBtnCoords })
      }
    } catch (err) {
      console.warn('[addFriend] VLM 对话框检测失败:', err)
    }
  }

  // 填写备注（先）
  if (remark) {
    if (remarkCoords) {
      console.log('[addFriend] Step 7: 点击备注输入框', remarkCoords)
      await humanLikeMove(remarkCoords[0], remarkCoords[1])
      await randomDelayIn(100, 180)
      robot.mouseClick('left'); await delay(300)
    } else { robot.keyTap('tab'); await delay(150) }
    console.log('[addFriend] 填写备注:', remark)
    robot.keyTap('a', ['control']); await delay(80)
    robot.keyTap('backspace'); await delay(100)
    await humanLikeType(remark); await delay(400)
  }

  // 填写验证消息（后）
  if (verifyMessage) {
    if (verifyCoords) {
      console.log('[addFriend] Step 8: 点击验证消息输入框', verifyCoords)
      await humanLikeMove(verifyCoords[0], verifyCoords[1])
      await randomDelayIn(100, 180)
      robot.mouseClick('left'); await delay(300)
    }
    console.log('[addFriend] 填写验证消息:', verifyMessage)
    robot.keyTap('a', ['control']); await delay(80)
    robot.keyTap('backspace'); await delay(120)
    await humanLikeType(verifyMessage); await delay(400)
  }

  // 点击确定
  if (sendBtnCoords) {
    console.log('[addFriend] Step 9: 点击确定按钮', sendBtnCoords)
    await humanLikeMove(sendBtnCoords[0], sendBtnCoords[1])
    await randomDelayIn(100, 180)
    robot.mouseClick('left')
  }
  await delay(800)
  console.log('[addFriend] 发送好友请求完成')
}
`;
    const lastExport = c.lastIndexOf('export async function humanLikeType');
    // Insert before humanLikeType or at end
    if (lastExport > 0) {
      c = c.slice(0, c.lastIndexOf('\n', lastExport)) + addFriendCode + '\n' + c.slice(c.lastIndexOf('\n', lastExport));
    } else {
      c += addFriendCode;
    }
    write('core/rpa/input-utils.ts', c);
  }
}

console.log('All changes restored successfully!');
