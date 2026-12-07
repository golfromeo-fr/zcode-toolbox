// copilot-gateway control layer: this plugin's half of the crispy-copilot-gateway
// service management. The generic machinery (clone, venv, pip, start/stop/update,
// hermetic git, version mandate, cross-process lock, safe stop) lives in the
// vendored shared module impl/vendor/managed-gateway.js — one source of truth for
// this plugin and crousty-auto-router. Unique here: settings (CRISPY_GATEWAY_* env
// + gateway .env), the data store, connections/keys/usage metering, the GitHub
// device-flow login, and the provider-config composer.
import { readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, rmSync, statSync, openSync, closeSync, mkdirSync, copyFileSync, writeFileSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";
import { createManagedGateway } from "./vendor/managed-gateway.js";

const APP_NAME = "crispy-copilot-gateway";
const IS_WIN = process.platform === "win32";
// venv layout differs: Scripts\ on Windows, bin/ elsewhere
function venvBin(cfg) { return join(cfg.path, ".venv", IS_WIN ? "Scripts" : "bin"); }
// gateway source is cloned from GitHub into the plugin-managed install dir
const GIT_REPO = process.env.CRISPY_GATEWAY_REPO || "https://github.com/golfromeo-fr/crispy-copilot-gateway";
const GIT_BRANCH = process.env.CRISPY_GATEWAY_BRANCH || "main";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8812;
const USAGE_CACHE_MS = 10_000;
// CRISPY_GATEWAY_* env (userConfig via manifest) > gateway .env > defaults.
// One-time migration: stores created before 0.2.0 lived inside the plugin dir
// (ZCODE_PLUGIN_DATA/store or ~/.zcode/plugins/copilot-gateway/store) and were
// wiped by plugin updates. Copy them to the durable runtime dir.
let storeMigrated = false;
function migrateLegacyStore(dataDir) {
  if (storeMigrated) return;
  storeMigrated = true;
  try {
    if (existsSync(join(dataDir, "connections.json"))) return;
    const home = homedir();
    const candidates = [
      process.env.ZCODE_PLUGIN_DATA ? join(process.env.ZCODE_PLUGIN_DATA, "store") : null,
      join(home, ".zcode", "plugins", "copilot-gateway", "store"),
    ].filter(Boolean);
    for (const legacy of candidates) {
      if (!existsSync(join(legacy, "connections.json"))) continue;
      mkdirSync(dataDir, { recursive: true });
      for (const f of ["connections.json", "active.json", "api-keys.json", "usage.db", "storage_secret.txt"]) {
        try {
          if (existsSync(join(legacy, f))) copyFileSync(join(legacy, f), join(dataDir, f));
        } catch { /* keep going; partial migration beats none */ }
      }
      try {
        writeFileSync(join(dataDir, "migrated-from.txt"), `${legacy}\n`, { mode: 0o600 });
      } catch { }
      return;
    }
  } catch { /* never let migration break loadCfg */ }
}

let cfgCache = null;
let cfgCacheAt = 0;
async function loadCfg() {
  if (cfgCache && Date.now() - cfgCacheAt < 3000) return cfgCache;
  // Outside the plugin dir ON PURPOSE: plugin updates replace the plugin dir,
  // which must never wipe the store/install (that bug silently destroyed the
  // OAuth account on every redeploy before 0.2.0).
  const runtimeDir = process.env.CRISPY_GATEWAY_RUNTIME_DIR
    || join(homedir(), ".zcode", "plugin-data", "copilot-gateway");
  let path = process.env.CRISPY_GATEWAY_PATH || join(runtimeDir, "gateway");
  let host = process.env.CRISPY_GATEWAY_HOST || "";
  let port = process.env.CRISPY_GATEWAY_PORT || "";
  let dataDir = process.env.CRISPY_COPILOT_DATA_DIR || "";
  try {
    const dotEnv = await readFile(join(path, ".env"), "utf8");
    for (const m of dotEnv.matchAll(/^(CRISPY_COPILOT_(DATA_DIR|HOST|PORT))=(.*)$/gm)) {
      const val = m[3].trim().replace(/^["']|["']$/g, "");
      if (!val) continue;
      if (m[2] === "DATA_DIR") dataDir = dataDir || val;
      if (m[2] === "HOST") host = host || val;
      if (m[2] === "PORT") port = port || val;
    }
  } catch {
    // no .env: defaults apply
  }
  const cfg = {
    path,
    runtimeDir,
    installDir: join(runtimeDir, "gateway"),
    host: host || DEFAULT_HOST,
    port: Number(port) || DEFAULT_PORT,
    dataDir: dataDir || join(runtimeDir, "store"),
  };
  cfg.srcDir = join(cfg.path, "src");
  cfg.cli = join(venvBin(cfg), IS_WIN ? "crispy-copilot.exe" : "crispy-copilot");
  cfg.py = join(venvBin(cfg), IS_WIN ? "python.exe" : "python");
  cfg.baseUrl = `http://${cfg.host}:${cfg.port}`;
  cfg.serveLog = join(runtimeDir, "serve.log");
  cfg.installLog = join(runtimeDir, "install.log");
  migrateLegacyStore(cfg.dataDir);
  cfgCache = cfg;
  cfgCacheAt = Date.now();
  return cfg;
}

// ---- this plugin's gateway descriptor for the shared control layer ----
function idleMinutes() {
  const n = Number(process.env.CRISPY_GATEWAY_IDLE_EXIT ?? "30");
  return Number.isFinite(n) && n > 0 ? n : null; // null: switched off by its setting
}
const shared = createManagedGateway({
  pyPackage: "crispy-copilot-gateway",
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
  serveArgs: (cfg) => ["serve", "--host", cfg.host, "--port", String(cfg.port)],
  processMatch: (cmdline, cfg) => {
    const c = String(cmdline ?? "").toLowerCase();
    return c.includes(String(cfg.path).toLowerCase()) && /\bserve\b/.test(c);
  },
  childEnv: (cfg) => ({ CRISPY_COPILOT_DATA_DIR: cfg.dataDir }),
  env: { python: "CRISPY_GATEWAY_PYTHON", git: "CRISPY_GATEWAY_GIT", idleExit: "CRISPY_GATEWAY_IDLE_EXIT" },
}, loadCfg);

// ---- thin lifecycle wrappers over the shared control layer ----
export async function healthz() { return shared.healthz(); }
export async function gatewayStart() { return shared.gatewayStart(); }
export async function gatewayStop() { return shared.gatewayStop(); }
export async function gatewayUpdate() { return shared.gatewayUpdate(); }
export function resetCaches() { shared.resetCaches(); cfgCacheAt = 0; }

export async function gatewayStatus() {
  // shared core (health, install, git, version mandate) + this plugin's surface
  const core = await shared.status();
  const [conns, keys, usage, pending] = await Promise.all([
    connections(), keysMeta(), usageData(8), listPendingLogins(),
  ]);
  return { ...core, accounts: conns, activeLabel: conns.find((c) => c.active)?.label ?? null,
           keys, usage, pendingLogins: pending };
}

function bearerHeaders(rawKey) {
  return rawKey ? { authorization: `Bearer ${rawKey}` } : {};
}

// Flatten one upstream catalog entry into the fields a harness config needs
// (vision/reasoning flags, limits, per-M prices).
function flattenModel(m) {
  const caps = m.capabilities ?? {};
  const sup = caps.supports ?? {};
  const lim = caps.limits ?? {};
  const bp = ((m.billing ?? {}).token_prices ?? {});
  const tier = bp[bp.preferred_tier] ?? bp.default ?? {};
  const scale = (bp.batch_size ?? 1_000_000) / 1_000_000;
  const vision = lim.vision ?? (sup.vision ? {} : null);
  return {
    id: m.id,
    name: m.name ?? m.model_name ?? null,
    vendor: m.vendor ?? null,
    preview: !!m.preview,
    enabled: ((m.policy ?? {}).state ?? "enabled") === "enabled",
    endpoints: m.supported_endpoints ?? [],
    vision: !!vision,
    vision_max_images: vision?.max_prompt_images ?? null,
    reasoning_effort: Array.isArray(sup.reasoning_effort) ? sup.reasoning_effort : (sup.reasoning_effort === true ? ["low","medium","high"] : null),
    adaptive_thinking: sup.adaptive_thinking === true,
    min_thinking_budget: sup.min_thinking_budget ?? null,
    max_thinking_budget: sup.max_thinking_budget ?? null,
    tool_calls: sup.tool_calls === true,
    structured_outputs: sup.structured_outputs === true,
    streaming: sup.streaming === true,
    max_context_tokens: lim.max_context_window_tokens ?? null,
    max_output_tokens: lim.max_output_tokens ?? null,
    max_prompt_tokens: lim.max_prompt_tokens ?? null,
    price_in_per_m: tier.input_price != null ? tier.input_price * scale : null,
    price_out_per_m: tier.output_price != null ? tier.output_price * scale : null,
  };
}

export async function fetchModels(rawKey) {
  // /v1/models needs a raw ck_ key; returns {models:[ids], models_full:[flat]|null, error?}
  const cfg = await loadCfg();
  try {
    const resp = await fetch(`${cfg.baseUrl}/v1/models`, {
      headers: bearerHeaders(rawKey),
      signal: AbortSignal.timeout(4000),
    });
    if (!resp.ok) return { models: null, models_full: null, error: `HTTP ${resp.status}` };
    const body = await resp.json();
    const entries = (body.data ?? []).filter((m) => typeof m?.id === "string");
    return { models: entries.map((m) => m.id), models_full: entries.map((m) => flattenModel(m)) };
  } catch (e) {
    return { models: null, models_full: null, error: String(e) };
  }
}

function stripToken(e) {
  const { github_token, ...rest } = e ?? {};
  return rest;
}

function stripHash(e) {
  const { key_hash, ...rest } = e ?? {};
  return rest;
}

export async function connections() {
  // connections.json → [{label, added_at, api_endpoint, active}]
  const cfg = await loadCfg();
  try {
    const stored = JSON.parse(await readFile(join(cfg.dataDir, "connections.json"), "utf8"));
    const storedActive = await activeLabel();
    const firstLabel = Object.keys(stored)[0] ?? null;
    const effective = storedActive && storedActive in stored ? storedActive : firstLabel;
    return Object.entries(stored).map(([label, e]) => ({
      label, ...stripToken(e), active: label === effective,
    }));
  } catch {
    return [];
  }
}

export async function activeLabel() {
  try {
    const cfg = await loadCfg();
    const raw = JSON.parse(await readFile(join(cfg.dataDir, "active.json"), "utf8"));
    return raw.label ?? null;
  } catch {
    return null;
  }
}

export async function keysMeta() {
  // api-keys.json → [{name, created_at, last_used, connection}] (hash stripped)
  const cfg = await loadCfg();
  try {
    const parsed = JSON.parse(await readFile(join(cfg.dataDir, "api-keys.json"), "utf8"));
    return parsed.map((x) => stripHash(x));
  } catch {
    return [];
  }
}

export async function keySetPin(name, label) {
  // 0600 atomic edit of api-keys.json: pin a key to a connection label; null = follow active.
  const cfg = await loadCfg();
  try {
    const keys = JSON.parse(await readFile(join(cfg.dataDir, "api-keys.json"), "utf8"));
    const entry = keys.find((x) => x.name === name);
    if (!entry) return false;
    if (label) entry.connection = label;
    else delete entry.connection;
    await shared.writePrivate(join(cfg.dataDir, "api-keys.json"), JSON.stringify(keys, null, 2) + "\n");
    return true;
  } catch {
    return false;
  }
}

// ---- usage metering: totals + recent calls from the gateway's SQLite store.
// usage.py is stdlib-only, so the venv python reads it without importing httpx.
let usageCache = null;
let usageCacheAt = 0;
export async function usageData(limit = 8) {
  const now = Date.now();
  if (usageCache && now - usageCacheAt < USAGE_CACHE_MS) return usageCache;
  const cfg = await loadCfg();
  const script = [
    "import sys, json",
    `sys.path.insert(0, ${JSON.stringify(join(cfg.path, "src"))})`,
    "from crispy_copilot_gateway import usage",
    `print(json.dumps({"totals": usage.totals(), "recent": usage.recent(${Number(limit) || 8})}))`,
  ].join("\n");
  try {
    const raw = await new Promise((resolve, reject) => {
      execFile(
        cfg.py, ["-I", "-c", script],
        { timeout: 5000, maxBuffer: 1 << 20, windowsHide: true, env: { ...process.env, CRISPY_COPILOT_DATA_DIR: cfg.dataDir } },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      );
    });
    usageCache = JSON.parse(raw);
    usageCacheAt = Date.now();
    return usageCache;
  } catch (e) {
    return { totals: null, recent: [], error: String(e) };
  }
}

// runtime dir: outside the plugin dir on purpose (plugin updates replace it)
const DATA_DIR = process.env.CRISPY_GATEWAY_RUNTIME_DIR || join(homedir(), ".zcode", "plugin-data", "copilot-gateway");


// The pid of the login poller for a label, but only when the recorded process
// still is ours (command line names this install, `login` and the label).
// A pid file left behind by a finished, failed or reused process is ignored.
async function loginPollerPid(cfg, safe) {
  let pid = null;
  try { pid = parseInt(readFileSync(join(DATA_DIR, `login-${safe}.pid`), "utf8").trim(), 10); } catch { return null; }
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const cmd = await shared.processCommandLine(pid);
  if (!cmd) return null;
  const lc = cmd.toLowerCase();
  const ours = lc.includes(String(cfg.path).toLowerCase()) && /\blogin\b/.test(lc) && lc.includes(safe.toLowerCase());
  return ours ? pid : null;
}

export async function gatewayLogin(label) {
  if (!label || typeof label !== "string") return { ok: false, error: "label required" };
  const cfg = await loadCfg();
  const inst = await shared.ensureInstall(cfg);
  if (!inst.ok) return { ok: false, error: inst.error };
  const safe = label.replace(/[^\w.-]/g, "_").slice(0, 40) || "account";
  // a retry must not stack a second poller next to the previous attempt's
  const prev = await loginPollerPid(cfg, safe);
  if (prev) { try { process.kill(prev); } catch { } }
  const logPath = join(DATA_DIR, `login-${safe}.log`);
  const fd = openSync(logPath, "w");
  const child = spawn(cfg.cli, ["login", safe], {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", fd, fd],
    env: { ...process.env, CRISPY_COPILOT_DATA_DIR: cfg.dataDir },
  });
  child.unref();
  try { closeSync(fd); } catch { }
  try { await writeFile(join(DATA_DIR, `login-${safe}.pid`), String(child.pid ?? ""), { mode: 0o600 }); } catch { }
  await new Promise((r) => setTimeout(r, 3000));
  const state = await loginState(safe);
  if (state.code) {
    // only the address GitHub sent with the code: never a guessed default
    if (state.url) state.openedInBrowser = await shared.openInBrowser(state.url);
  }
  return { ok: true, platform: process.platform, ...state };
}

export async function loginState(label) {
  const safe = label ? label.replace(/[^\w.-]/g, "_").slice(0, 40) : null;
  if (!safe) return { phase: "idle" };
  const logPath = join(DATA_DIR, `login-${safe}.log`);
  let log = "";
  let ageMs = null; // since the log's last write (the CLI flushes each line)
  try {
    log = readFileSync(logPath, "utf8");
    ageMs = Date.now() - statSync(logPath).mtimeMs;
  } catch {
    return { phase: "no-login-started", label: safe };
  }
  const code = (log.match(/One-time code: (\S+)/) || [])[1] ?? null;
  const url = (log.match(/Open (\S+)/) || [])[1] ?? null;
  const conns = await connections();
  if (conns.some((c) => c.label === safe)) return { phase: "connected", label: safe, logTail: log.slice(-200) };
  if (log.includes("Device flow failed")) return { phase: "failed", label: safe, logTail: log.slice(-200) };
  if (code) {
    // GitHub device codes live ~15 minutes: an older log is a dead attempt,
    // and offering its code would only get the user an "expired" page.
    if (ageMs > 16 * 60_000) return { phase: "expired", label: safe, code, url };
    return { phase: "awaiting-authorization", label: safe, code, url, logTail: log.slice(-200) };
  }
  // No code yet: normal for the first seconds. An older log means the start
  // itself died (network, proxy): surface its tail instead of waiting forever.
  if (ageMs > 20_000) return { phase: "failed", label: safe, logTail: log.slice(-300) };
  return { phase: "starting", label: safe };
}

// Remove a login attempt: stop its poller (only when the pid is verifiably
// ours) and delete its record, so a dead attempt cannot sit in Pending logins
// forever. Harmless when there is nothing to remove.
export async function loginDismiss(label) {
  if (!label || typeof label !== "string") return { ok: false, error: "label required" };
  const cfg = await loadCfg();
  const safe = label.replace(/[^\w.-]/g, "_").slice(0, 40) || "account";
  const logPath = join(DATA_DIR, `login-${safe}.log`);
  const pidPath = join(DATA_DIR, `login-${safe}.pid`);
  const pid = await loginPollerPid(cfg, safe);
  let stopped = false;
  if (pid) { try { process.kill(pid); stopped = true; } catch { /* gone already */ } }
  const existed = existsSync(logPath) || existsSync(pidPath);
  try { rmSync(logPath, { force: true }); } catch { }
  try { rmSync(pidPath, { force: true }); } catch { }
  return {
    ok: true, label: safe, stopped, removed: existed,
    message: !existed && !stopped ? `No login attempt named '${safe}'.` : stopped ? `Login '${safe}' removed and its poller stopped.` : `Login '${safe}' removed.`,
  };
}

// Device-flow attempts found in the runtime dir (login-<label>.log), for the
// 5s view tick. Connected labels are skipped; everything else is listed so a
// pending, dead or failed attempt gets explained instead of silently dropped.
const LISTED_LOGIN_PHASES = new Set(["awaiting-authorization", "starting", "failed", "expired"]);
export async function listPendingLogins() {
  let names = [];
  try {
    names = (await import("node:fs")).readdirSync(DATA_DIR);
  } catch {
    return [];
  }
  const out = [];
  for (const f of names.filter((n) => n.startsWith("login-") && n.endsWith(".log"))) {
    const label = f.slice("login-".length, -".log".length);
    const st = await loginState(label);
    if (LISTED_LOGIN_PHASES.has(st.phase)) out.push(st);
  }
  return out;
}

async function cliWithCfg(cfg, args, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    execFile(
      cfg.cli, args,
      { timeout: timeoutMs, maxBuffer: 1 << 20, windowsHide: true, env: { ...process.env, CRISPY_COPILOT_DATA_DIR: cfg.dataDir } },
      (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ""), stderr: String(stderr || "") }),
    );
  });
}

