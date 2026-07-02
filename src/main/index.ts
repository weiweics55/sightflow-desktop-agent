import { app, shell, BrowserWindow, ipcMain, desktopCapturer, screen, globalShortcut } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { checkAndRequestPermissions } from './permission'
import { getInputSimulator } from '../core/rpa/input-simulator'
import Store from 'electron-store'
import { AIClient, WechatStatus } from '../core/ai-client'
import { DesktopDevice } from '../core/device'
import { ProviderAdapter } from '../core/session-types'
import { CrmClient } from '../core/crm/crm-client'
import { RPADevice } from '../core/rpa-device'
import { BoxSelectDevice } from '../core/box-select-device'
import { RuntimeHost } from '../core/runtime-host'
import {
  createInitialGenericChannelState,
  GenericChannelSession
} from '../core/generic-channel-session'
import { AppType, BoxRegions, CaptureStrategy, isWechatLike } from '../core/rpa/types'
import { runBoxSelectWizard, type WizardStepKey } from './overlay-window'
import {
  BUILTIN_DOUBAO_PROVIDER_ID,
  getBuiltinDoubaoInstalledInfo,
  getBuiltinDoubaoManifestForUi,
  getInstalledProviderManifest,
  installProviderFromUrl,
  InstalledProviderInfo,
  loadBuiltinDoubaoProvider,
  loadInstalledProvider
} from './provider-bundle'
import {
  SkillEngineController,
  SkillPauseResult,
  SkillStartResult,
  startSkillServer,
  stopSkillServer
} from './skill-server'
import {
  listTraceSessions,
  readTraceScreenshot,
  readTraceSession,
  TraceRecorder
} from '../core/trace/trace-recorder'
import { TraceStepInput } from '../core/trace/trace-types'
import { ExperienceStore, NewExperienceCard } from '../core/memory/experience-store'
import { induceCardsFromSession } from '../core/memory/learn-from-session'
import { TaskStore } from '../core/tasks/task-store'
import { TaskScheduler } from '../core/tasks/task-scheduler'
import { TaskExecutor } from '../core/tasks/task-executor'
import { createTask, TaskPriority, TaskType, TaskPayload } from '../core/tasks/task-types'
import { Orchestrator, OperationMode } from '../core/orchestrator'
import { createCrmClient } from '../core/crm'
const StoreClass = typeof Store === 'function' ? Store : ((Store as any).default as typeof Store)

const FIXED_ARK_MODEL = 'doubao-seed-2-0-lite-260215'
const FIXED_ARK_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3'

// 微聊客户端登录后台
const WECHAT_CLIENT_API_BASE_URL = 'http://192.168.110.10:8080'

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
  // 默认抓取策略（仅当 appType 没有 per-app 覆盖时生效）
  defaultCaptureStrategy: CaptureStrategy
  // 每个 appType 独立保存的策略 + 框选区域
  capture: Partial<Record<AppType, PerAppCapture>>
  // 运行模式：auto = 全自动任务编排；assisted = 监控+回复循环（默认）
  operationMode: OperationMode
  // CRM 后端配置（留空走本地 Mock）
  crm: { baseUrl?: string; token?: string }
  // 微聊登录后台（/openApi/wechatClient/login）返回的租户/用户身份，仅本地保存展示/回填用
  auth: {
    companyName?: string
    wechatNo?: string
    tenantId?: string
    userId?: string
    deviceStatus?: unknown
    // 记住密码：勾选时把密码明文存本地用于回填，取消勾选时清除
    rememberPassword?: boolean
    savedPassword?: string
  }
  // 自动化运营参数（对应设计图「设置」面板）
  automation: {
    dailyAddLimit: number // 单日好友添加上限 5~30
    addIntervalMin: number // 添加好友间隔（分钟）
    replyDelaySec: number // 消息回复延迟（秒）
    safetyConfirm: boolean // 自动模式启动前弹确认
  }
}

type ProviderConfigFieldType = 'text' | 'password' | 'url' | 'select' | 'textarea'

type ProviderConfigField = {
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

type ProviderCatalogItem = {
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

type ProviderHubCache = {
  sourceUrl: string
  fetchedAt: string
  providers: ProviderCatalogItem[]
}

type ProviderHubEntry = {
  id?: unknown
  enabled?: unknown
  manifestUrl?: unknown
}

type ProviderHubManifest = {
  id?: unknown
  name?: unknown
  description?: unknown
  version?: unknown
  capabilities?: unknown
  configSchema?: unknown
}

// 默认不连接任何远端智能体仓库（仅内置 doubao）。如需自建仓库，用环境变量覆盖。
const DEFAULT_PROVIDER_HUB_URL = process.env.LINGHU_PROVIDER_HUB_URL || ''
const PROVIDER_HUB_CACHE_KEY = 'providerHubCache'

const settingsStore = new StoreClass({
  name: 'settings',
  defaults: {
    locale: 'zh',
    appType: 'wechat',
    vision: { apiKey: '' },
    chatProvider: {
      manifestUrl: '',
      installed: null,
      config: {}
    },
    defaultCaptureStrategy: 'auto',
    capture: {},
    operationMode: 'auto',
    crm: {},
    auth: {},
    automation: {
      dailyAddLimit: 20,
      addIntervalMin: 10,
      replyDelaySec: 3,
      safetyConfirm: true
    }
  }
})

let runtime: RuntimeHost<ReturnType<typeof createInitialGenericChannelState>> | null = null
let runtimeDevice: DesktopDevice | null = null
let orchestrator: Orchestrator | null = null
let settingsWindow: BrowserWindow | null = null
let memoryWindow: BrowserWindow | null = null

// ── 工作记忆（work-trace + 经验卡片）单例，首次使用时初始化 ──
let traceRecorderInstance: TraceRecorder | null = null
let experienceStoreInstance: ExperienceStore | null = null

// ── 任务调度（持久化队列 + 崩溃恢复）单例 ──
let taskStoreInstance: TaskStore | null = null
let taskSchedulerInstance: TaskScheduler | null = null

/** 把日志广播到所有窗口（沿用 engine:log 通道），供任务调度器复用 UI 日志区。 */
function broadcastEngineLog(
  type: 'thinking' | 'reply' | 'skip' | 'error',
  content: string
): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('engine:log', { type, content })
    }
  }
}

function getTaskStore(): TaskStore {
  if (!taskStoreInstance) {
    taskStoreInstance = new TaskStore()
  }
  return taskStoreInstance
}

