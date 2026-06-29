const fs = require('fs');

const addFriendComponent = `
function AddFriendFloatingBtn() {
  const searchRef = React.useRef(null)
  const verifyRef = React.useRef(null)
  const remarkRef = React.useRef(null)
  const [busy, setBusy] = React.useState(false)
  const [msg, setMsg] = React.useState('')

  const go = async () => {
    const query = searchRef.current?.value?.trim()
    if (!query || busy) return
    setBusy(true)
    setMsg('')
    try {
      const result = await window.electron.invoke('action:addFriend',
        query,
        verifyRef.current?.value?.trim() || '',
        remarkRef.current?.value?.trim() || ''
      )
      setMsg(result.success ? 'OK' : (result.error || 'FAIL'))
    } catch (e) {
      setMsg(String(e))
    } finally {
      setBusy(false)
    }
  }

  return React.createElement('div', {
    style: { position: 'fixed', bottom: 16, right: 16, zIndex: 9999, background: '#1a1a2e', padding: 12, borderRadius: 8, width: 220 }
  },
    React.createElement('div', { style: { color: '#e0e0e0', fontSize: 13, fontWeight: 600, marginBottom: 8 } }, '添加好友'),
    React.createElement('input', { ref: searchRef, placeholder: '微信号/手机号', style: { width: '100%', padding: 6, marginBottom: 6, borderRadius: 4, border: '1px solid #333', background: '#16213e', color: '#fff', fontSize: 12 } }),
    React.createElement('input', { ref: verifyRef, placeholder: '验证消息', style: { width: '100%', padding: 6, marginBottom: 6, borderRadius: 4, border: '1px solid #333', background: '#16213e', color: '#fff', fontSize: 12 } }),
    React.createElement('input', { ref: remarkRef, placeholder: '备注', style: { width: '100%', padding: 6, marginBottom: 8, borderRadius: 4, border: '1px solid #333', background: '#16213e', color: '#fff', fontSize: 12 } }),
    React.createElement('button', { onClick: go, style: { width: '100%', padding: '6px 12px', borderRadius: 4, border: 'none', background: '#07c160', color: '#fff', cursor: 'pointer', fontSize: 13 } }, busy ? '处理中...' : '添加好友'),
    msg ? React.createElement('div', { style: { marginTop: 6, fontSize: 12, color: msg === 'OK' ? '#07c160' : '#ff4444' } }, msg) : null
  )
}
`;

let content = fs.readFileSync('src/renderer/src/App.tsx', 'utf8');

// Insert before 'export default App'
const marker = 'export default App';
content = content.replace(marker, addFriendComponent + '\n' + marker);

fs.writeFileSync('src/renderer/src/App.tsx', content, 'utf8');
console.log('AddFriendFloatingBtn inserted');
