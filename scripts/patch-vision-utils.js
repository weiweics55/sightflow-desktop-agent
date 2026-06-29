// scripts/patch-vision-utils.js
// 安全地给 vision-utils.ts 添加添加好友相关的所有函数
const fs = require('fs');
const path = require('path');

const filePath = path.resolve(__dirname, '..', 'src/core/rpa/vision-utils.ts');
let content = fs.readFileSync(filePath, 'utf8');

// ── 1. 扩展 LayoutCache 接口：在 messageInputArea 之后插入 addFriend 字段 ──
content = content.replace(
  'messageInputArea: LayoutAreaItem | null // 文字输入框（chatMainArea 底边 → 窗口底边）',
  `messageInputArea: LayoutAreaItem | null // 文字输入框（chatMainArea 底边 → 窗口底边）

  // ── 添加好友 UI 元素（detectAddFriend*） ──
  addFriendPlusBtn: LayoutAreaItem | null    // + 按钮
  addFriendMenuItem: LayoutAreaItem | null   // "添加朋友"菜单项
  addFriendSearchBox: LayoutAreaItem | null  // 搜索输入框（添加朋友界面）
  addFriendSearchBtn: LayoutAreaItem | null  // 搜索按钮（添加朋友界面）
  addToContactsBtn: LayoutAreaItem | null    // "添加到通讯录"按钮
  addFriendDialogCache: FriendRequestDialogElements | null  // 申请添加朋友对话框元素`
);

// ── 2. 在 parsePoint 后添加 parsePoints ──
const parsePointEnd = '  return [Math.round(parseFloat(match[1])), Math.round(parseFloat(match[2]))]\n}\n';
const parsePointsCode = `
/**
 * 解析所有 <point> 标签
 */
export function parsePoints(text: string): Array<[number, number]> {
  const points: Array<[number, number]> = []
  const regex = /<point>\\s*([\\d.]+)\\s*[,\\s]\\s*([\\d.]+)\\s*<\\/point>/gi
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    const x = Number(match[1]), y = Number(match[2])
    if (Number.isFinite(x) && Number.isFinite(y)) {
      points.push([Math.round(x), Math.round(y)])
    }
  }
  return points
}
`;
content = content.replace(parsePointEnd, parsePointEnd + parsePointsCode);

// ── 3. 在文件末尾添加所有新函数 ──
const newFunctions = fs.readFileSync(
  path.resolve(__dirname, '..', 'src/core/rpa/vision-utils-addons.txt'),
  'utf8'
);
content += '\n' + newFunctions;

fs.writeFileSync(filePath, content, 'utf8');
console.log('vision-utils.ts patched successfully');