function getTaskScheduler(): TaskScheduler {
  if (!taskSchedulerInstance) {
    // 每个任务按其 appType + 当前视觉密钥构建一个 RPADevice（与 action:addFriend 同范式）。
    const executor = new TaskExecutor({
      getDevice: (task) => {
        const settings = normalizeSettings(settingsStore.store)
        const device = new RPADevice()
        device.setAppType(task.appType || settings.appType || 'wechat')
        device.setApiKey(settings.vision.apiKey)
        return device
      },
      getAutomation: () => normalizeSettings(settingsStore.store).automation
    })
    taskSchedulerInstance = new TaskScheduler({
      store: getTaskStore(),
      executor,
      log: (m) => {
        console.log('[TaskScheduler]', m)
        broadcastEngineLog('thinking', m)
      },
      getAutomation: () => normalizeSettings(settingsStore.store).automation
    })
  }
  return taskSchedulerInstance
}

function worktraceBaseDir(): string {
  return join(app.getPath('userData'), 'worktrace')
}

function getTraceRecorder(): TraceRecorder {
  if (!traceRecorderInstance) {
    traceRecorderInstance = new TraceRecorder(worktraceBaseDir())
  }
  return traceRecorderInstance
}

function getExperienceStore(): ExperienceStore {
  if (!experienceStoreInstance) {
    experienceStoreInstance = new ExperienceStore(join(worktraceBaseDir(), 'memory', 'cards.json'))
  }
  return experienceStoreInstance
}

