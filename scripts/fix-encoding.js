const fs = require('fs');
const path = require('path');

const filePath = path.resolve(__dirname, '..', 'src/core/rpa/vision-utils.ts');
let content = fs.readFileSync(filePath, 'utf8');

// Fix the corrupted detectAddToContactsButton prompt
const oldPrompt = /const prompt = \[.*?console\.log\('\[VisionUtils\] VLM 检测添加到通讯录/s;
const newPrompt = `const prompt = [
'你是一个微信桌面端分析专家。',
'',
'## 场景',
'用户在微信「添加朋友」界面搜索了一个微信号，现在看到搜索结果页面。',
'',
'## 搜索结果页面布局',
'- 顶部可能有返回按钮和"添加朋友"标题',
'- 中间显示用户头像（圆形）、昵称、微信号',
'- 用户信息下方有一个绿色的「添加到通讯录」按钮',
'- 如果用户已经发过申请，可能显示"已发送"或"等待验证"',
'',
'## 你的任务',
'找到绿色的「添加到通讯录」按钮，用 <point>x,y</point> 返回它的中心坐标（0-1000 归一化）。',
'如果找不到该按钮（例如用户不存在、已是好友等），返回 <point>0,0</point>。',
'只返回一个 <point> 标签。',
].join('\\n')

console.log('[VisionUtils] VLM 检测添加到通讯录...`;

if (oldPrompt.test(content)) {
  content = content.replace(oldPrompt, newPrompt);
  fs.writeFileSync(filePath, content, 'utf8');
  console.log('Fixed!');
} else {
  console.log('Pattern not found, checking file...');
  // Check what's around the problematic area
  const lines = content.split('\n');
  for (let i = 1040; i < 1080; i++) {
    if (lines[i]) console.log(i + 1 + ': ' + lines[i].slice(0, 80));
  }
}
