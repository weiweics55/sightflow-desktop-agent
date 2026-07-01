# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

灵狐微聊AI (linghu-wechat-ai) — an Electron desktop app that drives the WeChat PC client like a human operator: it perceives the screen (via a local DB sidecar or a Vision-Language Model) and controls the mouse/keyboard to automate friend-adding, proactive outreach, and unread-message replies for customer operations. No WeChat API, no plugins.

## Commands

```bash
npm run dev              # start in dev (electron-vite dev, via scripts/dev-launch.mjs)
npm run build            # typecheck + electron-vite build (release gate)
npm run build:win/mac/linux  # package installer

npm run typecheck        # typecheck:node (main/preload/src/core) + typecheck:web (renderer)
npm run lint             # eslint whole repo (has a lot of pre-existing noise — see below)
npm run lint:core        # eslint src/core/linghu only, --max-warnings=0 (the actual clean gate)
npm run test             # vitest run (only src/core/**/*.test.ts is included)
npm run test:watch
npm run check            # typecheck + lint:core + test — run this before calling something done
```

Run a single test file: `npx vitest run src/core/linghu/remark.test.ts`. Tests only exist under `src/core/**`; there is no renderer/UI test suite.

**Lint reality check**: `npm run lint` (whole repo) reports thousands of pre-existing warnings/errors (CRLF-vs-LF noise from Windows checkouts, legacy `any` usage in the RPA layer, a few `_prefixed` unused params). This is known, longstanding baseline noise — don't try to fix it wholesale. When you touch a file, diff your lint output against `git stash`-then-relint to confirm you haven't added *new* errors, rather than judging by the raw count. `lint:core` is the one gate that's actually meant to stay at zero.

Manual on-device test entry points (require a real WeChat window + configured Vision API key): `npm run dev:test-screenshot`, `dev:test-reply`, `dev:test-switch` — these build then run `electron ./out/main/test-cli.js` with `TEST_MODE` set.

## Architecture

### Process split