function createWindow(): void {
  const winWidth = 430
  const winHeight = 820
  const { width: sw, height: sh } = screen.getPrimaryDisplay().workAreaSize
  const margin = 16
  const defaultX = sw - winWidth - margin
  const defaultY = Math.round((sh - winHeight) / 2)

  // Create the browser window.
  const mainWindow = new BrowserWindow({
    width: winWidth,
    height: winHeight,
    x: defaultX,
    y: defaultY,
    minWidth: 400,
    minHeight: 720,
    show: false,
    autoHideMenuBar: true,
    // 无边框 + 透明：CSS 层负责圆角和投影，实现真正的圆角浮窗效果。
    frame: false,
    transparent: true,
    icon,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function createSettingsWindow(): void {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show()
    settingsWindow.focus()
    return
  }

  settingsWindow = new BrowserWindow({
    width: 900,
    height: 720,
    minWidth: 860,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 14 },
    backgroundColor: '#0a0b10',
    icon,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  settingsWindow.on('ready-to-show', () => {
    settingsWindow?.show()
  })

  settingsWindow.on('closed', () => {
    settingsWindow = null
  })

  settingsWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    settingsWindow.loadURL(`${process.env['ELECTRON_RENDERER_URL']}?window=settings`)
  } else {
    settingsWindow.loadFile(join(__dirname, '../renderer/index.html'), {
      query: { window: 'settings' }
    })
  }
}

function createMemoryWindow(): void {
  if (memoryWindow && !memoryWindow.isDestroyed()) {
    memoryWindow.show()
    memoryWindow.focus()
    return
  }

  memoryWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 980,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 14 },
    backgroundColor: '#0a0b10',
    icon,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  memoryWindow.on('ready-to-show', () => {
    memoryWindow?.show()
  })

  memoryWindow.on('closed', () => {
    memoryWindow = null
  })

  memoryWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    memoryWindow.loadURL(`${process.env['ELECTRON_RENDERER_URL']}?window=memory`)
  } else {
    memoryWindow.loadFile(join(__dirname, '../renderer/index.html'), {
      query: { window: 'memory' }
    })
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeFieldType(value: unknown, format?: unknown): ProviderConfigFieldType {
  if (value === 'password' || value === 'url' || value === 'select' || value === 'textarea') {
    return value
  }
  if (format === 'password') return 'password'
  if (format === 'uri' || format === 'url') return 'url'
  return 'text'
}

function normalizeOptions(value: unknown): Array<{ label: string; value: string }> | undefined {
  if (!Array.isArray(value)) return undefined
  const options = value
    .map((item) => {
      if (typeof item === 'string') return { label: item, value: item }
      if (!isRecord(item)) return null
      const label = typeof item.label === 'string' ? item.label : String(item.value || '')
      const optionValue = typeof item.value === 'string' ? item.value : ''
      return optionValue ? { label, value: optionValue } : null
    })
    .filter(Boolean) as Array<{ label: string; value: string }>
  return options.length ? options : undefined
}

function normalizeManifestConfigFields(configSchema: unknown): ProviderConfigField[] {
  if (!isRecord(configSchema)) return []

  const required = Array.isArray(configSchema.required)
    ? configSchema.required.filter((key): key is string => typeof key === 'string')
    : []

  if (Array.isArray(configSchema.fields)) {
    return configSchema.fields
      .map((field) => {
        if (!isRecord(field) || typeof field.key !== 'string') return null
        return {
          key: field.key,
          label: typeof field.label === 'string' ? field.label : field.key,
          type: normalizeFieldType(field.type),
          required: field.required === true || required.includes(field.key),
          readonly: field.readonly === true,
          placeholder: typeof field.placeholder === 'string' ? field.placeholder : undefined,
          hint: typeof field.hint === 'string' ? field.hint : undefined,
          defaultValue: typeof field.defaultValue === 'string' ? field.defaultValue : undefined,
          options: normalizeOptions(field.options)
        }
      })
      .filter(Boolean) as ProviderConfigField[]
  }

  if (!isRecord(configSchema.properties)) return []

  return Object.entries(configSchema.properties).map(([key, property]) => {
    const schema = isRecord(property) ? property : {}
    const title = typeof schema.title === 'string' ? schema.title : key
    return {
      key,
      label: title,
      type: normalizeFieldType(schema.type, schema.format),
      required: required.includes(key),
      readonly: schema.readonly === true || schema.readOnly === true,
      placeholder: typeof schema.placeholder === 'string' ? schema.placeholder : undefined,
      hint: typeof schema.description === 'string' ? schema.description : undefined,
      defaultValue: typeof schema.default === 'string' ? schema.default : undefined,
      options: normalizeOptions(schema.enum)
    }
  })
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`)
  }
  return response.json()
}

function getCachedProviderHub(): ProviderHubCache | null {
  const cached = settingsStore.get(PROVIDER_HUB_CACHE_KEY)
  if (!isRecord(cached) || !Array.isArray(cached.providers)) return null
  return cached as ProviderHubCache
}

async function fetchProviderHub(url = DEFAULT_PROVIDER_HUB_URL): Promise<ProviderHubCache> {
  // 未配置远端仓库时，返回空目录（界面只显示内置 doubao），不发起任何外部请求。
  if (!url) {
    const empty = { sourceUrl: '', fetchedAt: new Date().toISOString(), providers: [] }
    settingsStore.set(PROVIDER_HUB_CACHE_KEY, empty)
    return empty
  }

  const hub = await fetchJson(url)
  if (!isRecord(hub) || !Array.isArray(hub.providers)) {
    throw new Error('Provider hub JSON must contain a providers array')
  }

  const providers = await Promise.all(
    (hub.providers as ProviderHubEntry[])
      .filter((entry) => entry?.enabled !== false && typeof entry?.manifestUrl === 'string')
      .map(async (entry) => {
        const manifestUrl = entry.manifestUrl as string
        const manifest = (await fetchJson(manifestUrl)) as ProviderHubManifest
        const id =
          typeof manifest.id === 'string'
            ? manifest.id
            : typeof entry.id === 'string'
              ? entry.id
              : manifestUrl
        const name = typeof manifest.name === 'string' ? manifest.name : id
        const version = typeof manifest.version === 'string' ? manifest.version : '0.0.0'
        const capabilities = Array.isArray(manifest.capabilities)
          ? manifest.capabilities.filter((item): item is string => typeof item === 'string')
          : undefined
        const description =
          typeof manifest.description === 'string' ? manifest.description : undefined

        return {
          id,
          name,
          description,
          version,
          manifestUrl,
          capabilities,
          configSchema: {
            fields: normalizeManifestConfigFields(manifest.configSchema)
          }
        }
      })
  )

  const cache = {
    sourceUrl: url,
    fetchedAt: new Date().toISOString(),
    providers
  }
  settingsStore.set(PROVIDER_HUB_CACHE_KEY, cache)
  return cache
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(async () => {
  // Set app user model id for windows
  electronApp.setAppUserModelId('com.linghu.weichat')

  // 检查和请求 macOS 需要的权限
  await checkAndRequestPermissions()

  // 初始化输入模拟层（硬件 USB 优先，自动降级 RobotJS）
  getInputSimulator().initAsync().catch(err => console.warn('InputSimulator 初始化失败:', err))

  // 任务崩溃恢复：把上次异常退出时未完成的任务重置为 pending；若有待处理任务则启动调度器。
  try {
    const recovered = getTaskStore().recoverInterrupted()
    if (recovered.length > 0) {
      console.log(`[Main] 崩溃恢复: 重置 ${recovered.length} 个未完成任务为 pending，等待手动启动`)
    }
  } catch (err) {
    console.error('[Main] 任务崩溃恢复失败:', err)
  }

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // ── F7 热键：启动/停止引擎 ──
  globalShortcut.register('F7', async () => {
    if (runtime?.isRunning() || orchestrator?.isRunning) {
      console.log('[Main] F7: 停止引擎')
      await stopEngineCore('hotkey_f7')
    } else {
      console.log('[Main] F7: 启动引擎')
      const settings = normalizeSettings(settingsStore.store)
      if (settings.vision.apiKey) {
        await startEngineCore(settings)
      } else {
        console.warn('[Main] F7: 缺少视觉密钥，未启动')
      }
    }
  })

  // IPC test
  ipcMain.on('ping', () => console.log('pong'))

  // ── Settings 持久化 ──
  ipcMain.handle('settings:getAll', async () => {
    return normalizeSettings(settingsStore.store)
  })

  ipcMain.handle('settings:getInputMode', async () => {
    const mode = getInputSimulator().mode
    const labels: Record<string, string> = { hardware: '硬件USB', system: '系统模拟', disabled: '已禁用' }
    return { mode, label: labels[mode] || mode }
  })

  ipcMain.handle('settings:get', async (_event, key: string) => {
    const settings = normalizeSettings(settingsStore.store)
    return (settings as Record<string, any>)[key]
  })

  ipcMain.handle('settings:set', async (_event, data: Record<string, any>) => {
    const current = normalizeSettings(settingsStore.store)
    const next = {
      ...current,
      ...data,
      vision: {
        ...current.vision,
        ...(data.vision || {})
      },
      chatProvider: {
        ...current.chatProvider,
        ...(data.chatProvider || {}),
        config: {
          ...current.chatProvider.config,
          ...(data.chatProvider?.config || {})
        }
      },
      capture: {
        ...current.capture,
        ...(data.capture || {})
      },
      crm: {
        ...current.crm,
        ...(data.crm || {})
      },
      auth: {
        ...current.auth,
        ...(data.auth || {})
      },
      automation: {
        ...current.automation,
        ...(data.automation || {})
      }
    } satisfies AppSettings

    settingsStore.set(next as any)
    return { success: true }
  })

  // ── 微聊客户端登录（真实后台，非 CRM Mock） ──
  ipcMain.handle(
    'auth:login',
    async (
      _event,
      payload: {
        companyName: string
        wechatNo: string
        loginPassword: string
        rememberPassword?: boolean
      }
    ): Promise<{ success: boolean; error?: string; data?: Record<string, unknown> }> => {
      const { companyName, wechatNo, loginPassword } = payload
      let res: Response
      try {
        res = await fetch(`${WECHAT_CLIENT_API_BASE_URL}/openApi/wechatClient/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ companyName, wechatNo, loginPassword })
        })
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e)
        return { success: false, error: `无法连接登录服务：${message}` }
      }

      if (!res.ok) {
        return { success: false, error: `登录接口请求失败（HTTP ${res.status}）` }
      }

      let body: {
        code?: number
        success?: boolean
        data?: { tenantId?: string; userId?: string; deviceStatus?: unknown }
        msg?: string
      }
      try {
        body = await res.json()
      } catch {
        return { success: false, error: '登录接口返回内容无法解析' }
      }

      if (body.code !== 200 || !body.success) {
        return { success: false, error: body.msg || '登录失败' }
      }

      const rememberPassword = payload.rememberPassword === true
      const current = normalizeSettings(settingsStore.store)
      settingsStore.set({
        ...current,
        auth: {
          ...current.auth,
          companyName,
          wechatNo,
          tenantId: body.data?.tenantId,
          userId: body.data?.userId,
          deviceStatus: body.data?.deviceStatus,
          rememberPassword,
          savedPassword: rememberPassword ? loginPassword : undefined
        }
      } as any)

      return { success: true, data: body.data }
    }
  )

  ipcMain.handle('provider:installFromUrl', async (_event, manifestUrl: string) => {
    try {
      const result = await installProviderFromUrl(manifestUrl)
      const current = normalizeSettings(settingsStore.store)
      settingsStore.set({
        ...current,
        chatProvider: {
          ...current.chatProvider,
          manifestUrl,
          installed: result.installed,
          config: withSchemaDefaults(result.manifest.configSchema, current.chatProvider.config)
        }
      } as any)

      return {
        success: true,
        installed: result.installed,
        manifest: result.manifest
      }
    } catch (error: any) {
      return { success: false, error: error?.message || String(error) }
    }
  })

  ipcMain.handle('provider:getInstalled', async () => {
    const settings = normalizeSettings(settingsStore.store)

    // 用户安装过自定义 provider：原样返回
    if (settings.chatProvider.installed) {
      const manifest = await getInstalledProviderManifest(settings.chatProvider.installed)
      return {
        installed: settings.chatProvider.installed,
        manifest,
        isBuiltinDefault: false
      }
    }

    // 没装过 → 回退到内置 doubao（apiKey 字段已剥离，使用视觉密钥）
    const installed = await getBuiltinDoubaoInstalledInfo()
    const manifest = await getBuiltinDoubaoManifestForUi()
    return {
      installed,
      manifest,
      isBuiltinDefault: true
    }
  })

  ipcMain.handle('providerHub:getCatalog', async () => {
    const cached = getCachedProviderHub()
    if (cached) return { success: true, catalog: cached }

    try {
      const catalog = await fetchProviderHub()
      return { success: true, catalog }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      return { success: false, error: message, catalog: null }
    }
  })

  ipcMain.handle('providerHub:update', async () => {
    try {
      const catalog = await fetchProviderHub()
      return { success: true, catalog }
    } catch (error: unknown) {
      const cached = getCachedProviderHub()
      const message = error instanceof Error ? error.message : String(error)
      return { success: false, error: message, catalog: cached }
    }
  })

  ipcMain.handle('settings:open', async () => {
    createSettingsWindow()
    return { success: true }
  })

  // ── 工作记忆：轨迹查询 / 回放 ──
  ipcMain.handle('memory:open', async () => {
    createMemoryWindow()
    return { success: true }
  })

  ipcMain.handle('trace:listSessions', async () => {
    return listTraceSessions(worktraceBaseDir())
  })

  ipcMain.handle('trace:getSession', async (_event, sessionId: string) => {
    if (typeof sessionId !== 'string' || !sessionId) return null
    return readTraceSession(worktraceBaseDir(), sessionId)
  })

  ipcMain.handle(
    'trace:getScreenshot',
    async (_event, sessionId: string, screenshotPath: string) => {
      if (typeof sessionId !== 'string' || typeof screenshotPath !== 'string') return null
      return readTraceScreenshot(worktraceBaseDir(), sessionId, screenshotPath)
    }
  )

  // ── 工作记忆：经验卡片 ──
  ipcMain.handle('memory:listCards', async () => {
    return getExperienceStore().listCards()
  })

  ipcMain.handle('memory:learnFromSession', async (_event, sessionId: string) => {
    try {
      const apiKey = normalizeSettings(settingsStore.store).vision.apiKey
      if (!apiKey) {
        return { success: false, error: '请先在设置中填写视觉接口密钥' }
      }
      const data = await readTraceSession(worktraceBaseDir(), sessionId)
      if (!data || data.steps.length === 0) {
        return { success: false, error: '该轨迹暂无可学习的步骤' }
      }

      const client = new AIClient({
        apiKey,
        model: FIXED_ARK_MODEL,
        baseURL: FIXED_ARK_BASE_URL
      })
      const induced = await induceCardsFromSession(client, data.session, data.steps)
      if (induced.length === 0) {
        return { success: true, cards: [] }
      }

      const cards = getExperienceStore().addCards(
        induced.map((item) => ({
          scenario: item.scenario,
          guidance: item.guidance,
          rationale: item.rationale,
          source: 'agent_summary' as const,
          evidence: { sessionId, stepIds: item.stepIds }
        }))
      )
      return { success: true, cards }
    } catch (error: any) {
      return { success: false, error: error?.message || String(error) }
    }
  })

  ipcMain.handle('memory:addCard', async (_event, input: NewExperienceCard) => {
    if (!input?.scenario?.trim() || !input?.guidance?.trim()) {
      return { success: false, error: '场景和做法不能为空' }
    }
    const source: NewExperienceCard['source'] =
      input.source === 'human_takeover' || input.source === 'manual' ? input.source : 'manual'
    const cards = getExperienceStore().addCards([
      {
        scenario: input.scenario,
        guidance: input.guidance,
        rationale: input.rationale,
        source,
        evidence: input.evidence
      }
    ])
    return { success: true, cards }
  })

  ipcMain.handle('memory:deleteCard', async (_event, cardId: string) => {
    return { success: getExperienceStore().deleteCard(cardId) }
  })

  ipcMain.handle('memory:setCardEnabled', async (_event, cardId: string, enabled: boolean) => {
    return { success: getExperienceStore().setEnabled(cardId, enabled === true) }
  })

  // ── Runtime / Session IPC（沿用 legacy engine:* 通道名） ──
  ipcMain.handle('engine:start', async (_event, config) => {
    const result = await startEngineCore(config)
    if (result.ok) return { success: true }
    return { success: false, error: result.message || result.reason }
  })

  ipcMain.handle('engine:stop', async (_event, reason?: string) => {
    const result = await stopEngineCore(reason || 'ipc_stop')
    if (result.ok) return { success: true }
    return { success: false, error: result.message || result.reason }
  })

  ipcMain.handle('engine:status', async () => {
    return { running: (runtime?.isRunning() || orchestrator?.isRunning) ?? false }
  })

  ipcMain.handle('engine:checkWechat', async () => {
    try {
      const { getWechatWindowInfo } = await import('../core/rpa/window-utils')
      const info = await getWechatWindowInfo('wechat')
      if (!info || !info.bounds || info.bounds.width <= 0) {
        return { ok: false, error: '未检测到微信窗口或微信窗口未前置，请先登录微信并把微信窗口前置' }
      }
      return { ok: true }
    } catch (e: any) {
      return { ok: false, error: e?.message || '窗口检查失败' }
    }
  })

  ipcMain.handle('engine:updateConfig', async (_event, config) => {
    const settings = normalizeSettings(config || settingsStore.store)
    if (runtimeDevice) {
      // setApiKey 在 BoxSelectDevice 上是 no-op，对 RPADevice 才生效。
      runtimeDevice.setApiKey(settings.vision.apiKey)
      runtimeDevice.setAppType(settings.appType)
    }
    if (runtime) {
      runtime.updateAppType(settings.appType)
    }
    return { success: true }
  })

  ipcMain.handle('engine:testConnection', async (_event, config) => {
    const apiKey = config?.apiKey || normalizeSettings(settingsStore.store).vision.apiKey
    const client = new AIClient({
      apiKey,
      model: FIXED_ARK_MODEL,
      baseURL: FIXED_ARK_BASE_URL
    })
    return client.testConnection()
  })

  // ── 添加好友 IPC ──

  ipcMain.handle('action:addFriend', async (_event, searchQuery: string, verifyMessage?: string, remark?: string) => {
    const settings = normalizeSettings(settingsStore.store)
    const appType = 'wechat'

    if (!searchQuery || typeof searchQuery !== 'string') {
      return { success: false, error: '请提供搜索关键词（微信号/手机号）' }
    }

    if (!settings.vision.apiKey) {
      return { success: false, error: '请先在设置中填写视觉接口密钥' }
    }

    try {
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

  // ── 任务调度 IPC ──

  ipcMain.handle(
    'task:enqueue',
    async (
      _event,
      input: { type: TaskType; payload: TaskPayload; appType?: AppType; priority?: TaskPriority }
    ) => {
      if (!input?.type) return { success: false, error: '缺少任务类型' }
      const settings = normalizeSettings(settingsStore.store)
      const task = createTask({
        type: input.type,
        payload: input.payload ?? ({} as TaskPayload),
        appType: input.appType ?? settings.appType,
        priority: input.priority
      })
      // auto 模式运行中：投递到编排器的调度器（与未读任务共用队列+输入锁）。
      if (orchestrator?.isRunning) {
        return { success: orchestrator.enqueueTask(task), task }
      }
      // 未运行时仅入队，不自动启动调度器（通过启动按钮/F7 手动触发）
      const scheduler = getTaskScheduler()
      const ok = scheduler.enqueue(task)
      return { success: ok, task }
    }
  )

  ipcMain.handle('task:list', async () => {
    return getTaskStore().allTasks()
  })

  ipcMain.handle('task:retry', async (_event, taskId: string) => {
    if (!taskId || typeof taskId !== 'string') return { success: false, error: '缺少任务 ID' }
    if (orchestrator?.isRunning) {
      return { success: orchestrator.retryTask(taskId) }
    }
    const scheduler = getTaskScheduler()
    return { success: scheduler.retry(taskId) }
  })

  // ── 运行模式 IPC ──
  ipcMain.handle('mode:get', async () => {
    return { mode: normalizeSettings(settingsStore.store).operationMode }
  })

  ipcMain.handle('mode:set', async (_event, mode: OperationMode) => {
    const next: OperationMode = mode === 'auto' ? 'auto' : 'assisted'
    const current = normalizeSettings(settingsStore.store)
    settingsStore.set({ ...current, operationMode: next } as any)
    return { success: true, mode: next }
  })

  // ── 顶部统计卡数据（今日沟通 / 添加好友 / 待处理 / 好友上限） ──
  ipcMain.handle('stats:get', async () => {
    const settings = normalizeSettings(settingsStore.store)
    const tasks = getTaskStore().allTasks()
    const startOfToday = new Date()
    startOfToday.setHours(0, 0, 0, 0)
    const todayTs = startOfToday.getTime()

    const completedToday = tasks.filter(
      (t) => t.status === 'completed' && (t.completedAt ?? 0) >= todayTs
    )
    const todayChat = completedToday.filter(
      (t) => t.type === 'send_message' || t.type === 'reply_message'
    ).length
    const todayAddFriend = completedToday.filter((t) => t.type === 'add_friend').length
    const pendingTasks = tasks.filter(
      (t) =>
        t.status === 'pending' || t.status === 'retrying' || t.status === 'executing'
    ).length

    return {
      todayChat,
      todayAddFriend,
      pendingTasks,
      addFriendLimit: settings.automation.dailyAddLimit,
      running: (runtime?.isRunning() || orchestrator?.isRunning) ?? false,
      mode: settings.operationMode
    }
  })

  // ── 无边框窗口控制（最小化 / 关闭） ──
  ipcMain.handle('window:minimize', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize()
    return { success: true }
  })

  ipcMain.handle('window:close', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close()
    return { success: true }
  })


  // ── Capture / 框选向导 IPC ──

  ipcMain.handle(
    'capture:openSetupWizard',
    async (_event, args: { appType: AppType; steps?: WizardStepKey[] }) => {
      const settings = normalizeSettings(settingsStore.store)
      const appType = coerceAppType(args?.appType)
      const prefill = settings.capture[appType]?.regions ?? null

      const result = await runBoxSelectWizard({ appType, steps: args?.steps, prefill })
      if (!result.ok || !result.regions) {
        return { success: false, reason: result.reason || 'cancelled' }
      }

      // 持久化区域到 settings.capture[appType]，但保留已有 strategy（默认 'auto'）
      const current = normalizeSettings(settingsStore.store)
      const next: AppSettings = {
        ...current,
        capture: {
          ...current.capture,
          [appType]: {
            strategy: current.capture[appType]?.strategy ?? 'auto',
            regions: result.regions
          }
        }
      }
      settingsStore.set(next as any)
      notifyCaptureRegionsUpdated(appType, result.regions)
      return { success: true, regions: result.regions }
    }
  )

  ipcMain.handle('capture:getRegions', async (_event, appType: AppType) => {
    const settings = normalizeSettings(settingsStore.store)
    return settings.capture[coerceAppType(appType)]?.regions ?? null
  })

  ipcMain.handle('capture:resetRegions', async (_event, appType: AppType) => {
    const current = normalizeSettings(settingsStore.store)
    const key = coerceAppType(appType)
    const next: AppSettings = {
      ...current,
      capture: {
        ...current.capture,
        [key]: { strategy: current.capture[key]?.strategy ?? 'auto', regions: null }
      }
    }
    settingsStore.set(next as any)
    notifyCaptureRegionsUpdated(key, null)
    return { success: true }
  })

  // IPC test
  ipcMain.on('ping', () => console.log('pong'))

  ipcMain.handle('capture-screen', async () => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: 1920, height: 1080 }
      })
      if (sources && sources.length > 0) {
        return sources[0].thumbnail.toDataURL()
      }
      return null
    } catch (error) {
      console.error('Screen capture failed:', error)
      return null
    }
  })

  // ── 测试入口：VLM 并行 vs 串行 ──
  ipcMain.handle('test:vlm-parallel', async () => {
    const apiKey = normalizeSettings(settingsStore.store).vision.apiKey
    if (!apiKey) return { error: '请先在设置中填写视觉接口密钥' }
    const { runVlmParallelTest } = await import('../core/rpa/tests/test-vlm-parallel')
    return await runVlmParallelTest(apiKey, 'wechat')
  })

  // ── Skill HTTP Server（OpenClaw 远程启动 / 暂停接入点） ──
  startSkillServer(skillEngineController)

  createWindow()

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', () => {
  stopSkillServer()
  globalShortcut.unregisterAll()
  // 优雅停止任务调度器 / 自动编排器（fire-and-forget；队列剩余会落 pending，下次启动恢复）。
  void orchestrator?.stop()
  void taskSchedulerInstance?.stop()
})