export async function keyCreate(name) {
  const cfg = await loadCfg();
  const r2 = await cliWithCfg(cfg, ["key", name]);
  if (!r2.ok) {
    const dup = /already exists/.test(r2.stderr + r2.stdout);
    return { ok: false, error: dup ? `key name already exists: ${name}` : r2.stderr.slice(0, 300) };
  }
  return { ok: true, raw: r2.stdout.trim(), name, note: "raw key shown once — save it now" };
}

export async function keyRevoke(name) {
  const cfg = await loadCfg();
  const r = await cliWithCfg(cfg, ["revoke", name]);
  return { ok: r.ok, revoked: /revoked/.test(r.stdout), name };
}

// Regenerate the provider config for an EXISTING key. The saved raw value is
// unrecoverable (hashes only), so the catalog is read via a throwaway key
// (create -> fetch -> revoke; stale temp keys from crashed runs cleaned first).
export async function gatewayConfig(keyName = "zcode") {
  const cfg = await loadCfg();
  const keys = await keysMeta();
  if (!keys.some((k) => k.name === keyName)) {
    return { ok: false, error: `no key '${keyName}' yet - create one first (new key… / gateway_key_create)` };
  }
  const tempName = `${keyName}-catalog-tmp`;
  let made = await keyCreate(tempName);
  if (!made.ok && /already exists/.test(made.error ?? "")) {
    await keyRevoke(tempName);
    made = await keyCreate(tempName);
  }
  if (!made.ok) return { ok: false, error: `temporary catalog key failed: ${made.error}` };
  const models = await fetchModels(made.raw);
  await keyRevoke(tempName);
  const apiKeyOut = `<value of existing key '${keyName}'>`;
  const note = `config for existing key '${keyName}' (paste your saved key value); catalog read via a temporary key, revoked right after`;
  return {
    ok: true,
    keyName,
    baseUrl: cfg.baseUrl,
    apiKey: apiKeyOut,
    note: models.models_full ? note : note + ` (catalog fetch failed: ${models.error ?? "unknown"} - is an account connected?)`,
    models: models.models,
    models_full: models.models_full ?? null,
    modelsError: models.error ?? null,
    provider: {
      baseUrl: `${cfg.baseUrl}/v1`,
      apiKey: apiKeyOut,
      // full catalog entries: vision / reasoning_effort / tool_calls / limits /
      // per-M prices per model - enough for a harness to configure options
      models: models.models_full ?? models.models,
    },
  };
}

// Find-or-create a key, then compose everything needed to wire a harness.
// First-time path returns the raw key (shown once); an existing key delegates
// to gatewayConfig.
export async function gatewayUse(keyName = "zcode") {
  const cfg = await loadCfg();
  const keys = await keysMeta();
  if (keys.some((k) => k.name === keyName)) return gatewayConfig(keyName);
  const created = await keyCreate(keyName);
  if (!created.ok) return { ok: false, ...created };
  const raw = created.raw;
  const models = await fetchModels(raw);
  return {
    ok: true,
    keyName,
    baseUrl: cfg.baseUrl,
    apiKey: raw,
    note: `new key '${keyName}' created - its raw value is shown ONCE, save it; config below`,
    models: models.models,
    models_full: models.models_full ?? null,
    modelsError: models.error ?? null,
    provider: {
      baseUrl: `${cfg.baseUrl}/v1`,
      apiKey: raw,
      models: models.models_full ?? models.models,
    },
  };
}
