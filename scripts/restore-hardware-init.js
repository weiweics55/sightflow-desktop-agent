// scripts/restore-hardware-init.js
const fs = require('fs');
const path = require('path');

const filePath = path.resolve(__dirname, '..', 'src/main/index.ts');
let content = fs.readFileSync(filePath, 'utf8');

// 1. Add import for getInputSimulator
const importLine = "import { checkAndRequestPermissions } from './permission'";
const newImport = importLine + "\nimport { getInputSimulator } from '../core/rpa/input-simulator'";
content = content.replace(importLine, newImport);

// 2. Add init call after checkAndRequestPermissions
const permLine = 'await checkAndRequestPermissions()';
const newPermLine = permLine + `

  // 初始化输入模拟层（硬件 USB 优先，自动降级 RobotJS）
  getInputSimulator().initAsync().catch(err => console.warn('InputSimulator 初始化失败:', err))`;
content = content.replace(permLine, newPermLine);

fs.writeFileSync(filePath, content, 'utf8');
console.log('Hardware init restored in main/index.ts');