// ── 引擎启动 / 暂停核心逻辑（IPC 与 Skill HTTP Server 共用） ──

/**
 * 把 VLM 每次调用附带判定的微信界面状态接到 CRM 上报 + 运行日志 + 自动停止——device
 * （RPADevice）和 provider（LocalProvider）各自持有独立的 AIClient，两处都要接，才能
 * 覆盖感知调用和回复生成调用。CRM 上报复用已有的 UI_ANOMALY_ALERT 事件码（此前定义了
 * 但从未真正上报过）；界面异常是边沿触发（见 AIClient），单次异常只会停止一次。
 */
function wireWechatStatusReporting(
  device: DesktopDevice,
  provider: ProviderAdapter,
  crm: CrmClient,
  log: (type: 'thinking' | 'reply' | 'skip' | 'error', content: string) => void
): void {
  const onWechatStatus = (status: WechatStatus): void => {
    void crm
      .reportEvent('UI_ANOMALY_ALERT', { reason: status.reason, detectedAt: status.detectedAt })
      .catch(() => {})
    log('error', `微信状态异常${status.reason ? `：${status.reason}` : ''}，自动停止程序`)
    void stopEngineCore('wechat_ui_anomaly')
  }
  device.setWechatStatusListener?.(onWechatStatus)
  provider.setWechatStatusListener?.(onWechatStatus)
}

