# 灵狐微聊AI v3.1 — sightflow-desktop-agent 落地文档

> 文档版本：v1.0  
> 最后更新：2026-06-29  
> 关联：C# 蓝图 `E:\Source\C#\灵狐微聊\灵狐微聊\` D01–D08 + 需求变更说明书

## 目标

在现有 TS/Electron VLM RPA 项目 `sightflow-desktop-agent` 上落地 v3.1 业务能力（A-/R- 人机分流、预约到店转人工、运行状态心跳、消息监听增强）。

## 现状基线（已具备，复用而非重写）

- **任务内核** `src/core/tasks/`：`task-types.ts`（7 类任务 + 优先级/状态）、`task-store.ts`（electron-store 持久化 + 崩溃恢复）、`task-scheduler.ts`（优先级队列+去重+重试退避+优雅关闭）、`task-executor.ts`（映射到 device 能力 + CRM 事件回调）。
- **CRM** `src/core/crm/`：`CrmClient` 接口（7 方法 + 事件/心跳/语音占位），`MockCrmClient`（落盘 jsonl）。
- **编排器** `src/core/orchestrator.ts`：auto 模式 4 定时器（心跳 60s / 窗口变化 5s / 未读 3s / 调度器 CRM 拉取 30s + 处理 2s）。
- **设备** `src/core/device.ts`（`DesktopDevice` 接口 18 方法）+ `rpa-device.ts` 实现。
- **质量门**：`npm run check` = typecheck + lint:core(linghu) + vitest；`npm run build` 为发布门。

## 范围决策

- **CR-01 语音采集暂搁置**（仅保留 `voice_process` 类型 + `uploadVoice?` 占位 + 转人工兜底）。
- **CRM 保持 Mock + 扩展契约**（新增 heartbeat / voice 上传占位 / 事件码上报），不实现真实 HttpCrmClient。
- 按「难度低、代码改动低」优先排序推进。

---

## CR ↔ Phase ↔ 文件 ↔ 单测 追溯表

| CR | Phase | 功能 | 核心文件 | 单测 |
|----|-------|------|---------|------|
| — | 0 | vitest + check 门 | `vitest.config.ts`, `package.json` | `remark.test.ts`(占位) |
| CR-06 | 1 | 契约类型扩展 | `task-types.ts`, `events.ts`, `crm-client.ts`, `mock-crm-client.ts` | `task-types.test.ts`, `events.test.ts` |
| CR-02 | 2 | A-备注写入+前缀解析 | `remark.ts`, `task-executor.ts`, `orchestrator.ts` | `remark.test.ts` |
| CR-04 | 3 | 60s 心跳 | `heartbeat.ts`, `orchestrator.ts`, `task-scheduler.ts`, `device.ts`, `rpa-device.ts` | `heartbeat.test.ts` |
| CR-05 | 4 | R-跳过闸门 | `vision-utils.ts`(detectRemarkPrefix), `rpa-device.ts`, `orchestrator.ts` | `remark.test.ts`(shouldHandleChat) |
| CR-03 | 5 | A→R 转人工 | `input-utils.ts`(switchRemarkToHumanAction), `rpa-device.ts`, `task-executor.ts` | 手动 `TEST_MODE=remark-switch` |

---

## Phase 0 — 配套机制先行

- 引入 `vitest` + `@vitest/coverage-v8`（devDep）。
- 新增 `vitest.config.ts`（`environment: 'node'`，`include: ['src/core/**/*.test.ts']`）。
- `package.json` 新增脚本：`test` / `test:watch` / `test:cov` / `check` / `lint:core`。
- `lint:core` 仅检查 `src/core/linghu/` 新模块（`--max-warnings=0`），避开既有仓库 CRLF 噪声。

## Phase 1 — 契约与类型扩展（CR-06 基座）

- `task-types.ts`：`TaskType` 增 `first_contact | remark_switch | reopen | voice_process`；补 `RemarkSwitchPayload`、`ReopenPayload`。
- `events.ts`（新增）：21 个 `CrmEvent` 字面量（`as const`）+ `isCrmEvent` 类型守卫。
- `crm-client.ts`：接口扩展 `reportEvent`、`sendHeartbeat`、`uploadVoice?`；新增 `RunStatus` / `HeartbeatSnapshot` 类型。
- `mock-crm-client.ts`：实现 `reportEvent`（→ `crm-events.jsonl`）、`sendHeartbeat`（→ `crm-heartbeat.jsonl`）。

## Phase 2 — A- 备注写入与前缀解析（CR-02）

- `remark.ts`（新增）：纯函数 `buildAiRemark` / `parsePrefix` / `switchToHuman` / `extractLeadId` / `shouldHandleChat`。
- `task-executor.ts`：`add_friend` 分支若 payload 有 `leadId` 无 `remark`→ 自动注入 `A-{leadId}`；成功后 `reportEvent('ADD_REQUEST_SENT')`。
- `TaskExecutorDeps` 新增可选 `reportEvent` 回调（由编排器注入 CRM）。

## Phase 3 — 60s 运行状态心跳（CR-04）

