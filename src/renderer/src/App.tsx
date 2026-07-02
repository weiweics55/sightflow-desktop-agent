import { useState, useCallback, useRef, useEffect, useMemo } from 'react'
import { t } from './i18n'
import MemoryWindow from './MemoryWindow'
import './index.css'
import './linghu.css'

interface LogEntry {
  time: string
  type: 'thinking' | 'reply' | 'skip' | 'error'
  content: string
}

type EngineStatus = 'idle' | 'running' | 'error'
type SettingsSection = 'base' | 'agent'
type AppType = 'wechat' | 'wework' | 'dingtalk' | 'lark' | 'slack' | 'telegram' | 'generic'

type CaptureStrategy = 'auto' | 'vlm' | 'box-select'

interface ScreenRect {
  x: number
  y: number
  width: number
  height: number
}

interface BoxRegions {
  contactList: ScreenRect
  chatMain: ScreenRect
  inputBox: ScreenRect
  unreadIndicator: ScreenRect | null
  displayId?: number
  scaleFactor?: number
  capturedAt: number
}

type OperationMode = 'auto' | 'assisted'

const OPERATION_MODE_LABELS: Record<OperationMode, string> = {
  assisted: '辅助模式',
  auto: '自动模式'
}

type TaskType = 'add_friend' | 'send_message' | 'reply_message' | 'remark_switch'
type TaskStatus = 'pending' | 'executing' | 'retrying' | 'completed' | 'failed'
type RemarkPrefix = 'A' | 'R' | 'Y'

interface TaskItemView {
  id: string
  type: TaskType
  status: TaskStatus
  payload: {
    target?: string
    message?: string
    leadId?: string
    oldPrefix?: RemarkPrefix
    newPrefix?: RemarkPrefix
  }
  lastError?: string
  createdAt: number
}

const TASK_TYPE_LABELS: Record<TaskType, string> = {
  add_friend: '加好友',
  send_message: '主动咨询',
  reply_message: '回复消息',
  remark_switch: '切换备注'
}

const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  pending: '待处理',
  executing: '执行中',
  retrying: '重试中',
  completed: '已完成',
  failed: '失败'
}

const TASK_STATUS_COLORS: Record<TaskStatus, string> = {
  pending: '#94a3b8',
  executing: 'var(--lh-blue)',
  retrying: 'var(--lh-orange)',
  completed: 'var(--lh-green)',
  failed: 'var(--lh-red)'
}

interface InstalledProviderInfo {
  id: string
  name: string
  version: string
  entryFile: string
  installedAt: string
}

type ProviderConfigFieldType = 'text' | 'password' | 'url' | 'select' | 'textarea'

interface ProviderConfigField {
  key: string
  label: string
  type: ProviderConfigFieldType
  required?: boolean
  readonly?: boolean
  placeholder?: string
  hint?: string
  defaultValue?: string
  options?: Array<{ label: string; value: string }>
}

interface ProviderCatalogItem {
  id: string
  name: string
  description?: string
  version: string
  manifestUrl: string
  capabilities?: string[]
  configSchema: {
    fields: ProviderConfigField[]
  }
}

interface ProviderHubCache {
  sourceUrl: string
  fetchedAt: string
  providers: ProviderCatalogItem[]
}

interface ProviderHubResult {
  success: boolean
  error?: string
  catalog?: ProviderHubCache | null
}

interface PerAppCapture {
  strategy: CaptureStrategy
  regions: BoxRegions | null
}

interface AppSettings {
  locale: 'zh' | 'en'
  appType: AppType
  vision: {
    apiKey: string
  }
  chatProvider: {
    manifestUrl: string
    installed: InstalledProviderInfo | null
    config: Record<string, any>
  }
  defaultCaptureStrategy: CaptureStrategy
  capture: Partial<Record<AppType, PerAppCapture>>
  operationMode?: OperationMode
  crm?: { baseUrl?: string; token?: string }
  auth?: {
    companyName?: string
    wechatNo?: string
    tenantId?: string
    userId?: string
    deviceStatus?: unknown
    rememberPassword?: boolean
    savedPassword?: string
  }
  automation?: {
    dailyAddLimit: number
    addIntervalMin: number
    replyDelaySec: number
    safetyConfirm: boolean
  }
}

const BUILTIN_PROVIDER_CATALOG: ProviderCatalogItem[] = [
  {
    id: 'doubao',
    name: '豆包 Seed',
    description: '本地内置聊天 Provider，使用基础配置中的火山方舟密钥。',
    version: '1.0.0',
    manifestUrl: 'builtin://doubao',
    capabilities: ['chat'],
    configSchema: {
      fields: [
        {
          key: 'apiKey',
          label: 'API Key',
          type: 'password',
          required: true,
          placeholder: '输入火山方舟 API Key'
        },
        {
          key: 'model',
          label: '模型',
          type: 'text',
          required: true,
          readonly: true,
          defaultValue: 'doubao-seed-2-0-lite-260428'
        },
        {
          key: 'baseURL',
          label: 'Base URL',
          type: 'url',
          placeholder: 'https://ark.cn-beijing.volces.com/api/v3'
        },
        {
          key: 'systemPrompt',
          label: '系统提示词',
          type: 'textarea',
          placeholder: '你是一个微信自动回复助手。根据截图中的聊天内容，生成合适的回复...'
        }
      ]
    }
  }
]

const RefreshIcon = (): React.JSX.Element => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M21 12a9 9 0 0 1-15.1 6.6" />
    <path d="M3 12A9 9 0 0 1 18.1 5.4" />
    <path d="M18 2v4h-4" />
    <path d="M6 22v-4h4" />
  </svg>
)

function App() {
  const windowKind = new URLSearchParams(window.location.search).get('window')

  if (windowKind === 'settings') {
    return (
      <div className="app settings-window">
        <SettingsWindow />
        <Toast />
      </div>
    )
  }

  if (windowKind === 'memory') {
    return (
      <div className="app settings-window">
        <MemoryWindow />
        <Toast />
      </div>
    )
  }

  return <DesktopApp />
}