async function startEngineCore(rawConfig?: any): Promise<SkillStartResult> {
  if (runtime?.isRunning() || orchestrator?.isRunning) {
    return { ok: false, reason: 'already_running', message: '引擎已在运行中' }
  }

  try {
    const settings = normalizeSettings(rawConfig || settingsStore.store)
    const appType: AppType = settings.appType || 'wechat'
    const startupStrategy = resolveSettingsStrategy(appType, settings)
    const providerNeedsVisionKey =
      !settings.chatProvider.installed ||
      settings.chatProvider.installed.id === BUILTIN_DOUBAO_PROVIDER_ID
    const needsVisionKey = startupStrategy === 'vlm' || providerNeedsVisionKey

    if (needsVisionKey && !settings.vision.apiKey) {
      return { ok: false, reason: 'no_vision_key', message: '请先填写视觉接口密钥' }
    }

    // 没有自定义 provider → 走内置 doubao，使用视觉密钥
    let provider
    if (!settings.chatProvider.installed) {
      const loaded = await loadBuiltinDoubaoProvider({
        ...settings.chatProvider.config,
        apiKey: settings.vision.apiKey
      })
      provider = loaded.provider
    } else {
      const installedManifest = await getInstalledProviderManifest(settings.chatProvider.installed)
      // doubao（无论是用户主动装的还是内置的）apiKey 由视觉密钥共享提供，不强校验
      const isDoubao = settings.chatProvider.installed.id === BUILTIN_DOUBAO_PROVIDER_ID
      const required = (installedManifest?.configSchema?.required || []).filter(
        (key) => !(isDoubao && key === 'apiKey')
      )
      const missing = required.find((key) => {
        const value = settings.chatProvider.config?.[key]
        return value === undefined || value === null || value === ''
      })
      if (missing) {
        return {
          ok: false,
          reason: 'missing_required_field',
          message: `缺少必填配置: ${missing}`
        }
      }

      const effectiveConfig = isDoubao
        ? { ...settings.chatProvider.config, apiKey: settings.vision.apiKey }
        : settings.chatProvider.config

      const loaded = await loadInstalledProvider(settings.chatProvider.installed, effectiveConfig)
      provider = loaded.provider
    }

    const mainWindow = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()) ?? null
    const log = (type: 'thinking' | 'reply' | 'skip' | 'error', content: string): void => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('engine:log', { type, content })
      }
    }

    let device: DesktopDevice
    let strategy: CaptureStrategy
    try {
      const built = await buildDevice(appType, settings, settings.vision.apiKey, log)
      device = built.device
      strategy = built.strategy
    } catch (err: any) {
      const message = err?.message || String(err)
      if (message === 'user_cancelled_box_select_wizard') {
        return { ok: false, reason: 'wizard_cancelled', message: '已取消框选，引擎未启动' }
      }
      throw err
    }
    log('thinking', `已选用抓取策略：${strategy}`)
    runtimeDevice = device

    // ── 自动模式：启动任务编排器（四定时器：窗口变化/未读/CRM拉取/任务处理） ──
    if (settings.operationMode === 'auto') {
      const crm = createCrmClient({
        baseDir: app.getPath('userData'),
        log: (m) => log('thinking', `[CRM] ${m}`),
        config: settings.crm,
        // 用 provider VLM 作为 CRM "智能生成话术" 的本地替身：跑一轮取首个 reply_text。
        generateReply: async (chatBase64) => {
          try {
            for await (const ev of provider.run({ screenshot: chatBase64, appType })) {
              if (ev.type === 'reply_text') return ev.content
              if (ev.type === 'skip' || ev.type === 'error') return undefined
            }
          } catch {
            // ignore，回退固定话术
          }
          return undefined
        }
      })

      // 自动化参数（单日好友上限/添加间隔/回复延迟）改由 CRM 下发，取代本地设置面板手填。
      // 启动时拉取一次并缓存整个运行期；拉不到就阻止启动，不回退硬编码默认值。
      const automationConfig = await crm.fetchAutomationConfig()
      if (!automationConfig) {
        return {
          ok: false,
          reason: 'crm_config_missing',
          message: '无法从 CRM 获取自动化参数（单日好友上限/添加间隔/回复延迟），请先在 CRM 侧配置'
        }
      }
      log(
        'thinking',
        `已从 CRM 获取自动化参数：单日上限${automationConfig.dailyAddLimit} / 添加间隔${automationConfig.addIntervalMin}分钟 / 回复延迟${automationConfig.replyDelaySec}秒`
      )
      wireWechatStatusReporting(device, provider, crm, log)

      // 自动模式独占设备：停掉 M1 手动调度器单例，避免双调度器抢占鼠标。
      await taskSchedulerInstance?.stop()

      orchestrator = new Orchestrator({
        appType,
        device,
        store: getTaskStore(),
        crm,
        log,
        getAutomation: () => automationConfig
      })

      const startRes = await orchestrator.start()
      if (!startRes.success) {
        orchestrator = null
        return { ok: false, reason: 'engine_failed', message: startRes.error || '自动模式启动失败' }
      }
      notifyEngineStateChanged('running')
      return { ok: true }
    }

    // ── 工作记忆：本次执行的所有步骤落成 work-trace 会话 ──
    const recorder = getTraceRecorder()
    recorder.startSession({
      appType,
      engineVersion: app.getVersion(),
      providerId: settings.chatProvider.installed?.id ?? BUILTIN_DOUBAO_PROVIDER_ID,
      model: settings.chatProvider.config?.model || FIXED_ARK_MODEL
    })

    const onTrace = (input: TraceStepInput): void => {
      const step = recorder.record(input)
      if (!step) return

      // 继承闭环：带经验引用的回复成功发送 → 卡片 used/success 计数
      const refs = step.reasoning?.memoryRefs
      if (step.phase === 'act' && step.action?.kind === 'send' && refs?.length) {
        getExperienceStore().recordUsage(refs, step.outcome?.status === 'ok')
      }

      // 实时推给工作记忆窗口
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send('trace:step', { sessionId: step.sessionId, step })
        }
      }
    }

    // 辅助模式：不自动发送，改为上传聊天截图到 CRM 并在日志展示 CRM 建议（人工确认）。
    const crmAssist = createCrmClient({
      baseDir: app.getPath('userData'),
      log: (m) => log('thinking', `[CRM] ${m}`),
      config: settings.crm
    })
    wireWechatStatusReporting(device, provider, crmAssist, log)
    const assistedReplySink = async (text: string, dev: DesktopDevice): Promise<void> => {
      try {
        const shot = await dev.screenshot()
        const ref = await crmAssist.uploadScreenshot(shot, 'assisted_chat')
        log('reply', `[辅助] 已上传 CRM(${ref})，CRM 建议回复：${text}（未自动发送）`)
      } catch (e: any) {
        log('error', `[辅助] 上传 CRM 失败：${e?.message || e}`)
      }
    }

    const channel = new GenericChannelSession(device, assistedReplySink)
    runtime = new RuntimeHost({
      appType,
      channel,
      provider,
      initialState: createInitialGenericChannelState(),
      onLog: log,
      onTrace,
      // [v3.1] 团队经验功能暂时关闭
      // getMemoryCards: () => getExperienceStore().getActiveCardBriefs(),
      onSessionEnd: () => recorder.endSession()
    })

    runtime.startSession().catch((err: any) => {
      console.error('[Main] Runtime session error:', err)
    })

    notifyEngineStateChanged('running')

    return { ok: true }
  } catch (error: any) {
    console.error('[Main] startEngineCore 异常:', error?.message || error, error?.stack)
    return {
      ok: false,
      reason: 'engine_failed',
      message: error?.message || String(error)
    }
  }
}

