// scripts/patch-settings-panel.js
const fs = require('fs');

let content = fs.readFileSync('src/renderer/src/App.tsx', 'utf8');

// 1. Add state vars after existing useState in SettingsPanel
const marker1 = 'const [testing, setTesting] = useState(false)';
const newStates = `
  const [addFriendSearch, setAddFriendSearch] = useState('')
  const [addFriendVerify, setAddFriendVerify] = useState('')
  const [addFriendRemark, setAddFriendRemark] = useState('')
  const [addFriendLoading, setAddFriendLoading] = useState(false)
  const [addFriendResult, setAddFriendResult] = useState(null)`;
content = content.replace(marker1, marker1 + newStates);

// 2. Find handleTestConnection and add handleAddFriend after it
const marker2 = 'const handleTestConnection = useCallback(async () => {';
const handleAddFriend = `
  const handleAddFriend = useCallback(async () => {
    if (!addFriendSearch.trim()) return
    setAddFriendLoading(true)
    setAddFriendResult(null)
    try {
      const result = await window.electron?.invoke('action:addFriend', addFriendSearch.trim(), addFriendVerify.trim(), addFriendRemark.trim())
      setAddFriendResult(result)
    } catch (e) {
      setAddFriendResult({ success: false, error: String(e) })
    } finally {
      setAddFriendLoading(false)
    }
  }, [addFriendSearch, addFriendVerify, addFriendRemark])

  `;
const idx2 = content.indexOf(marker2);
if (idx2 > 0) {
  content = content.slice(0, idx2) + handleAddFriend + content.slice(idx2);
}

// 3. Add UI before the closing of SettingsPanel
const marker3 = '          </button>\n        </div>\n      </div>\n    </div>\n  )\n}';
const addFriendUI = `
      </div>

      <div className="settings-card">
        <div className="settings-card-title">添加好友</div>
        <input
          className="input"
          value={addFriendSearch}
          onChange={(e) => setAddFriendSearch(e.target.value)}
          placeholder="微信号/手机号"
        />
        <input
          className="input"
          value={addFriendVerify}
          onChange={(e) => setAddFriendVerify(e.target.value)}
          placeholder="验证消息（可选）"
          style={{ marginTop: 8 }}
        />
        <input
          className="input"
          value={addFriendRemark}
          onChange={(e) => setAddFriendRemark(e.target.value)}
          placeholder="备注（可选）"
          style={{ marginTop: 8 }}
        />
        <button
          className="btn btn-primary"
          onClick={handleAddFriend}
          disabled={!addFriendSearch || addFriendLoading}
          style={{ marginTop: 8, width: '100%' }}
        >
          {addFriendLoading ? '处理中...' : '添加好友'}
        </button>
        {addFriendResult && (
          <div style={{
            marginTop: 8, padding: 8, borderRadius: 4,
            background: addFriendResult.success ? '#07c16020' : '#ff444420',
            color: addFriendResult.success ? '#07c160' : '#ff4444'
          }}>
            {addFriendResult.success ? '操作成功' : (addFriendResult.error || '操作失败')}
          </div>
        )}
      </div>
    </div>
  )\n}`;

if (content.includes(marker3)) {
  content = content.replace(marker3, addFriendUI);
  fs.writeFileSync('src/renderer/src/App.tsx', content, 'utf8');
  console.log('SettingsPanel patched with addFriend UI');
} else {
  console.log('Marker3 not found, trying CRLF...');
  const marker3crlf = marker3.replace(/\n/g, '\r\n');
  if (content.includes(marker3crlf)) {
    content = content.replace(marker3crlf, addFriendUI.replace(/\n/g, '\r\n'));
    fs.writeFileSync('src/renderer/src/App.tsx', content, 'utf8');
    console.log('SettingsPanel patched (CRLF mode)');
  } else {
    console.log('Cannot find insertion point');
  }
}