// 灵狐微聊AI 桌面端主控（浅色，对照 界面UI/ 设计图）：登录 → 主页 → 设置弹层
function DesktopApp(): React.JSX.Element {
  const [loggedIn, setLoggedIn] = useState(false)
  const [account, setAccount] = useState('')

  return (
    <div className="lh-root">
      <div className="lh-window-card">
        {loggedIn ? (
          <MainView account={account} />
        ) : (
          <LoginView
            onLogin={(acc) => {
              setAccount(acc)
              setLoggedIn(true)
            }}
          />
        )}
      </div>
      <LhToast />
    </div>
  )
}

const APP_VERSION = 'v1.0.0'
const APP_BUILD = '2026.06.23'

const LogoMark = ({ size = 40 }: { size?: number }): React.JSX.Element => (
  <svg width={size * 0.46} height={size * 0.46} viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2">
    <rect x="3" y="3" width="18" height="18" rx="3" />
    <path d="M3 3l18 18M21 3L3 21" />
  </svg>
)

function LoginView({ onLogin }: { onLogin: (account: string) => void }): React.JSX.Element {
  const [account, setAccount] = useState('')
  const [password, setPassword] = useState('')
  const [company, setCompany] = useState('')
  const [rememberPassword, setRememberPassword] = useState(false)
  const [busy, setBusy] = useState(false)

  // 回填上次登录成功保存的公司名称/账号，勾选过"记住密码"时一并回填密码。
  useEffect(() => {
    void (async () => {
      const settings = (await window.electron?.invoke('settings:getAll')) as AppSettings | undefined
      if (settings?.auth?.companyName) setCompany(settings.auth.companyName)
      if (settings?.auth?.wechatNo) setAccount(settings.auth.wechatNo)
      if (settings?.auth?.rememberPassword) {
        setRememberPassword(true)
        if (settings.auth.savedPassword) setPassword(settings.auth.savedPassword)
      }
    })()
  }, [])

  const handleLogin = useCallback(async () => {
    if (!company.trim()) {
      showToast('请输入公司名称', 'error')
      return
    }
    if (!account.trim()) {
      showToast('请输入销售账号', 'error')
      return
    }
    if (!password.trim()) {
      showToast('请输入登录密码', 'error')
      return
    }
    setBusy(true)
    try {
      const result = (await window.electron?.invoke('auth:login', {
        companyName: company.trim(),
        wechatNo: account.trim(),
        loginPassword: password,
        rememberPassword
      })) as { success: boolean; error?: string } | undefined
      if (!result?.success) {
        showToast(result?.error || '登录失败', 'error')
        return
      }
      onLogin(account.trim())
    } finally {
      setBusy(false)
    }
  }, [account, company, password, rememberPassword, onLogin])

  return (
    <div className="lh-login">
      <div className="lh-login-top lh-drag">
        <div className="lh-mini-logo">
          <LogoMark size={44} />
        </div>
        <div className="lh-no-drag">
          <h3>灵狐微聊AI</h3>
          <p>桌面客户端</p>
        </div>
        <div style={{ marginLeft: 'auto' }} className="lh-no-drag">
          <button className="lh-winbtn close" onClick={() => window.electron?.invoke('window:close')}>
            <CloseGlyph />
          </button>
        </div>
      </div>

      <div className="lh-login-hero">
        <div className="lh-logo">
          <LogoMark size={84} />
        </div>
        <h1>灵狐微聊AI</h1>
        <p>关联灵狐SaaS销售账号登录</p>
      </div>

      <div className="lh-login-form">
        <div>
          <label className="lh-label">公司名称</label>
          <input
            className="lh-input"
            value={company}
            onChange={(e) => setCompany(e.target.value)}
            placeholder="公司名称"
            disabled={busy}
          />
        </div>
        <div>
          <label className="lh-label">销售账号</label>
          <input
            className="lh-input"
            value={account}
            onChange={(e) => setAccount(e.target.value)}
            placeholder="销售账号"
            disabled={busy}
          />
        </div>
        <div>
          <label className="lh-label">登录密码</label>
          <input
            className="lh-input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="登录密码"
            disabled={busy}
            onKeyDown={(e) => e.key === 'Enter' && handleLogin()}
          />
        </div>
        <label className="lh-checkbox-row">
          <input
            type="checkbox"
            checked={rememberPassword}
            onChange={(e) => setRememberPassword(e.target.checked)}
            disabled={busy}
          />
          记住密码
        </label>
        <button
          className="lh-btn lh-btn-primary"
          style={{ height: 54, marginTop: 14 }}
          onClick={handleLogin}
          disabled={busy}
        >
          {busy ? '登 录 中...' : '登  录'}
        </button>
      </div>

      <div className="lh-login-footer">
        灵狐微聊AI Desktop {APP_VERSION} · Build {APP_BUILD}
      </div>
    </div>
  )
}

interface StatsView {
  todayChat: number
  todayAddFriend: number
  pendingTasks: number
  addFriendLimit: number
  running: boolean
  mode: OperationMode
}