async function stopEngineCore(stopReason: string): Promise<SkillPauseResult> {
  if (!runtime?.isRunning() && !orchestrator?.isRunning) {
    return { ok: false, reason: 'not_running', message: '引擎未运行' }
  }
  try {
    if (orchestrator?.isRunning) {
      await orchestrator.stop()
      orchestrator = null
    }
    if (runtime?.isRunning()) {
      await runtime.stopSession(stopReason)
    }
    notifyEngineStateChanged('idle')
    return { ok: true }
  } catch (error: any) {
    return {
      ok: false,
      reason: 'pause_failed',
      message: error?.message || String(error)
    }
  }
}

/** 通知 Renderer 引擎状态变化（让 UI 在远程启停时同步切换） */
function notifyEngineStateChanged(status: 'running' | 'idle'): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('engine:state', { status })
    }
  }
}

/** 通知 Renderer：某个 appType 的框选区域被向导/重置更新了，UI 上的 chip 立即重渲染。 */
function notifyCaptureRegionsUpdated(appType: AppType, regions: BoxRegions | null): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('capture:regions-updated', { appType, regions })
    }
  }
}

/**
 * 选取实际生效的 capture strategy。
 * 用户在 settings 里给 appType 显式设置过策略，就用它；否则用全局默认；
 * 全局默认是 'auto' 时，wechat/wework 优先 VLM，其它直接 box-select。
 */
