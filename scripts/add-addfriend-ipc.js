// scripts/add-addfriend-ipc.js
const fs = require('fs');
const path = require('path');

const filePath = path.resolve(__dirname, '..', 'src/main/index.ts');
let content = fs.readFileSync(filePath, 'utf8');

const addFriendHandler = `
  // ── 添加好友 IPC ──

  ipcMain.handle('action:addFriend', async (_event, searchQuery: string, verifyMessage?: string, remark?: string) => {
    const settings = normalizeSettings(settingsStore.store)
    const appType = 'wechat'

    if (!searchQuery || typeof searchQuery !== 'string') {
      return { success: false, error: '请提供搜索关键词（微信号/手机号）' }
    }

    try {
      const { RPADevice } = require('../core/rpa-device')
      const device = new RPADevice()
      device.setAppType(appType)
      device.setApiKey(settings.vision.apiKey)

      const result = await device.addFriend(searchQuery, verifyMessage, remark)
      return result
    } catch (err) {
      console.error('[action:addFriend] 异常:', err)
      return { success: false, error: String(err) }
    }
  })

`;

// Find the end of engine:testConnection handler and insert after it
const testConnEnd = content.indexOf("return client.testConnection()");
if (testConnEnd > 0) {
  // Find the closing of this handler (the "})" after testConnection)
  const closeIdx = content.indexOf("})", testConnEnd);
  if (closeIdx > 0) {
    // Find the end of the line
    const lineEnd = content.indexOf("\n", closeIdx);
    const insertAt = lineEnd > 0 ? lineEnd + 1 : closeIdx + 3;
    content = content.slice(0, insertAt) + addFriendHandler + content.slice(insertAt);
    fs.writeFileSync(filePath, content, 'utf8');
    console.log('addFriend IPC handler inserted at position', insertAt);
  } else {
    console.log('Could not find closing of testConnection handler');
  }
} else {
  console.log('Could not find testConnection handler');
}
