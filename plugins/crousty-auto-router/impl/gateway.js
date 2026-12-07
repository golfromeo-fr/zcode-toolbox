// crousty-auto-router control layer: this plugin's half of the crousty-auto-router
// gateway management. The generic machinery (clone, venv, pip, start/stop/update,
// hermetic git, version mandate, cross-process lock, safe stop) lives in the
// vendored shared module impl/vendor/managed-gateway.js — one source of truth for
// this plugin and copilot-gateway. Unique here: settings (CROUSTY_PLUGIN_* env +
// the gateway's own .env), the Alibaba key handling, and the provider recipes.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { createManagedGateway } from "./vendor/managed-gateway.js";

const IS_WIN = process.platform === "win32";
// venv layout differs: Scripts\ on Windows, bin/ elsewhere
function venvBin(cfg) { return join(cfg.path, ".venv", IS_WIN ? "Scripts" : "bin"); }
// gateway source is cloned from GitHub into the plugin-managed install dir
const GIT_REPO = process.env.CROUSTY_PLUGIN_REPO || "https://github.com/golfromeo-fr/crousty-auto-router";
const GIT_BRANCH = process.env.CROUSTY_PLUGIN_BRANCH || "main";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8813;

// Plugin settings: CROUSTY_PLUGIN_* env (userConfig via manifest) > defaults.
// Gateway vars (CROUSTY_*): process env > the install's .env > defaults. The
// gateway's Python reads CROUSTY_* from process env only (its start.sh sources
// .env for standalone runs), so the plugin re-exports them to the serve process
// itself — that is what `gatewayEnv` is for. An externally exported CROUSTY_*
// always wins over a stale .env.
let cfgCache = null;
let cfgCacheAt = 0;
async function loadCfg() {
  if (cfgCache && Date.now() - cfgCacheAt < 3000) return cfgCache;
  // Outside the plugin dir ON PURPOSE: plugin updates replace the plugin dir,
  // which must never wipe the install.
  const runtimeDir = process.env.CROUSTY_PLUGIN_RUNTIME_DIR
    || join(homedir(), ".zcode", "plugin-data", "crousty-auto-router");
  let path = process.env.CROUSTY_PLUGIN_PATH || join(runtimeDir, "gateway");
  let host = process.env.CROUSTY_PLUGIN_HOST || "";
  let port = process.env.CROUSTY_PLUGIN_PORT || "";
  // env > .env: seed from the process env, then let .env fill only what env lacks
  const GATEWAY_VARS = ["CROUSTY_API_KEY", "CROUSTY_BASE_URL", "CROUSTY_OPENAI_BASE_URL", "CROUSTY_ROUTER_MODELS"];
  const gatewayEnv = {};
  for (const k of GATEWAY_VARS) if (process.env[k]) gatewayEnv[k] = process.env[k];
  try {
    const dotEnv = await readFile(join(path, ".env"), "utf8");
    for (const m of dotEnv.matchAll(/^(CROUSTY_(API_KEY|BASE_URL|OPENAI_BASE_URL|ROUTER_MODELS))=(.*)$/gm)) {
      const key = `CROUSTY_${m[2]}`;
      if (key in gatewayEnv) continue; // env wins over .env
      const val = m[3].trim().replace(/^["']|["']$/g, "");
      if (val) gatewayEnv[key] = val;
    }
  } catch { /* no .env: env/defaults apply */ }
  const cfg = {
    path, runtimeDir,
    installDir: join(runtimeDir, "gateway"),
    host: host || DEFAULT_HOST,
    port: Number(port) || DEFAULT_PORT,
    gatewayEnv,
  };
  cfg.cli = join(venvBin(cfg), IS_WIN ? "crousty.exe" : "crousty");
  cfg.py = join(venvBin(cfg), IS_WIN ? "python.exe" : "python");
  cfg.baseUrl = `http://${cfg.host}:${cfg.port}`;
  cfg.serveLog = join(runtimeDir, "serve.log");
  cfg.installLog = join(runtimeDir, "install.log");
  cfgCache = cfg;
  cfgCacheAt = Date.now();
  return cfg;
}

// ---- this plugin's gateway descriptor for the shared control layer ----
function idleMinutes() {
  const n = Number(process.env.CROUSTY_PLUGIN_IDLE_EXIT ?? "30");
  return Number.isFinite(n) && n > 0 ? n : null; // null: switched off by its setting
}
const shared = createManagedGateway({
  pyPackage: "crousty-auto-router",
  repo: GIT_REPO,
  branch: GIT_BRANCH,
  minVersion: "0.1.0",
  serveOptions: {
    "--idle-exit": {
      since: "0.1.1",
      what: "idle exit (the gateway will keep running until stopped)",
      args: () => { const m = idleMinutes(); return m == null ? null : [String(m)]; },
    },
  },
  serveArgs: (cfg) => ["--host", cfg.host, "--port", String(cfg.port)],
  processMatch: (cmdline, cfg) => {
    const c = String(cmdline ?? "").toLowerCase();
    return c.includes(String(cfg.path).toLowerCase()) && /\bcrousty\b/.test(c);
  },
  childEnv: (cfg) => cfg.gatewayEnv,
  env: { python: "CROUSTY_PLUGIN_PYTHON", git: "CROUSTY_PLUGIN_GIT", idleExit: "CROUSTY_PLUGIN_IDLE_EXIT" },
}, loadCfg);

// ---- thin lifecycle wrappers over the shared control layer ----
export async function healthz() { return shared.healthz(); }
export async function gatewayStart() { return shared.gatewayStart(); }
export async function gatewayStop() { return shared.gatewayStop(); }
export async function gatewayUpdate() { return shared.gatewayUpdate(); }
export function resetCaches() { shared.resetCaches(); cfgCacheAt = 0; }

export async function gatewayStatus() {
  // shared core (health, install, git, version mandate) + the gateway's own info
  const [core, cfg] = await Promise.all([shared.status(), loadCfg()]);
  let info = null;
  if (core.up) {
    try {
      info = await (await fetch(`${core.baseUrl}/healthz`, { signal: AbortSignal.timeout(1500) })).json();
    } catch { /* the gateway is up but shy; the view still works */ }
  }
  const hasKey = Boolean(cfg.gatewayEnv.CROUSTY_API_KEY);
  return {
    ...core,
    version: info?.version ?? null,
    counters: info?.counters ?? null,
    endpoints: info?.endpoints ?? null,
    upstream: info?.upstream ?? null,
    models: info?.models ?? null,
    keyMode: info?.apiKey ?? (hasKey ? "set on the gateway" : "forwarded from the harness"),
  };
}

// ---- the Alibaba key (optional): store it in the gateway's .env (0600) ----
// Default is the key living in the harness (ZCode provider settings) and the
// gateway forwarding it; this is Option B for harnesses that cannot hold a key
// well (Codex's env_key) or when the user prefers the key out of the harness.
export async function setKey(apiKey) {
  if (!apiKey || typeof apiKey !== "string") return { ok: false, error: "key required" };
  const cfg = await loadCfg();
  // A checkout the user pointed at is never written to (same rule as the
  // copilot plugin): the key goes in that checkout's own .env, by hand.
  if (cfg.path !== cfg.installDir) {
    return { ok: false, managed: false, path: cfg.path,
             error: `this checkout is not managed by the plugin, so its .env was not changed`,
             hint: `add CROUSTY_API_KEY=... to ${join(cfg.path, ".env")} yourself` };
  }
  const inst = await shared.ensureInstall(cfg); // .env lives in the install dir
  if (!inst.ok) return { ok: false, error: inst.error };
  const envPath = join(cfg.path, ".env");
  let lines = [];
  try { lines = (await readFile(envPath, "utf8")).split("\n"); } catch { /* new .env */ }
  const kept = lines.filter((l) => l && !/^CROUSTY_API_KEY=/.test(l));
  kept.push(`CROUSTY_API_KEY=${apiKey}`);
  await shared.writePrivate(envPath, kept.join("\n") + "\n");
  cfgCacheAt = 0; // config changed: next loadCfg re-reads .env
  return { ok: true, keyMode: "set on the gateway",
           message: "CROUSTY_API_KEY written to the gateway's .env (mode 0600). Stop + start the gateway for it to take effect." };
}

export async function clearKey() {
  const cfg = await loadCfg();
  if (cfg.path !== cfg.installDir) {
    return { ok: false, managed: false, path: cfg.path,
             error: `this checkout is not managed by the plugin, so its .env was not changed`,
             hint: `edit ${join(cfg.path, ".env")} yourself` };
  }
  const envPath = join(cfg.path, ".env");
  let lines = null;
  try { lines = (await readFile(envPath, "utf8")).split("\n"); } catch { /* no .env */ }
  if (!lines) return { ok: true, removed: false, message: "No .env yet - nothing to remove." };
  const kept = lines.filter((l) => l && !/^CROUSTY_API_KEY=/.test(l));
  if (kept.length === lines.filter((l) => l).length) {
    return { ok: true, removed: false, message: "No CROUSTY_API_KEY in .env - the harness key is forwarded." };
  }
  await shared.writePrivate(envPath, kept.join("\n") + "\n");
  cfgCacheAt = 0;
  return { ok: true, removed: true, message: "CROUSTY_API_KEY removed. The gateway forwards the harness key again. Stop + start for it to take effect." };
}

// ---- provider recipes: what a harness needs to point at the gateway ----
export async function gatewayConfig() {
  const st = await gatewayStatus();
  const root = st.baseUrl;
  const keyMode = st.keyMode;
  const placeholder = keyMode === "set on the gateway"
    ? "any placeholder (the gateway holds the real key)"
    : "<your sk-sp- Alibaba key>";
  return {
    ok: true,
    up: st.up,
    baseUrl: root,
    keyMode,
    note: st.up
      ? "The gateway is up. The Alibaba key stays in the harness by default (ZCode provider settings); the gateway forwards it."
      : "The gateway is down; the config below is correct once it is started (crousty_start).",
    models: st.models ?? ["auto"],
    provider: {
      zcode: {
        where: "ZCode provider settings (desktop: provider settings; CLI: custom provider block)",
        baseUrl: root,
        apiKey: placeholder,
        models: st.models ?? ["auto"],
        note: "ZCode appends /v1/messages itself; the base URL may also be given with /v1.",
      },
      codex: {
        where: "~/.codex/config.toml",
        toml: [
          `model_provider = "crousty"`,
          `model = "auto"`,
          ``,
          `[model_providers.crousty]`,
          `name = "crousty (Alibaba auto)"`,
          `base_url = "${root}/v1"`,
          `env_key = "CROUSTY_CODEX_KEY"`,
        ].join("\n"),
        note: "export CROUSTY_CODEX_KEY=<your sk-sp- key> in the shell that launches Codex; or set the key on the gateway (crousty_set_key) and use any placeholder value for CROUSTY_CODEX_KEY.",
      },
      openai: {
        where: "Any OpenAI-compatible tool (Cline, ...)",
        baseUrl: `${root}/v1`,
        apiKey: placeholder,
        models: st.models ?? ["auto"],
        note: "The tool appends /chat/completions itself.",
      },
    },
  };
}