function resolveEffectiveStrategy(
  appType: AppType,
  perAppStrategy: CaptureStrategy,
  defaultStrategy: CaptureStrategy
): CaptureStrategy {
  const effective = perAppStrategy === 'auto' ? defaultStrategy : perAppStrategy
  if (effective === 'auto') {
    return isWechatLike(appType) ? 'vlm' : 'box-select'
  }
  return effective
}

function resolveSettingsStrategy(appType: AppType, settings: AppSettings): CaptureStrategy {
  const perApp = settings.capture[appType] ?? { strategy: 'auto' as CaptureStrategy, regions: null }
  return resolveEffectiveStrategy(appType, perApp.strategy, settings.defaultCaptureStrategy)
}

/**
 * 把 capture 配置 + strategy 解析成具体设备实例。
 * VLM 和 box-select 只决定"如何测量 LayoutCache"，后续运行统一消费 LayoutCache。
 * 本轮不做 VLM 失败自动 fallback；VLM 测量失败由 session bootstrap 报错停止。
 */
async function buildDevice(
  appType: AppType,
  settings: AppSettings,
  apiKey: string,
  log: (type: 'thinking' | 'reply' | 'skip' | 'error', content: string) => void
): Promise<{ device: DesktopDevice; strategy: CaptureStrategy }> {
  const perApp = settings.capture[appType] ?? { strategy: 'auto' as CaptureStrategy, regions: null }
  const effective = resolveSettingsStrategy(appType, settings)

  if (effective === 'vlm') {
    const rpa = new RPADevice()
    rpa.setAppType(appType)
    rpa.setApiKey(apiKey)
    return { device: rpa, strategy: 'vlm' }
  }

  // box-select 路线：缺区域则拉向导
  let regions = perApp.regions
  if (!regions) {
    log('thinking', `首次配置 ${appType}：请框选 3 个关键区域`)
    const wizardResult = await runBoxSelectWizard({ appType, prefill: null })
    if (!wizardResult.ok || !wizardResult.regions) {
      throw new Error('user_cancelled_box_select_wizard')
    }
    regions = wizardResult.regions
    persistRegionsAndStickyStrategy(appType, regions, perApp.strategy)
  }
  return { device: new BoxSelectDevice(regions), strategy: 'box-select' }
}