function MainView({ account }: { account: string }): React.JSX.Element {
  const [status, setStatus] = useState<EngineStatus>('idle')
  const [mode, setMode] = useState<OperationMode>('auto')
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [stats, setStats] = useState<StatsView>({
    todayChat: 0,
    todayAddFriend: 0,
    pendingTasks: 0,
    addFriendLimit: 20,
    running: false,
    mode: 'auto'
  })
  const [showSettings, setShowSettings] = useState(false)
  const [safetyConfirm, setSafetyConfirm] = useState(true)
  const [showStartConfirm, setShowStartConfirm] = useState(false)
  const logRef = useRef<HTMLDivElement>(null)

  const addLog = useCallback((type: LogEntry['type'], content: string) => {
    const time = new Date().toLocaleTimeString('en-US', { hour12: false })
    setLogs((prev) => [...prev.slice(-199), { time, type, content }])
  }, [])

  // 初次加载：模式 + 安全确认（目标应用固定为微信）
  useEffect(() => {
    void (async () => {
      const settings = (await window.electron?.invoke('settings:getAll')) as AppSettings | undefined
      setMode(settings?.operationMode || 'auto')
      setSafetyConfirm(settings?.automation?.safetyConfirm !== false)
      // 目标应用固定为微信
      if (settings?.appType !== 'wechat') {
        await window.electron?.invoke('settings:set', { appType: 'wechat' })
      }
      addLog('reply', '灵狐微聊AI 已启动 v1.0')
      const inputMode = (await window.electron?.invoke('settings:getInputMode')) as
        | { mode: string; label: string }
        | undefined
      addLog('thinking', `输入模式：${inputMode?.label || '系统软件'}`)
      addLog('thinking', `当前模式：${settings?.operationMode === 'auto' ? '自动' : '辅助'} · 等待启动`)
    })()
  }, [addLog])

  // 引擎日志 + 状态 + 统计轮询
  useEffect(() => {
    const off1 = window.electron?.on('engine:log', (data: { type: string; content: string }) => {
      addLog(data.type as LogEntry['type'], data.content)
      if (data.type === 'error' && data.content.includes('引擎无法启动')) setStatus('error')
    })
    const off2 = window.electron?.on('engine:state', (data: { status: 'running' | 'idle' }) => {
      setStatus(data.status === 'running' ? 'running' : 'idle')
    })
    const pull = async (): Promise<void> => {
      const s = (await window.electron?.invoke('stats:get')) as StatsView | undefined
      if (s) setStats(s)
    }
    void pull()
    const id = window.setInterval(() => void pull(), 3000)
    return () => {
      off1?.()
      off2?.()
      window.clearInterval(id)
    }
  }, [addLog])

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [logs])

  const handleModeChange = useCallback(
    async (next: OperationMode) => {
      if (status === 'running' || next === mode) return
      setMode(next)
      await window.electron?.invoke('mode:set', next)
      showToast(`已切换：${OPERATION_MODE_LABELS[next]}`, 'success')
      addLog(
        'thinking',
        next === 'assisted' ? '切换至：辅助模式（AI生成建议，手动发送）' : '切换至：自动模式（全自动任务编排）'
      )
    },
    [status, mode, addLog]
  )

  const doStart = useCallback(async () => {
    // 延迟 3 秒，给用户确认时间
    showToast('即将启动...', 'success')
    addLog('thinking', '准备启动，3 秒后开始执行...')
    setStatus('running') // 按钮显示启动中
    await new Promise((r) => setTimeout(r, 3000))

    // 检查微信窗口状态
    addLog('thinking', '正在检查微信窗口状态...')
    const wechatCheck = (await window.electron?.invoke('engine:checkWechat')) as
      | { ok: boolean; error?: string }
      | undefined
    if (!wechatCheck?.ok) {
      setStatus('idle')
      const msg = wechatCheck?.error || '微信窗口未检测到'
      addLog('error', `启动失败：${msg}`)
      showToast(msg, 'error')
      return
    }
    addLog('thinking', `微信窗口状态正常，正在启动引擎...`)

    const settings = (await window.electron?.invoke('settings:getAll')) as AppSettings | undefined
    console.log('[App] settings:getAll 返回:', JSON.stringify({ hasVision: !!settings?.vision, hasApiKey: !!settings?.vision?.apiKey, apiKeyLen: settings?.vision?.apiKey?.length }))
    addLog('thinking', `配置检查: vision=${!!settings?.vision}, apiKey=${!!settings?.vision?.apiKey}, len=${settings?.vision?.apiKey?.length || 0}`)
    if (!settings?.vision?.apiKey) {
      setStatus('idle')
      addLog('error', '启动失败：请先在设置中配置视觉接口密钥')
      showToast('请先在设置页配置AI视觉密钥', 'error')
      return
    }
    addLog('thinking', `视觉密钥已配置 (${settings.vision.apiKey.slice(0, 6)}...)，正在启动...`)
    let result: { success?: boolean; error?: string } | undefined
    try {
      result = (await window.electron?.invoke('engine:start', settings)) as
        | { success: boolean; error?: string }
        | undefined
    } catch (e: any) {
      setStatus('idle')
      addLog('error', `引擎启动异常：${e?.message || e}`)
      showToast(`启动异常：${e?.message || '未知错误'}`, 'error')
      return
    }
    if (result?.success) {
      setStatus('running')
      showToast('已启动', 'success')
    } else {
      setStatus('error')
      showToast(result?.error || '启动失败', 'error')
    }
  }, [addLog])

  const handleStartStop = useCallback(async () => {
    if (status === 'running') {
      await window.electron?.invoke('engine:stop')
      setStatus('idle')
      showToast('已停止', 'success')
      return
    }

    if (safetyConfirm) {
      setShowStartConfirm(true)
      return
    }
    await doStart()
  }, [status, safetyConfirm, doStart])

  const statusText = status === 'running' ? '运行中' : status === 'error' ? '已停止' : '等待中'
  const statusColor = status === 'running' ? 'var(--lh-green)' : status === 'error' ? 'var(--lh-red)' : 'var(--lh-orange)'
  const avatarLetter = (account || '灵').slice(0, 1).toUpperCase()
  const recentIdx = logs.length - 1

  return (
    <div className="lh-main">
      {/* 头部 */}
      <div className="lh-header lh-drag">
        <div className="lh-avatar">
          {avatarLetter}
          <span className="lh-status-dot" style={{ background: statusColor }} />
        </div>
        <div className="lh-header-text">
          <div className="lh-sub">灵狐微聊AI</div>
          <div className="lh-title">{statusText}</div>
        </div>
        <div className="lh-winbtns lh-no-drag">
          <button className="lh-winbtn" onClick={() => window.electron?.invoke('window:minimize')}>
            <MinGlyph />
          </button>
          <button className="lh-winbtn close" onClick={() => window.electron?.invoke('window:close')}>
            <CloseGlyph />
          </button>
        </div>
      </div>

      {/* 统计卡 */}
      <div className="lh-stats">
        <StatCard value={stats.todayChat} label="今日沟通" color="var(--lh-blue)" />
        <StatCard value={stats.todayAddFriend} label="添加好友" color="var(--lh-orange)" />
        <StatCard value={stats.pendingTasks} label="待处理" color="var(--lh-red)" />
        <StatCard
          value={`${stats.todayAddFriend}/${stats.addFriendLimit}`}
          label="好友上限"
          color="var(--lh-green)"
        />
      </div>

      {/* 模式切换 */}
      <div className="lh-segment">
        {(['auto', 'assisted'] as OperationMode[]).map((m) => (
          <button
            key={m}
            className={mode === m ? 'active' : ''}
            onClick={() => handleModeChange(m)}
            disabled={status === 'running'}
          >
            {OPERATION_MODE_LABELS[m]}
          </button>
        ))}
      </div>

      {/* 运行日志 */}
      <div className="lh-log">
        <div className="lh-log-head">
          <span className="lh-log-title">运行日志</span>
          <span className="lh-log-meta">
            <span>共 {logs.length} 条</span>
            <button className="lh-log-clear" onClick={() => setLogs([])}>
              清空
            </button>
          </span>
        </div>
        <div className="lh-log-body" ref={logRef}>
          {logs.length === 0 ? (
            <div className="lh-log-empty">暂无日志</div>
          ) : (
            logs.map((entry, i) => (
              <div
                className={`lh-log-row type-${entry.type} ${i === recentIdx ? 'recent' : ''}`}
                key={i}
              >
                <span className="lh-log-time">{entry.time}</span>
                <span className="lh-log-text">{entry.content}</span>
              </div>
            ))
          )}
        </div>
      </div>

      {/* 底部操作 */}
      <div className="lh-bottom">
        <button
          className={`lh-btn lh-btn-primary lh-btn-start ${status === 'running' ? 'running' : ''}`}
          onClick={handleStartStop}
        >
          {status === 'running' ? <StopGlyph /> : <PlayGlyph />}
          {status === 'running' ? '停止 (F7)' : '启动 (F7)'}
        </button>
        <button className="lh-btn lh-btn-ghost lh-btn-settings" onClick={() => setShowSettings(true)}>
          <GearGlyph />
          设置
        </button>
      </div>

      {showSettings && (
        <SettingsSheet
          onClose={() => setShowSettings(false)}
          onSafetyConfirmChange={setSafetyConfirm}
        />
      )}

      {showStartConfirm && (
        <div className="lh-confirm-mask" onClick={() => setShowStartConfirm(false)}>
          <div className="lh-confirm-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="lh-confirm-title">确定要启动{OPERATION_MODE_LABELS[mode]}吗？</div>
            <div className="lh-confirm-body">
              {mode === 'auto'
                ? '启动后将自动检测未读消息并收发微信消息，请确认微信账号与聊天状态已准备好。'
                : '启动后将监控聊天变化并生成回复建议，需人工确认后才会发送，请确认微信账号与聊天状态已准备好。'}
            </div>
            <div className="lh-confirm-actions">
              <button className="lh-btn lh-btn-ghost" onClick={() => setShowStartConfirm(false)}>
                取消
              </button>
              <button
                className="lh-btn lh-btn-primary"
                onClick={() => {
                  setShowStartConfirm(false)
                  void doStart()
                }}
              >
                确定启动
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function StatCard({
  value,
  label,
  color
}: {
  value: number | string
  label: string
  color: string
}): React.JSX.Element {
  return (
    <div className="lh-stat">
      <div className="lh-stat-num" style={{ color }}>
        {value}
      </div>
      <div className="lh-stat-label">{label}</div>
    </div>
  )
}

function SettingsSheet({
  onClose,
  onSafetyConfirmChange
}: {
  onClose: () => void
  onSafetyConfirmChange: (v: boolean) => void
}): React.JSX.Element {
  const [dailyAddLimit, setDailyAddLimit] = useState(20)
  const [addIntervalMin, setAddIntervalMin] = useState(10)
  const [replyDelaySec, setReplyDelaySec] = useState(3)
  const [safety, setSafety] = useState(true)

  // 手动任务
  const [tasks, setTasks] = useState<TaskItemView[]>([])
  const [taskType, setTaskType] = useState<TaskType>('add_friend')
  const [target, setTarget] = useState('')
  const [taskMessage, setTaskMessage] = useState('')
  const [remark, setRemark] = useState('')
  const [verifyMessage, setVerifyMessage] = useState('')
  const [leadId, setLeadId] = useState('')
  const [oldPrefix, setOldPrefix] = useState<RemarkPrefix>('A')
  const [newPrefix, setNewPrefix] = useState<RemarkPrefix>('R')
  const [appointmentDetail, setAppointmentDetail] = useState('')
  const [enqueuing, setEnqueuing] = useState(false)

  useEffect(() => {
    void (async () => {
      const settings = (await window.electron?.invoke('settings:getAll')) as AppSettings | undefined
      const a = settings?.automation
      if (a) {
        setDailyAddLimit(a.dailyAddLimit ?? 20)
        setAddIntervalMin(a.addIntervalMin ?? 10)
        setReplyDelaySec(a.replyDelaySec ?? 3)
        setSafety(a.safetyConfirm !== false)
      }
    })()
  }, [])

  const reloadTasks = useCallback(async () => {
    const list = (await window.electron?.invoke('task:list')) as TaskItemView[] | undefined
    setTasks(list ?? [])
  }, [])

  useEffect(() => {
    void reloadTasks()
    const id = window.setInterval(() => void reloadTasks(), 3000)
    return () => window.clearInterval(id)
  }, [reloadTasks])

  const handleEnqueue = useCallback(async () => {
    if (taskType === 'remark_switch') {
      if (!leadId.trim()) {
        showToast('切换备注需填写线索 ID', 'error')
        return
      }
    } else if (!target.trim()) {
      return
    }
    if (taskType === 'send_message' && !taskMessage.trim()) {
      showToast('主动咨询需填写消息内容', 'error')
      return
    }
    setEnqueuing(true)
    try {
      const payload =
        taskType === 'add_friend'
          ? {
              target: target.trim(),
              remark: remark.trim() || undefined,
              verifyMessage: verifyMessage.trim() || undefined
            }
          : taskType === 'remark_switch'
            ? {
                leadId: leadId.trim(),
                oldPrefix,
                newPrefix,
                appointmentDetail: appointmentDetail.trim() || undefined
              }
            : { target: target.trim(), message: taskMessage.trim() }
      const r = (await window.electron?.invoke('task:enqueue', { type: taskType, payload })) as
        | { success: boolean; error?: string }
        | undefined
      if (r?.success) {
        showToast('任务已入队', 'success')
        setTarget('')
        setTaskMessage('')
        setRemark('')
        setVerifyMessage('')
        setLeadId('')
        setAppointmentDetail('')
        void reloadTasks()
      } else {
        showToast(r?.error || '入队失败', 'error')
      }
    } finally {
      setEnqueuing(false)
    }
  }, [
    taskType,
    target,
    taskMessage,
    remark,
    verifyMessage,
    leadId,
    oldPrefix,
    newPrefix,
    appointmentDetail,
    reloadTasks
  ])

  const handleRetry = useCallback(
    async (id: string) => {
      await window.electron?.invoke('task:retry', id)
      void reloadTasks()
    },
    [reloadTasks]
  )

  const handleSave = useCallback(async () => {
    await window.electron?.invoke('settings:set', {
      appType: 'wechat', // 目标应用固定为微信
      automation: { dailyAddLimit, addIntervalMin, replyDelaySec, safetyConfirm: safety }
    })
    onSafetyConfirmChange(safety)
    showToast('设置已保存', 'success')
    onClose()
  }, [dailyAddLimit, addIntervalMin, replyDelaySec, safety, onClose, onSafetyConfirmChange])

  return (
    <div className="lh-sheet-mask" onClick={onClose}>
      <div className="lh-sheet" onClick={(e) => e.stopPropagation()}>
        <h2>⚙ 设置</h2>

        <div className="lh-field">
          <div className="lh-field-title">手动任务</div>
          <div className="lh-field-hint">手动添加好友、主动咨询或切换备注，加入任务队列执行（用于测试）</div>
          <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
            <select
              className="lh-input"
              style={{ flex: '0 0 110px' }}
              value={taskType}
              onChange={(e) => setTaskType(e.target.value as TaskType)}
              disabled={enqueuing}
            >
              <option value="add_friend">加好友</option>
              <option value="send_message">主动咨询</option>
              <option value="remark_switch">切换备注</option>
            </select>
            {taskType !== 'remark_switch' && (
              <input
                className="lh-input"
                style={{ flex: 1 }}
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                placeholder="目标（微信号/手机号/备注名）"
                disabled={enqueuing}
              />
            )}
          </div>
          {taskType === 'add_friend' && (
            <>
              <input
                className="lh-input"
                style={{ marginBottom: 8 }}
                value={remark}
                onChange={(e) => setRemark(e.target.value)}
                placeholder="备注（可选，如 A-L001）"
                disabled={enqueuing}
              />
              <input
                className="lh-input"
                style={{ marginBottom: 8 }}
                value={verifyMessage}
                onChange={(e) => setVerifyMessage(e.target.value)}
                placeholder="申请话术（可选，发送给对方的验证消息）"
                disabled={enqueuing}
              />
            </>
          )}
          {taskType === 'send_message' && (
            <input
              className="lh-input"
              style={{ marginBottom: 8 }}
              value={taskMessage}
              onChange={(e) => setTaskMessage(e.target.value)}
              placeholder="咨询话术内容"
              disabled={enqueuing}
            />
          )}
          {taskType === 'remark_switch' && (
            <>
              <input
                className="lh-input"
                style={{ marginBottom: 8 }}
                value={leadId}
                onChange={(e) => setLeadId(e.target.value)}
                placeholder="线索 ID（如 L001）"
                disabled={enqueuing}
              />
              <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                <select
                  className="lh-input"
                  style={{ flex: 1 }}
                  value={oldPrefix}
                  onChange={(e) => setOldPrefix(e.target.value as RemarkPrefix)}
                  disabled={enqueuing}
                >
                  <option value="A">当前前缀 A-（AI跟进）</option>
                  <option value="Y">当前前缀 Y-（已预约到店）</option>
                  <option value="R">当前前缀 R-（人工跟进）</option>
                </select>
                <select
                  className="lh-input"
                  style={{ flex: 1 }}
                  value={newPrefix}
                  onChange={(e) => setNewPrefix(e.target.value as RemarkPrefix)}
                  disabled={enqueuing}
                >
                  <option value="R">切换为 R-（人工跟进）</option>
                  <option value="Y">切换为 Y-（已预约到店）</option>
                  <option value="A">切换为 A-（AI跟进）</option>
                </select>
              </div>
              <input
                className="lh-input"
                style={{ marginBottom: 8 }}
                value={appointmentDetail}
                onChange={(e) => setAppointmentDetail(e.target.value)}
                placeholder="预约详情话术（可选，切换成功后发送）"
                disabled={enqueuing}
              />
            </>
          )}
          <button
            className="lh-btn lh-btn-primary"
            style={{ width: '100%' }}
            onClick={handleEnqueue}
            disabled={(taskType === 'remark_switch' ? !leadId.trim() : !target.trim()) || enqueuing}
          >
            {enqueuing ? '入队中...' : '加入任务队列'}
          </button>

          {tasks.length > 0 && (
            <div style={{ marginTop: 12, maxHeight: 168, overflowY: 'auto' }}>
              {tasks.slice(0, 30).map((task) => (
                <div className="lh-task-row" key={task.id} title={task.lastError || ''}>
                  <span
                    className="lh-task-dot"
                    style={{ background: TASK_STATUS_COLORS[task.status] }}
                  />
                  <span style={{ flex: '0 0 56px' }}>{TASK_TYPE_LABELS[task.type]}</span>
                  <span
                    style={{
                      flex: 1,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    {task.payload?.target ||
                      task.payload?.message ||
                      (task.payload?.leadId
                        ? `${task.payload.oldPrefix ?? 'A'}→${task.payload.newPrefix ?? 'R'} ${task.payload.leadId}`
                        : '—')}
                  </span>
                  <span style={{ color: TASK_STATUS_COLORS[task.status] }}>
                    {TASK_STATUS_LABELS[task.status]}
                  </span>
                  {task.status === 'failed' && (
                    <button className="lh-task-retry" onClick={() => handleRetry(task.id)}>
                      重试
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="lh-field">
          <div className="lh-field-title">单日好友添加上限</div>
          <div className="lh-field-hint">5~30人/天，默认20，防止触发微信风控</div>
          <div className="lh-slider-wrap">
            <input
              className="lh-slider"
              type="range"
              min={5}
              max={30}
              value={dailyAddLimit}
              onChange={(e) => setDailyAddLimit(Number(e.target.value))}
            />
            <span className="lh-slider-val">{dailyAddLimit}</span>
          </div>
          <div className="lh-slider-ticks">
            {[5, 10, 15, 20, 25, 30].map((n) => (
              <span key={n}>{n}</span>
            ))}
          </div>
        </div>

        <div className="lh-field">
          <div className="lh-field-title">添加好友间隔</div>
          <div className="lh-field-hint">两次添加之间的等待时间，模拟真人操作节奏</div>
          <div className="lh-row" style={{ justifyContent: 'flex-start', gap: 14 }}>
            <input
              className="lh-num"
              type="number"
              value={addIntervalMin}
              onChange={(e) => setAddIntervalMin(Number(e.target.value))}
            />
            <span className="lh-unit">分钟</span>
          </div>
        </div>

        <div className="lh-field">
          <div className="lh-field-title">消息回复延迟</div>
          <div className="lh-field-hint">收到消息后延迟回复，模拟真人阅读时间</div>
          <div className="lh-row" style={{ justifyContent: 'flex-start', gap: 14 }}>
            <input
              className="lh-num"
              type="number"
              value={replyDelaySec}
              onChange={(e) => setReplyDelaySec(Number(e.target.value))}
            />
            <span className="lh-unit">秒</span>
          </div>
        </div>

        <div className="lh-field">
          <div className="lh-row">
            <div>
              <div className="lh-field-title">启动安全确认</div>
              <div className="lh-field-hint" style={{ marginBottom: 0 }}>
                自动模式启动前弹出确认提示
              </div>
            </div>
            <button
              className={`lh-switch ${safety ? 'on' : ''}`}
              onClick={() => setSafety((v) => !v)}
              aria-label="启动安全确认"
            />
          </div>
        </div>

        <div className="lh-sheet-actions">
          <button className="lh-btn lh-btn-primary" onClick={handleSave}>
            保存设置
          </button>
          <button className="lh-btn lh-btn-text" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </div>
  )
}

// 浅色主题 Toast（仅主窗口；设置/记忆窗口仍用深色 Toast）
function LhToast(): React.JSX.Element {
  const [visible, setVisible] = useState(false)
  const [message, setMessage] = useState('')
  const [type, setType] = useState<'success' | 'error'>('success')
  const timerRef = useRef<number | undefined>(undefined)

  _showToast = useCallback((msg: string, ty: 'success' | 'error') => {
    setMessage(msg)
    setType(ty)
    setVisible(true)
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setVisible(false), 2500)
  }, [])

  return <div className={`lh-toast ${type} ${visible ? 'show' : ''}`}>{message}</div>
}

const PlayGlyph = (): React.JSX.Element => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
    <path d="M8 5.14v14l11-7-11-7z" />
  </svg>
)
const StopGlyph = (): React.JSX.Element => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
    <rect x="6" y="6" width="12" height="12" rx="2" />
  </svg>
)
const GearGlyph = (): React.JSX.Element => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
  </svg>
)
const MinGlyph = (): React.JSX.Element => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <rect x="5" y="5" width="14" height="14" rx="2" />
  </svg>
)
const CloseGlyph = (): React.JSX.Element => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>
)

function SettingsWindow(): React.JSX.Element {
  const [section, setSection] = useState<SettingsSection>('base')

  return (
    <div className="settings-shell">
      <aside className="settings-sidebar">
        <div className="settings-sidebar-brand">
          <span className="lh-brand-badge">
            <LogoMark size={30} />
          </span>
          <span>灵狐微聊AI</span>
        </div>
        <button
          className={`settings-nav-item ${section === 'base' ? 'active' : ''}`}
          onClick={() => setSection('base')}
        >
          基础配置
        </button>
        <button
          className={`settings-nav-item ${section === 'agent' ? 'active' : ''}`}
          onClick={() => setSection('agent')}
        >
          智能体
        </button>
      </aside>

      <main className="settings-main">
        {section === 'base' ? <SettingsPanel /> : <AgentPanel />}
      </main>
    </div>
  )
}

function SettingsPanel() {
  const [visionApiKey, setVisionApiKey] = useState('')
  const [testing, setTesting] = useState(false)

  useEffect(() => {
    const load = async () => {
      const settings = (await window.electron?.invoke('settings:getAll')) as AppSettings | undefined
      if (settings) {
        setVisionApiKey(settings.vision?.apiKey || '')
      }
    }

    void load()
  }, [])

  const handleSaveVision = useCallback(async () => {
    const payload: Partial<AppSettings> = {
      vision: { apiKey: visionApiKey }
    }
    await window.electron?.invoke('settings:set', payload)
    await window.electron?.invoke('engine:updateConfig', {
      ...((await window.electron?.invoke('settings:getAll')) as AppSettings),
      ...payload,
      vision: { apiKey: visionApiKey }
    })
    showToast(t('settings.saved'), 'success')
  }, [visionApiKey])

  const handleTestConnection = useCallback(async () => {
    if (!visionApiKey) return
    setTesting(true)
    try {
      const result = await window.electron?.invoke('engine:testConnection', {
        apiKey: visionApiKey
      })
      if (result?.success) {
        showToast(t('settings.testConnection.success'), 'success')
      } else {
        showToast(`${t('settings.testConnection.fail')}: ${result?.error || ''}`, 'error')
      }
    } catch (e: any) {
      showToast(`${t('settings.testConnection.fail')}: ${e.message}`, 'error')
    } finally {
      setTesting(false)
    }
  }, [visionApiKey])

  return (
    <div className="settings-page slide-up">
      <div className="settings-page-header">
        <div>
          <h1>基础配置</h1>
          <p>维护桌面端运行所需的基础参数。</p>
        </div>
      </div>

      <div className="card base-settings-card">
        <div className="card-title">{t('settings.vision')}</div>

        <div className="form-group">
          <label className="form-label">{t('settings.visionApiKey')}</label>
          <input
            className="form-input"
            type="password"
            value={visionApiKey}
            onChange={(e) => setVisionApiKey(e.target.value)}
            placeholder={t('settings.visionApiKey.placeholder')}
            autoComplete="off"
          />
          <div className="form-hint">{t('settings.visionApiKey.hint')}</div>
        </div>

        <div className="form-group">
          <label className="form-label">{t('settings.visionModel')}</label>
          <input className="form-input" value="doubao-seed-2-0-lite-260215" disabled />
        </div>

        <div className="form-group">
          <label className="form-label">{t('settings.visionBaseUrl')}</label>
          <input className="form-input" value="https://ark.cn-beijing.volces.com/api/v3" disabled />
        </div>

        <div style={{ display: 'flex', gap: 8 }}>
          <button
            className="btn btn-secondary"
            onClick={handleTestConnection}
            disabled={!visionApiKey || testing}
          >
            {testing ? t('settings.testConnection.testing') : t('settings.testConnection')}
          </button>
          <button className="btn btn-primary" onClick={handleSaveVision} style={{ flex: 1 }}>
            {t('settings.saveVision')}
          </button>
        </div>
      </div>
    </div>
  )
}

function AgentPanel(): React.JSX.Element {
  const [catalog, setCatalog] = useState<ProviderCatalogItem[]>(BUILTIN_PROVIDER_CATALOG)
  const [selectedId, setSelectedId] = useState(BUILTIN_PROVIDER_CATALOG[0]?.id || '')
  const [activeId, setActiveId] = useState('doubao')
  const [providerDrafts, setProviderDrafts] = useState<Record<string, Record<string, string>>>({})
  const [currentSettings, setCurrentSettings] = useState<AppSettings | null>(null)
  const [loadingCatalog, setLoadingCatalog] = useState(false)
  const [updatingCatalog, setUpdatingCatalog] = useState(false)
  const selectedProvider = catalog.find((provider) => provider.id === selectedId) || catalog[0]

  const loadSettingsAndCatalog = useCallback(async (forceUpdate: boolean) => {
    setLoadingCatalog(!forceUpdate)
    setUpdatingCatalog(forceUpdate)
    try {
      const [settings, result] = await Promise.all([
        window.electron?.invoke('settings:getAll') as Promise<AppSettings | undefined>,
        window.electron?.invoke(forceUpdate ? 'providerHub:update' : 'providerHub:getCatalog') as Promise<ProviderHubResult>
      ])

      const nextCatalog = mergeProviderCatalog(result?.catalog?.providers || [])
      const nextActiveId = settings?.chatProvider?.installed?.id || 'doubao'
      setCatalog(nextCatalog)
      setCurrentSettings(settings || null)
      setActiveId(nextActiveId)
      setSelectedId((current) => current || nextActiveId || BUILTIN_PROVIDER_CATALOG[0]?.id || nextCatalog[0]?.id || '')
      setProviderDrafts((prev) => ({
        ...prev,
        doubao: {
          ...getProviderDefaults(BUILTIN_PROVIDER_CATALOG[0]),
          ...(prev.doubao || {}),
          ...(!settings?.chatProvider?.installed ? settings?.chatProvider?.config || {} : {}),
          apiKey: prev.doubao?.apiKey || settings?.vision?.apiKey || ''
        },
        [nextActiveId]: {
          ...getProviderDefaults(nextCatalog.find((provider) => provider.id === nextActiveId)),
          ...(prev[nextActiveId] || {}),
          ...(settings?.chatProvider?.config || {})
        }
      }))

      if (result && !result.success) {
        showToast(`智能体列表加载失败: ${result.error || ''}`, 'error')
      } else if (forceUpdate) {
        showToast('智能体列表已更新', 'success')
      }
    } finally {
      setLoadingCatalog(false)
      setUpdatingCatalog(false)
    }
  }, [])

  useEffect(() => {
    void loadSettingsAndCatalog(false)
  }, [loadSettingsAndCatalog])

  const selectedValues = useMemo(
    () => getProviderValues(providerDrafts, selectedProvider, currentSettings),
    [currentSettings, providerDrafts, selectedProvider]
  )

  const setProviderValue = useCallback(
    (fieldKey: string, value: string) => {
      if (!selectedProvider) return
      setProviderDrafts((prev) => ({
        ...prev,
        [selectedProvider.id]: {
          ...getProviderValues(prev, selectedProvider, currentSettings),
          [fieldKey]: value
        }
      }))
    },
    [currentSettings, selectedProvider]
  )

  const persistProvider = useCallback(
    async (provider: ProviderCatalogItem, values: Record<string, string>) => {
      const missing = getMissingRequiredFields(provider, values)
      if (missing.length > 0) {
        showToast(`缺少必填项: ${missing.join('、')}`, 'error')
        return false
      }

      if (provider.id === 'doubao') {
        const { apiKey, ...providerConfig } = values
        await window.electron?.invoke('settings:set', {
          vision: { apiKey },
          chatProvider: {
            manifestUrl: '',
            installed: null,
            config: providerConfig
          }
        })
        const settings = (await window.electron?.invoke('settings:getAll')) as AppSettings
        await window.electron?.invoke('engine:updateConfig', settings)
        setCurrentSettings(settings)
        setActiveId('doubao')
        return true
      }

      const installResult = await window.electron?.invoke('provider:installFromUrl', provider.manifestUrl)
      if (!installResult?.success) {
        showToast(installResult?.error || '智能体安装失败', 'error')
        return false
      }

      await window.electron?.invoke('settings:set', {
        chatProvider: {
          manifestUrl: provider.manifestUrl,
          installed: installResult.installed,
          config: values
        }
      })
      const settings = (await window.electron?.invoke('settings:getAll')) as AppSettings
      await window.electron?.invoke('engine:updateConfig', settings)
      setCurrentSettings(settings)
      setActiveId(provider.id)
      return true
    },
    []
  )

  const handleSaveConfig = useCallback(async () => {
    if (!selectedProvider) return
    const ok = await persistProvider(selectedProvider, selectedValues)
    if (ok) showToast('智能体配置已保存', 'success')
  }, [persistProvider, selectedProvider, selectedValues])

  const handleActivate = useCallback(async () => {
    if (!selectedProvider) return
    const ok = await persistProvider(selectedProvider, selectedValues)
    if (ok) showToast('已切换当前智能体', 'success')
  }, [persistProvider, selectedProvider, selectedValues])

  return (
    <div className="settings-page slide-up">
      <div className="settings-page-header">
        <div>
          <div className="settings-title-row">
            <h1>智能体</h1>
            <button
              className="icon-action refresh-action"
              onClick={() => loadSettingsAndCatalog(true)}
              disabled={updatingCatalog}
              title={updatingCatalog ? '更新中...' : '更新列表'}
              aria-label={updatingCatalog ? '更新中' : '更新智能体列表'}
            >
              <span className={updatingCatalog ? 'refresh-icon spinning' : 'refresh-icon'}>
                <RefreshIcon />
              </span>
            </button>
            {updatingCatalog ? <span className="inline-status">更新中...</span> : null}
          </div>
          <p>选择负责聊天分析和内容生成的智能体，并维护各自配置。</p>
        </div>
      </div>

      {loadingCatalog ? (
        <div className="provider-hub-meta">
          <span className="spinner" />
          正在加载远端智能体列表
        </div>
      ) : null}

      <div className="provider-layout">
        <div className="provider-list">
          {!loadingCatalog && catalog.length === 0 ? (
            <div className="provider-empty">暂无可用智能体，请点击更新列表。</div>
          ) : null}
          {catalog.map((provider) => {
            const description = provider.description || provider.name
            const active = activeId === provider.id

            return (
              <button
                key={provider.id}
                className={`provider-card ${selectedId === provider.id ? 'selected' : ''}`}
                onClick={() => setSelectedId(provider.id)}
              >
                <div className="provider-card-top">
                  <span className="provider-name">{provider.name}</span>
                  {active ? (
                    <span className="provider-status" title="当前启用" aria-label="当前启用">
                      <span className="provider-status-dot" />
                      启用中
                    </span>
                  ) : null}
                </div>
                <div className="provider-desc" title={description}>
                  {description}
                </div>
                <div className="provider-version">v{provider.version}</div>
              </button>
            )
          })}
        </div>

        <div className="card provider-config-card">
          {selectedProvider ? (
            <>
              <div className="provider-config-header">
                <div>
                  <div className="card-title">智能体配置</div>
                  <h2>{selectedProvider.name}</h2>
                </div>
                <span className="provider-version">v{selectedProvider.version}</span>
              </div>

              {selectedProvider.configSchema.fields.map((field) => (
                <ProviderFieldInput
                  key={field.key}
                  field={field}
                  value={selectedValues[field.key] || ''}
                  onChange={(value) => setProviderValue(field.key, value)}
                />
              ))}

              <div className="provider-actions">
                <button className="btn btn-secondary" onClick={handleSaveConfig}>
                  保存配置
                </button>
                <button className="btn btn-primary" onClick={handleActivate}>
                  启用此智能体
                </button>
              </div>
            </>
          ) : (
            <div className="provider-empty">没有选中的智能体。</div>
          )}
        </div>
      </div>
    </div>
  )
}

function ProviderFieldInput({
  field,
  value,
  onChange
}: {
  field: ProviderConfigField
  value: string
  onChange: (value: string) => void
}): React.JSX.Element {
  return (
    <div className="form-group">
      <label className="form-label">
        {field.label}
        {field.required ? <span className="required-mark"> *</span> : null}
      </label>
      {field.type === 'textarea' ? (
        <textarea
          className="form-input"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={field.placeholder}
          rows={4}
          readOnly={field.readonly}
        />
      ) : field.type === 'select' ? (
        <select
          className="form-input"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={field.readonly}
        >
          {(field.options || []).map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      ) : (
        <input
          className="form-input"
          type={field.type === 'password' ? 'password' : field.type === 'url' ? 'url' : 'text'}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={field.placeholder}
          autoComplete="off"
          readOnly={field.readonly}
        />
      )}
      {field.hint ? <div className="form-hint">{field.hint}</div> : null}
    </div>
  )
}

function mergeProviderCatalog(remoteProviders: ProviderCatalogItem[]): ProviderCatalogItem[] {
  const remoteOnly = remoteProviders.filter(
    (provider) => !BUILTIN_PROVIDER_CATALOG.some((builtin) => builtin.id === provider.id)
  )
  return [...BUILTIN_PROVIDER_CATALOG, ...remoteOnly]
}

function getProviderDefaults(provider: ProviderCatalogItem | undefined): Record<string, string> {
  if (!provider) return {}
  return provider.configSchema.fields.reduce<Record<string, string>>((acc, field) => {
    acc[field.key] = field.defaultValue || ''
    return acc
  }, {})
}

function getProviderValues(
  drafts: Record<string, Record<string, string>>,
  provider: ProviderCatalogItem | undefined,
  settings: AppSettings | null
): Record<string, string> {
  if (!provider) return {}
  const defaults = getProviderDefaults(provider)
  if (provider.id === 'doubao') {
    return {
      ...defaults,
      ...(settings?.chatProvider.installed ? {} : settings?.chatProvider.config || {}),
      apiKey: drafts.doubao?.apiKey || settings?.vision.apiKey || '',
      ...(drafts.doubao || {})
    }
  }
  return {
    ...defaults,
    ...(settings?.chatProvider.installed?.id === provider.id ? settings.chatProvider.config : {}),
    ...(drafts[provider.id] || {})
  }
}

function getMissingRequiredFields(
  provider: ProviderCatalogItem,
  values: Record<string, string>
): string[] {
  return provider.configSchema.fields
    .filter((field) => field.required && !values[field.key]?.trim())
    .map((field) => field.label)
}

let _showToast: ((msg: string, type: 'success' | 'error') => void) | null = null

export function showToast(msg: string, type: 'success' | 'error') {
  _showToast?.(msg, type)
}

function Toast() {
  const [visible, setVisible] = useState(false)
  const [message, setMessage] = useState('')
  const [type, setType] = useState<'success' | 'error'>('success')
  const timerRef = useRef<number | undefined>(undefined)

  _showToast = useCallback((msg: string, t: 'success' | 'error') => {
    setMessage(msg)
    setType(t)
    setVisible(true)
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setVisible(false), 2500)
  }, [])

  return <div className={`toast ${type} ${visible ? 'show' : ''}`}>{message}</div>
}

export default App