Standard electron-vite layout: `src/main` (Node/Electron main process — all business logic lives here), `src/preload` (IPC bridge), `src/renderer` (React UI, two entry points: main window `index.html` and a transparent box-select overlay `overlay.html`). `src/core/**` is pure business logic, imported only by `src/main`; it is NOT bundled into the renderer (`tsconfig.web.json` doesn't include `src/core`, so renderer code duplicates small type unions locally rather than importing from core — check `App.tsx` for examples before assuming you can share a type).

### Two operation modes, two different engines

`main/index.ts` wires up one of two completely different control-flow architectures depending on `settings.operationMode`:

- **`auto` mode → `Orchestrator`** ([orchestrator.ts](src/core/orchestrator.ts)): timer-driven polling loop (window-change check every 5s, unread check every 3s, 60s heartbeat via [heartbeat.ts](src/core/linghu/heartbeat.ts), plus the task scheduler's own 30s CRM-pull / 2s task-process timers). Fully autonomous — detects unread messages, generates a reply via CRM/AI, enqueues a `reply_message` task, and sends it. This is where almost all of the WeChat-specific automation logic lives (unread detection, prefix gating, remark switching).
- **`assisted` mode → `RuntimeHost` + `ChannelSession` + `ProviderAdapter`** ([runtime-host.ts](src/core/runtime-host.ts), [session-types.ts](src/core/session-types.ts), [generic-channel-session.ts](src/core/generic-channel-session.ts)): a generic event-queue engine (not WeChat-specific) that watches the chat, uploads screenshots to CRM, and surfaces a suggested reply for a human to confirm — it never auto-sends. This path also drives work-trace recording ([trace/](src/core/trace/)) for the "记忆窗口" replay UI.

Don't assume a fix in one engine applies to the other — they share `DesktopDevice` and not much else.

### Perception: DB sidecar first, VLM as fallback

`Orchestrator.initPerceptionSource()` probes a local HTTP sidecar (`wechat-local-mcp`, a separate Python project, default `http://127.0.0.1:5678/api/history`) once at automation start:
- **Reachable** → uses [`SidecarMessageSource`](src/core/linghu/message-source.ts) — reads real structured message rows (deterministic, no guessing). Only works for `appType === 'wechat'`.
- **Not reachable** (or non-`wechat` appType, e.g. 企业微信) → falls back to `checkUnreadViaVlm`, which takes a screenshot of the contact list and asks a VLM whether a contact has an unread indicator. This is inherently probabilistic and has been a repeated source of false positives — don't "fix" a VLM-misjudgment bug by trying to make the prompt perfect; the sidecar path is the real fix. There's no live reconnect: if the sidecar starts after automation is already running, you must restart automation to pick it up.

Debug screenshots for the VLM unread-detection step are saved to `${userData}/debug-unread/` (added specifically because this class of bug is otherwise unreproducible after the fact).

### Device abstraction

`DesktopDevice` ([device.ts](src/core/device.ts)) is the interface both engines drive: perception (`hasUnreadMessage`, `findHandleableUnreadContact`, `detectRemarkPrefix`, ...) and actions (`sendMessage`, `addFriend`, `clickUnreadContact`, `switchRemarkToHuman`, ...). Two real implementations:
- [`RPADevice`](src/core/rpa-device.ts) — VLM measures the layout (`LayoutCache`) once, then coordinates are reused/re-derived from that cache.
- [`BoxSelectDevice`](src/core/box-select-device.ts) — user manually draws the contact-list/chat-area/input-box regions once (via the overlay window), skipping VLM layout measurement; still delegates the actual click/type actions to the same `src/core/rpa/input-utils.ts` functions as `RPADevice`.

`mock-device.ts` exists for tests/dev without a real WeChat window.

### RPA action layer (`src/core/rpa/`)

- [`vision-utils.ts`](src/core/rpa/vision-utils.ts) — all VLM prompts + bbox/point parsing + coordinate conversion (normalized 0-1000 → screen pixels, with Windows-vs-macOS physical/logical pixel handling). This is where unread-detection, layout-detection, and remark-prefix-detection prompts live.
- [`input-utils.ts`](src/core/rpa/input-utils.ts) — the actual multi-step UI action sequences (add-friend flow, message send, remark switch, etc.), all built from two shared primitives: `humanLikeMove(x, y)` and `humanLikeClick(button)`.
- [`ghost-cursor.ts`](src/core/rpa/ghost-cursor.ts) — `GhostCursor` implements the actual humanized movement/click algorithm (adaptive bezier, ease-in-out timing, occasional overshoot/big-jitter). `humanLikeMove`/`humanLikeClick` delegate here; don't reimplement movement math elsewhere.
- [`input-simulator.ts`](src/core/rpa/input-simulator.ts) — hardware (无涯键鼠盒子 USB HID box via `wyhkm.dll`/koffi) vs software (RobotJS) input backend, auto-selected, hardware preferred for stronger anti-detection. `GhostCursor` and the keyboard-typing path both branch on `getInputSimulator().mode === 'hardware'`; if you add a new mouse/keyboard action, make sure it also respects this — a past bug was mouse actions silently always using software RobotJS regardless of the hardware toggle.
- [`wechat-db.ts`](src/core/rpa/wechat-db.ts) — direct WeChat local DB reading (used as one perception path; the sidecar above is the more complete/maintained implementation of the same idea, living in the separate `wechat-local-mcp` project).

### Task pipeline (`src/core/tasks/`)

`TaskType` (`add_friend | send_message | reply_message | first_contact | remark_switch | reopen | voice_process`) → priority queue with dedup/retry/backoff (`task-scheduler.ts`) → persisted + crash-recovered (`task-store.ts`, electron-store) → executed by mapping to `DesktopDevice` calls + CRM event reporting (`task-executor.ts`). Both the `auto`-mode orchestrator and manual/IPC-injected tasks (settings UI "手动任务" panel) share this same scheduler/queue.

### linghu business rules: remark prefixes

The whole "who's handling this conversation" state machine is encoded in the WeChat contact remark string, parsed by pure functions in [remark.ts](src/core/linghu/remark.ts): `A-{leadId}` (AI is handling it), `R-{leadId}` (handed off to a human), `Y-{leadId}` (appointment booked, awaiting in-store handover — intermediate state). All three letters are uppercase-only by convention; `shouldHandleChat()` treats `R` and `Y` as "skip, don't auto-reply." `detectHandleableUnreadContact` additionally enforces the `A-` prefix in code (not just via VLM prompt instruction) after a real incident where the VLM ignored the prompt and matched a group chat.

### CRM

[`CrmClient`](src/core/crm/crm-client.ts) is currently always backed by [`MockCrmClient`](src/core/crm/mock-crm-client.ts) — everything lands in local files under `app.getPath('userData')`: `crm-uploads/*.jpg` (screenshots), `crm-events.jsonl`, `crm-results.jsonl`, `crm-heartbeat.jsonl`, `crm-inbox.json` (manually-injected tasks). There is no real CRM backend wired up yet (see `crm/index.ts` TODO) — `analyzeMessage`/`analyzeMessageText` fall back to a fixed reply string unless a `generateReply`/`generateReplyFromText` callback (backed by the AI provider) is injected.

### Providers (VLM backends)

Two separate mechanisms exist — don't conflate them:
- [`AIClient`](src/core/ai-client.ts) — the direct, hardcoded client used by `Orchestrator`/RPA layer for both VLM vision detection and reply generation (Volcengine Ark, `doubao-seed-2-0-lite` by default).
- `ProviderAdapter` ([session-types.ts](src/core/session-types.ts)) — the pluggable interface used only by the `assisted`-mode `RuntimeHost`. [`LocalProvider`](src/core/local-provider.ts) wraps `AIClient` as the built-in default; users can also install alternative provider bundles (`resources/providers/`, managed via `provider-bundle.ts` and the settings window's "Provider" tab).

### Work-trace / memory (partially disabled in v3.1)

[`trace/`](src/core/trace/) records structured per-step traces (think/act/outcome) for replay in the "记忆窗口" (`MemoryWindow.tsx`). [`memory/`](src/core/memory/) implements "experience cards" (team-learned guidance injected into provider prompts) — this feature is currently commented out at the injection points (`runtime-host.ts`, `ai-client.ts`; search `[v3.1] 团队经验功能暂时关闭`) but the recording/storage side is still active. Don't re-enable injection without checking why it was turned off.

### External control

[`skill-server.ts`](src/main/skill-server.ts) exposes a local HTTP API on `127.0.0.1:12680` (start/pause/status) so external tools (documented in [skills/linghu-agent/SKILL.md](skills/linghu-agent/SKILL.md)) can control the running agent.

### Windows-specific quirks worth knowing

- `scripts/dev-launch.mjs` forces the terminal to UTF-8 codepage (`chcp 65001`) before spawning `electron-vite dev`, because the main process's own `chcp` calls don't affect the real terminal.
- Coordinate math in `vision-utils.ts` branches on Windows (physical pixels, robotjs needs `bounds * scaleFactor`) vs macOS (logical pixels, no scaling) — don't assume one platform's formula generalizes to the other.