- `heartbeat.ts`（新增）：`decideStatus()` 纯函数（`UI_ANOMALY > LIMIT_REACHED > BUSY > IDLE`）+ `HeartbeatService` 类（独立定时器，不进 mutex）。
- `orchestrator.ts`：`start()` 启心跳、`stop()` 停心跳；采集 `scheduler.pendingCount` / `currentTaskType` / `store.countCompletedToday` / `getWindowHealth`。
- `task-scheduler.ts`：新增 `currentTaskType` getter。
- `device.ts` + `rpa-device.ts`：新增可选 `getWindowHealth?()`。

## Phase 4 — 消息监听增强 + R- 跳过（CR-05 + CR-02）

- `vision-utils.ts`（新增 `detectRemarkPrefix`）：VLM 截图 → prompt 识别聊天窗口顶部 A-/R- 前缀。
- `rpa-device.ts`：实现 `detectRemarkPrefix()`。
- `orchestrator.ts`：`checkUnread()` 在打开会话后插入前缀闸门——返回 `'R'` → skip（log）；`'A'` 或 null → 走原流程。

## Phase 5 — 预约到店 A-→R- 转人工（CR-03）

- `input-utils.ts`（新增 `switchRemarkToHumanAction`）：5 步 VLM 动作——点击联系人名称 → 设置备注和标签 → 读当前备注 → 改 A-→R- → 保存。
- `rpa-device.ts`：实现 `switchRemarkToHuman()`。
- `task-executor.ts`：`remark_switch` 分支完整流程——切换备注 → 成功后发收尾消息 → 依次 `reportEvent('REMARK_CHANGED_A_TO_R')` / `'APPOINTMENT_CONFIRMED'` / `'AI_HANDOVER_COMPLETE'`。

## CR-01 语音 — 搁置（仅占位）

- `voice_process` 任务类型 + `uploadVoice?` 契约保留。
- executor 对 `voice_process` 直接 `reportEvent('VOICE_ESCALATE_TO_HUMAN')` 兜底。
- 后续若启用：候选 ffmpeg WASAPI/dshow 或 native node addon。TODO 见 `docs/plan/`。

---

## 质量门

| 门 | 命令 | 状态 |
|----|------|------|
| Typecheck | `npm run typecheck` | ✅ |
| Lint (linghu) | `npm run lint:core` | ✅ |
| Unit Tests | `npm run test` | ✅ (4 files, 41 tests) |
| Check | `npm run check` | ✅ |
| Build | `npm run build` | ✅ |

## 验证步骤

1. `npm run test` — 4 个单测套件全绿。
2. `npm run check` / `npm run build` — typecheck/lint(core)/构建均通过。
3. auto 模式启动 → `crm-heartbeat.jsonl` 每 60s 追加（CR-04）。
4. inbox 投递带 leadId 的 add_friend → 备注 `A-xxx` + `ADD_REQUEST_SENT` 事件（CR-02）。
5. 构造 R- 备注未读会话 → 被前缀闸门跳过（CR-05）。
6. `TEST_MODE=remark-switch` 真机对 A- 联系人 → 备注变 R- + 收尾消息 + 三连事件（CR-03）。

## 关键文件清单

| 文件 | 改动 |
|------|------|
| `package.json` | 新增 test/check/lint:core 脚本 + vitest 依赖 |
| `vitest.config.ts` | 新增 |
| `src/core/tasks/task-types.ts` | 扩展 TaskType/Payload/priority |
| `src/core/tasks/task-executor.ts` | 注入 remark + CRM 事件回调 + 新任务类型 |
| `src/core/tasks/task-scheduler.ts` | currentTaskType getter |
| `src/core/crm/crm-client.ts` | 接口扩展 (event/heartbeat/voice) |
| `src/core/crm/mock-crm-client.ts` | 实现 reportEvent/sendHeartbeat |
| `src/core/orchestrator.ts` | 心跳集成 + 前缀闸门 + reportEvent 注入 |
| `src/core/device.ts` | getWindowHealth/detectRemarkPrefix/switchRemarkToHuman? |
| `src/core/rpa-device.ts` | 实现三个新 device 方法 |
| `src/core/rpa/vision-utils.ts` | detectRemarkPrefix (VLM) |
| `src/core/rpa/input-utils.ts` | switchRemarkToHumanAction (VLM 5-step) |
| `src/core/linghu/events.ts` | 新增 |
| `src/core/linghu/events.test.ts` | 新增 |
| `src/core/linghu/remark.ts` | 新增 |
| `src/core/linghu/remark.test.ts` | 新增 |
| `src/core/linghu/heartbeat.ts` | 新增 |
| `src/core/linghu/heartbeat.test.ts` | 新增 |
| `src/core/tasks/task-types.test.ts` | 新增 |

## 风险

- VLM 备注前缀识别/详情页定位的稳定性（Phase 4/5）—— 靠 `createAddFriendSteps` 同款重试模式 + 手动真机验证兜底。
- 语音搁置使 v3.1 不完整 —— 已与用户确认，占位+转人工兜底，后续再评估音频方案。