/** 把向导产出的 regions 写回 settings，并保留当前策略配置。 */
function persistRegionsAndStickyStrategy(
  appType: AppType,
  regions: BoxRegions,
  strategy: CaptureStrategy
): void {
  const current = normalizeSettings(settingsStore.store)
  const next: AppSettings = {
    ...current,
    capture: {
      ...current.capture,
      [appType]: { strategy, regions }
    }
  }
  settingsStore.set(next as any)
  notifyCaptureRegionsUpdated(appType, regions)
}

const skillEngineController: SkillEngineController = {
  start: () => startEngineCore(),
  pause: () => stopEngineCore('skill_pause'),
  isRunning: () => (runtime?.isRunning() || orchestrator?.isRunning) ?? false
}

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.

const VALID_APP_TYPES: AppType[] = [
  'wechat',
  'wework',
  'dingtalk',
  'lark',
  'slack',
  'telegram',
  'generic'
]
const VALID_CAPTURE_STRATEGIES: CaptureStrategy[] = ['auto', 'vlm', 'box-select']

function coerceAppType(raw: unknown): AppType {
  return typeof raw === 'string' && (VALID_APP_TYPES as string[]).includes(raw)
    ? (raw as AppType)
    : 'wechat'
}

function coerceStrategy(raw: unknown, fallback: CaptureStrategy = 'auto'): CaptureStrategy {
  return typeof raw === 'string' && (VALID_CAPTURE_STRATEGIES as string[]).includes(raw)
    ? (raw as CaptureStrategy)
    : fallback
}

function coerceRect(raw: unknown): BoxRegions['contactList'] | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const x = Number(r.x),
    y = Number(r.y),
    w = Number(r.width),
    h = Number(r.height)
  if (![x, y, w, h].every((n) => Number.isFinite(n))) return null
  return { x, y, width: w, height: h }
}

function coerceRegions(raw: unknown): BoxRegions | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const contactList = coerceRect(r.contactList)
  const chatMain = coerceRect(r.chatMain)
  const inputBox = coerceRect(r.inputBox)
  if (!contactList || !chatMain || !inputBox) return null
  return {
    contactList,
    chatMain,
    inputBox,
    unreadIndicator: coerceRect(r.unreadIndicator),
    displayId: typeof r.displayId === 'number' ? r.displayId : undefined,
    scaleFactor: typeof r.scaleFactor === 'number' ? r.scaleFactor : undefined,
    capturedAt: typeof r.capturedAt === 'number' ? r.capturedAt : Date.now()
  }
}

function normalizeCapture(raw: unknown): Partial<Record<AppType, PerAppCapture>> {
  const out: Partial<Record<AppType, PerAppCapture>> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const key of VALID_APP_TYPES) {
    const value = (raw as Record<string, unknown>)[key]
    if (!value || typeof value !== 'object') continue
    const v = value as Record<string, unknown>
    out[key] = {
      strategy: coerceStrategy(v.strategy),
      regions: coerceRegions(v.regions)
    }
  }
  return out
}

function normalizeSettings(raw: any): AppSettings {
  const oldApiKey = typeof raw?.apiKey === 'string' ? raw.apiKey : ''
  const oldModel = typeof raw?.model === 'string' && raw.model ? raw.model : FIXED_ARK_MODEL
  const oldSystemPrompt = typeof raw?.systemPrompt === 'string' ? raw.systemPrompt : ''
  const rawProviderConfig =
    raw?.chatProvider?.config && typeof raw.chatProvider.config === 'object'
      ? { ...raw.chatProvider.config }
      : {}

  // Keep arbitrary provider config keys, and only backfill legacy volcengine fields for old persisted settings.
  if (rawProviderConfig.apiKey === undefined && oldApiKey) {
    rawProviderConfig.apiKey = oldApiKey
  }
  if (rawProviderConfig.model === undefined && oldModel) {
    rawProviderConfig.model = oldModel
  }
  if (rawProviderConfig.systemPrompt === undefined && oldSystemPrompt) {
    rawProviderConfig.systemPrompt = oldSystemPrompt
  }

  return {
    locale: raw?.locale === 'en' ? 'en' : 'zh',
    appType: coerceAppType(raw?.appType),
    vision: {
      apiKey: raw?.vision?.apiKey || oldApiKey || ''
    },
    chatProvider: {
      manifestUrl: raw?.chatProvider?.manifestUrl || raw?.providerManifestUrl || '',
      installed: raw?.chatProvider?.installed || null,
      config: rawProviderConfig
    },
    defaultCaptureStrategy: coerceStrategy(raw?.defaultCaptureStrategy, 'auto'),
    capture: normalizeCapture(raw?.capture),
    operationMode: raw?.operationMode === 'assisted' ? 'assisted' : 'auto',
    crm: {
      baseUrl: typeof raw?.crm?.baseUrl === 'string' ? raw.crm.baseUrl : undefined,
      token: typeof raw?.crm?.token === 'string' ? raw.crm.token : undefined
    },
    auth: {
      companyName: typeof raw?.auth?.companyName === 'string' ? raw.auth.companyName : undefined,
      wechatNo: typeof raw?.auth?.wechatNo === 'string' ? raw.auth.wechatNo : undefined,
      tenantId: typeof raw?.auth?.tenantId === 'string' ? raw.auth.tenantId : undefined,
      userId: typeof raw?.auth?.userId === 'string' ? raw.auth.userId : undefined,
      deviceStatus: raw?.auth?.deviceStatus,
      rememberPassword: raw?.auth?.rememberPassword === true,
      savedPassword: typeof raw?.auth?.savedPassword === 'string' ? raw.auth.savedPassword : undefined
    },
    automation: {
      dailyAddLimit: clampNumber(raw?.automation?.dailyAddLimit, 5, 30, 20),
      addIntervalMin: clampNumber(raw?.automation?.addIntervalMin, 0, 1440, 10),
      replyDelaySec: clampNumber(raw?.automation?.replyDelaySec, 0, 600, 3),
      safetyConfirm: raw?.automation?.safetyConfirm !== false
    }
  }
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function withSchemaDefaults(
  schema: { properties: Record<string, { default?: unknown }> },
  current: Record<string, any>
): Record<string, any> {
  const next = { ...current }
  for (const [key, field] of Object.entries(schema.properties || {})) {
    if (next[key] === undefined && field.default !== undefined) {
      next[key] = field.default
    }
  }
  return next
}
