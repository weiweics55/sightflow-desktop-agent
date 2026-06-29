// src/core/rpa/tests/test-add-contact.ts
// 测试原子：在添加朋友界面检测「添加到通讯录」按钮并点击
import { app } from 'electron'
import { AIClient } from '../../ai-client'
import { detectAddToContactsButton } from '../vision-utils'
import { getGhostCursor } from '../ghost-cursor'
import { delay, getRobot } from '../util'
import { AppType } from '../types'
import { join } from 'path'
import { readFileSync } from 'fs'

export async function runAddContactTest() {
  console.log('[Test] 运行 检测+点击添加通讯录按钮 测试...')

  // 1. 读取 API Key（环境变量 → 正确 appData 目录中的 settings.json → 默认 appData 目录）
  let apiKey = process.env.VOLCENGINE_API_KEY || ''

  if (!apiKey) {
    // 主应用和 CLI 测试可能使用不同的 userData 路径。
    // 优先尝试 package.json name 对应的目录（electron-vite dev 使用的路径）。
    const possibleDirs = [
      join(app.getPath('appData'), 'sightflow-desktop-agent'),
      app.getPath('userData')
    ]

    for (const dir of possibleDirs) {
      const settingsPath = join(dir, 'settings.json')
      try {
        const raw = JSON.parse(readFileSync(settingsPath, 'utf-8'))
        const key = raw?.vision?.apiKey || raw?.apiKey || ''
        if (key) {
          apiKey = key
          console.log('[Test] 从设置文件读取 API Key:', settingsPath)
          break
        }
      } catch {
        // 文件不存在或解析失败，尝试下一个
      }
    }
  }

  if (!apiKey) {
    console.error('❌ 未找到 API Key。请在设置中配置视觉 API Key 或设置环境变量 VOLCENGINE_API_KEY')
    return
  }

  // 2. 初始化 AI 客户端
  const appType: AppType = 'wechat'
  const aiClient = new AIClient({ apiKey })

  // 3. VLM 检测「添加到通讯录」按钮
  console.log('[Test] 正在通过 VLM 检测添加到通讯录按钮...')
  const result = await detectAddToContactsButton(aiClient, appType)

  if (!result.success || !result.coordinates) {
    console.error('❌ 未检测到按钮:', result.error || '未知错误')
    return
  }

  const [targetX, targetY] = result.coordinates
  console.log(`[Test] ✅ 检测到按钮坐标: (${targetX}, ${targetY})`)

  // 4. 拟人化移动鼠标到按钮
  console.log('[Test] 拟人化移动鼠标到目标位置...')
  const ghost = getGhostCursor()
  await ghost.move(targetX, targetY)
  await delay(200)

  // 5. 点击按钮
  const robot = getRobot()
  if (!robot) {
    console.error('❌ RobotJS 未初始化，无法点击')
    return
  }
  console.log('[Test] 点击添加到通讯录按钮...')
  robot.mouseClick('left')
  await delay(500)

  console.log('[Test] ✅ 操作完成！')
}
