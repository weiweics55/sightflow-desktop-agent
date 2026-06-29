<div align="center">

<h1>灵狐微聊AI · Desktop</h1>

<p>A WeChat automation client for customer operations, built on Electron and a Vision-Language Model (VLM).</p>

<p><b>English</b> · <a href="./README.zh-CN.md">简体中文</a></p>

<sub>Apache License 2.0</sub>

</div>

---

## What it is

灵狐微聊AI Desktop drives the WeChat PC client like a human operator — reading the screen with a Vision-Language Model, then clicking and typing — to automate friend-adding, outreach, and message replies for customer operations. No WeChat API and no plugins required.

## Features

- **Two run modes**
  - **Auto** — task queue + timed pull + auto-reply to unread + automatic re-detect when the window moves/resizes.
  - **Assisted** — watches the chat, uploads changes for analysis, and surfaces a suggested reply for a human to confirm (no auto-send).
- **Three task types** — add friend, proactive outreach, message reply — with a priority queue, dedup, retry/backoff, and crash recovery.
- **Vision-based RPA** — locates UI elements via a VLM and operates the native UI with no API.
- **Human-like operation** — Bézier cursor paths, randomized delays, and rate limits (daily add cap / interval).
- **Local-first** — tasks, config, and run logs are stored locally and recovered on restart.

## Tech stack

Electron · electron-vite · React · TypeScript · Vision-Language Model (VLM)

## Develop

```bash
npm install
npm run dev        # start in dev
npm run build      # typecheck + build
npm run build:win  # package for Windows
```

## First run

1. Open and sign in to the WeChat PC client.
2. Click Start once; if the vision API key is missing, the advanced settings window opens — fill in your VLM key (Volcengine Ark).
3. Pick a run mode (Auto / Assisted) and click Start.

## Privacy

Run traces, tasks, and config are stored **locally by default** and are never uploaded.

## License

Apache License 2.0
