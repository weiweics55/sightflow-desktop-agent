// scripts/restore-addfriend-ui.js
const fs = require('fs');
const path = require('path');

const filePath = path.resolve(__dirname, '..', 'src/renderer/src/App.tsx');
let content = fs.readFileSync(filePath, 'utf8');

// Only add if not present
if (content.includes('addFriend')) {
  console.log('addFriend UI already exists');
  process.exit(0);
}

// Add imports
content = content.replace(
  "import { getProvidersFromCache } from './components/provider',",
  "import { getProvidersFromCache } from './components/provider',"
);

// Add state variables before the first useEffect or after the useState declarations
// Find the last useState and add after it
const lastUseState = content.lastIndexOf('useState');
const afterUseState = content.indexOf('\n', content.indexOf(');', lastUseState)) + 1;

const addStateVars = `
  // 添加好友相关状态
  const [addFriendSearchQuery, setAddFriendSearchQuery] = useState('')
  const [addFriendVerifyMessage, setAddFriendVerifyMessage] = useState('')
  const [addFriendRemark, setAddFriendRemark] = useState('')
  const [addFriendLoading, setAddFriendLoading] = useState(false)
  const [addFriendResult, setAddFriendResult] = useState<{ success: boolean; error?: string } | null>(null)
`;

content = content.slice(0, afterUseState) + addStateVars + content.slice(afterUseState);

// Add the UI section before the closing </div> of the main container
// Find the last </div> before </> or the end
const addFriendUI = `
          {/* 添加好友 */}
          <div style={{ marginTop: 12, padding: 12, background: '#1a1a2e', borderRadius: 8 }}>
            <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 8, color: '#e0e0e0' }}>添加好友</div>
            <input
              value={addFriendSearchQuery}
              onChange={(e) => setAddFriendSearchQuery(e.target.value)}
              placeholder="微信号/手机号"
              style={{ width: '100%', padding: 8, marginBottom: 6, borderRadius: 4, border: '1px solid #333', background: '#16213e', color: '#fff' }}
            />
            <input
              value={addFriendVerifyMessage}
              onChange={(e) => setAddFriendVerifyMessage(e.target.value)}
              placeholder="验证消息（可选）"
              style={{ width: '100%', padding: 8, marginBottom: 6, borderRadius: 4, border: '1px solid #333', background: '#16213e', color: '#fff' }}
            />
            <input
              value={addFriendRemark}
              onChange={(e) => setAddFriendRemark(e.target.value)}
              placeholder="备注（可选）"
              style={{ width: '100%', padding: 8, marginBottom: 8, borderRadius: 4, border: '1px solid #333', background: '#16213e', color: '#fff' }}
            />
            <button
              disabled={!addFriendSearchQuery || addFriendLoading}
              onClick={async () => {
                setAddFriendLoading(true);
                setAddFriendResult(null);
                try {
                  const result = await (window as any).electron.ipcRenderer.invoke(
                    'action:addFriend', addFriendSearchQuery, addFriendVerifyMessage, addFriendRemark
                  );
                  setAddFriendResult(result);
                } catch (e) {
                  setAddFriendResult({ success: false, error: String(e) });
                } finally {
                  setAddFriendLoading(false);
                }
              }}
              style={{ padding: '8px 16px', borderRadius: 4, border: 'none', background: addFriendLoading ? '#666' : '#07c160', color: '#fff', cursor: addFriendLoading ? 'not-allowed' : 'pointer' }}
            >
              {addFriendLoading ? '处理中...' : '添加好友'}
            </button>
            {addFriendResult && (
              <div style={{ marginTop: 8, padding: 8, borderRadius: 4, background: addFriendResult.success ? '#07c16020' : '#ff444420', color: addFriendResult.success ? '#07c160' : '#ff4444' }}>
                {addFriendResult.success ? '操作成功' : addFriendResult.error || '操作失败'}
              </div>
            )}
          </div>
`;

// Insert before the closing tag of the main container
// Find the last occurrence of a significant closing tag pattern
const insertMarkers = [
  '          </div>\n        </div>\n      </div>',
  '        </div>\n      </div>',
];

let inserted = false;
for (const marker of insertMarkers) {
  const idx = content.lastIndexOf(marker);
  if (idx > 0) {
    content = content.slice(0, idx) + addFriendUI + '\n' + content.slice(idx);
    inserted = true;
    break;
  }
}

if (!inserted) {
  // Try a simpler approach - find the last </div> in the return statement
  const returnIdx = content.lastIndexOf('return (');
  if (returnIdx > 0) {
    // Find the matching closing ) at the end
    const endParen = content.lastIndexOf(')');
    if (endParen > returnIdx) {
      content = content.slice(0, endParen) + addFriendUI + '\n    ' + content.slice(endParen);
      inserted = true;
    }
  }
}

if (inserted) {
  fs.writeFileSync(filePath, content, 'utf8');
  console.log('addFriend UI restored in App.tsx');
} else {
  console.log('Could not find insertion point in App.tsx');
}
