---
name: setup
description: Set up the local crousty-auto-router gateway (Alibaba Model Studio `auto` router for coding harnesses) for use with ZCode: install, point ZCode at the gateway, and decide where the Alibaba key lives. Use when the user asks to set up or connect the crousty gateway, or when gateway tools report down/not-configured.
---

# Set up the Crousty auto-router gateway

Control plane for the local **crousty-auto-router** service: it sanitizes requests for Alibaba's `auto` router model (tool_choice, thinking budgets, top_p, stop_sequences — live-probed rejections), heals rejections by retrying, and serves three wire styles: Anthropic Messages (`/v1/messages`), OpenAI Chat Completions (`/v1/chat/completions`) and OpenAI Responses (`/v1/responses`). The plugin manages the gateway like a manual install would: `crousty_start` clones it from GitHub (`gateway_repo` userConfig) into the plugin data dir and installs the venv; all git access is anonymous and hermetic (user/system gitconfig ignored, no credential helpers, no terminal prompt) — the plugin never uses or stores any GitHub credentials; `crousty_update` fetches, resets to origin/main, reinstalls deps and restarts the service. `gateway_path` userConfig optionally points at an external checkout instead (never touched by update).

## 1. Preflight

Platform requirements: git + python >= 3.12 on PATH. Windows: Git for Windows + python.org python (installer PATH option); the plugin handles the `Scripts\` venv layout and kills the service by pid, no pkill needed. macOS: git ships with the Xcode CLT, but its python3 is older than 3.12 — install python via Homebrew (`brew install python`) or python.org; discovery then just works.

Run the `crousty_status` MCP tool first. Interpretation guide:

- `up: true` — everything already works; skip to step 3 (config) if the harness isn't wired yet.
- `up: false` — use `crousty_start`. Since the plugin mandates the gateway version: on a plugin-managed install it updates the gateway first, then starts; offline it starts without the newer feature and the result says so. Always relay that result's `message`, `notes`, `error` and `detail`.
- `up: false` + `venvOk: false` — not installed yet: just call `crousty_start` (clones + installs, ~20s).
- outdated + managed — `crousty_start` updates first, then starts; the result says which.

## 2. Where the Alibaba key lives

Default (**Option A**): the key stays in the harness — put your `sk-sp-...` key in ZCode's normal provider settings; the gateway has no key and forwards what ZCode sends. Nothing to configure here.

Optional (**Option B**): `crousty_set_key {apiKey}` writes CROUSTY_API_KEY into the gateway's `.env` (mode 0600, git-ignored); stop + start the gateway afterwards. This serves harnesses that cannot hold a key well (Codex reads it from `env_key` in the shell). `crousty_clear_key` reverts to forwarding.

## 3. Wire the harness

Call `crousty_config` — it composes recipes for all three wire styles from the live status:

- **ZCode**: point the provider at `http://127.0.0.1:8813` (or with `/v1`) and the model `auto`. Plugins cannot register model providers themselves, so wiring the provider is the one manual step: point the user at ZCode's provider settings (desktop) or the custom provider block (CLI).
- **Codex**: paste the `config.toml` block; the key comes from `CROUSTY_CODEX_KEY` in the shell, or store it on the gateway (`crousty_set_key`) and use a placeholder.
- **OpenAI-compatible tools** (Cline, ...): base URL `http://127.0.0.1:8813/v1`.

`crousty_status` fields worth relaying: `counters` (requests/adjusted/healed — proof the sanitizing works), `version`, `keyMode`, `gateway.outdated` (the extension mandates the gateway version: start or update fixes it).

## 4. Start/stop

`crousty_start` is a no-op when already up (health-check first, never double-starts). The gateway self-exits gracefully after 30 minutes without requests (default; `idle_exit` userConfig, 0 = keep running until stopped). While ZCode is open the chip's 5s health poll keeps it alive, so closing ZCode is effectively 'stop soon'. `crousty_stop` stops the gateway this plugin started (pid file verified against the process command line; it refuses and reports when something else answers on the port). The plugin-managed gateway reads its CROUSTY_* settings from env/.env at start: `crousty_set_key`/`crousty_clear_key` need a stop + start to take effect.
