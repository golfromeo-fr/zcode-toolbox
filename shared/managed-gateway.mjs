// managed-gateway.mjs — shared control layer for ZCode plugins that manage a
// local Python gateway living in a git repo: clone, venv, pip install, start,
// stop, update. One source of truth for copilot-gateway and crousty-auto-router;
// vendored into each plugin as impl/vendor/managed-gateway.js by tools/vendor-shared.sh.
//
// A plugin supplies a descriptor `d` describing its gateway and a `loadCfg()`
// resolving its settings; the factory returns the lifecycle API. All git access
// is anonymous and hermetic; secrets are never logged or returned.
//
//   createManagedGateway({
//     pyPackage, repo, branch, minVersion,
//     serveOptions: { "--flag": { since, what, args: () => [".."] | null } },
//     serveArgs: (cfg) => base CLI args before serve options,
//     processMatch: (cmdline, cfg) => is this our gateway process (raw cmdline),
//     childEnv: (cfg) => extra env for the spawned serve process,
//     env: { python, git, idleExit },   // env var NAMES for overrides
//   }, loadCfg)
import { readFile, writeFile, rename, chmod, appendFile, mkdir, open } from "node:fs/promises";
import { spawn, execFile } from "node:child_process";
import { openSync, closeSync, readFileSync, existsSync, rmSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";

export function createManagedGateway(d, loadCfg) {
  // Fail at construction (import time) when the descriptor is incomplete. A
  // missing pyPackage silently disables the version mandate — the exact
  // regression this validation exists to prevent — so it must never load.
  const missing = [];
  for (const k of ["pyPackage", "repo", "branch", "minVersion"]) {
    if (typeof d?.[k] !== "string" || !d[k]) missing.push(k);
  }
  for (const k of ["serveArgs", "processMatch", "childEnv"]) {
    if (typeof d?.[k] !== "function") missing.push(k);
  }
  if (!d?.serveOptions || typeof d.serveOptions !== "object") missing.push("serveOptions");
  for (const k of ["python", "git", "idleExit"]) {
    if (typeof d?.env?.[k] !== "string" || !d.env[k]) missing.push(`env.${k}`);
  }
  if (typeof loadCfg !== "function") missing.push("loadCfg");
  if (missing.length) throw new TypeError(`createManagedGateway: incomplete descriptor (${missing.join(", ")})`);

  const IS_WIN = process.platform === "win32";
  // venv layout differs: Scripts\ on Windows, bin/ elsewhere
  function venvBin(cfg) { return join(cfg.path, ".venv", IS_WIN ? "Scripts" : "bin"); }
  const HEALTH_TIMEOUT_MS = 1500;
  const START_TIMEOUT_MS = 60_000; // slow machines; an early exit is noticed at once

  const GATEWAY_MIN_VERSION = d.minVersion;
  // The serve options are the descriptor's: each plugin decides which options
  // exist, what they need and since which gateway version they are supported.
  const SERVE_OPTIONS = d.serveOptions;

  // ---- version mandate: the extension mandates the gateway version it runs ----
  // It never passes the gateway an option the installed version does not know.
  //   minVersion   the oldest gateway this extension will start at all
  //   serveOptions every option the plugin adds to the serve command, each with
  //                the gateway version that introduced it
  // An install older than an option's version is updated first when this plugin
  // manages it, or started without that option, and the result says which.
  // A release that relies on a new gateway feature must (1) come after that
  // gateway commit is on origin/main and (2) raise the version here. copilot-gateway
  // 0.2.3 passed --idle-exit without this, and every install cloned before gateway
  // 0.1.1 stopped starting (incident of 2026-11-24).
  function parseVersion(v) {
    const m = /^\s*v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(v ?? ""));
    return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
  }
  // below zero when a is older than b, 0 when equal, above zero when newer;
  // null when either version is unknown
  function compareVersions(a, b) {
    const x = parseVersion(a);
    const y = parseVersion(b);
    if (!x || !y) return null;
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
    return 0;
  }
  // the newest gateway that any option in use needs
  function wantedVersion() {
    return Object.values(SERVE_OPTIONS)
      .filter((o) => o.args() != null)
      .reduce((w, o) => (compareVersions(o.since, w) > 0 ? o.since : w), GATEWAY_MIN_VERSION);
  }
  // The version that actually runs is the package installed in the venv. The git
  // tree can be ahead of it when a pip step failed, so the tree alone is not enough.
  let versionCache = { at: 0, key: null, val: undefined };
  function bustVersionCache() { versionCache = { at: 0, key: null, val: undefined }; }
  async function installedGatewayVersion(cfg) {
    if (!existsSync(cfg.py)) return null;
    if (versionCache.val !== undefined && versionCache.key === cfg.path && Date.now() - versionCache.at < 60_000) return versionCache.val;
    const r = await runStep(cfg.py, ["-c", `from importlib.metadata import version; print(version('${d.pyPackage}'))`], 15_000);
    const v = r.ok ? r.stdout.trim().slice(0, 40) : null;
    versionCache = { at: Date.now(), key: cfg.path, val: v };
    return v;
  }

  // the version written in the checkout's pyproject.toml: tells whether the venv is in step with the tree
  async function treeVersion(cfg) {
    try {
      const m = /^version\s*=\s*"([^"]+)"/m.exec(await readFile(join(cfg.path, "pyproject.toml"), "utf8"));
      return m ? m[1] : null;
    } catch {
      return null;
    }
  }

  async function gatewayRequirement(cfg) {
    const installed = await installedGatewayVersion(cfg);
    const req = {
      managed: cfg.path === cfg.installDir,
      installed,
      minVersion: GATEWAY_MIN_VERSION,
      wantedVersion: wantedVersion(),
      tooOld: compareVersions(installed, GATEWAY_MIN_VERSION) < 0,
      unsupported: Object.entries(SERVE_OPTIONS)
        .filter(([, o]) => o.args() != null && compareVersions(installed, o.since) < 0)
        .map(([name]) => name),
    };
    req.outdated = req.tooOld || req.unsupported.length > 0;
    return req;
  }

  // ---- atomic 0600 write (same discipline as config.write_private) ----
  async function writePrivate(path, text) {
    const tmp = `${path}.tmp`;
    await writeFile(tmp, text, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, path);
  }

  // ---- health probe ----
  async function healthz() {
    const cfg = await loadCfg();
    const t0 = Date.now();
    try {
      const resp = await fetch(`${cfg.baseUrl}/healthz`, {
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      return { up: resp.ok, latencyMs: resp.ok ? Date.now() - t0 : null };
    } catch {
      return { up: false, latencyMs: null };
    }
  }

  // ---- embedded install: clone -> venv -> pip ----
  function appendLog(cfg, line) {
    const stamp = new Date().toISOString().slice(0, 19);
    return appendFile(cfg.installLog, `[${stamp}] ${line}\n`, { mode: 0o600 }).catch(() => {});
  }
  
  function runStep(cmd, args, timeoutMs) {
    return new Promise((resolve) => {
      execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1 << 22, windowsHide: true }, (err, stdout, stderr) =>
        resolve({ ok: !err, stdout: String(stdout || ""), stderr: String(stderr || "") }));
    });
  }

  // TTL caches: gatewayStatus runs every 5s from the chip tick, so probes stay cheap
  let pyCache = { at: 0, val: null };
  async function findPython(cfg) {
    if (pyCache.val && Date.now() - pyCache.at < 30_000) return pyCache.val;
    const candidates = [
      process.env[d.env.python],
      "python3.13", "python3.12",
      ...(IS_WIN ? ["python"] : ["python3", "python"]),
    ].filter(Boolean);
    let out = null;
    for (const bin of candidates) {
      const r = await runStep(bin, ["-c", "import sys;print('%d.%d'%sys.version_info[:2])"], 5000);
      if (parseFloat(r.ok ? r.stdout.trim() : "0") >= 3.12) { out = { ok: true, bin, version: r.stdout.trim() }; break; }
    }
    if (!out) out = { ok: false, error: "no python >= 3.12 found (tried: " + candidates.join(", ") + ")" };
    pyCache = { at: Date.now(), val: out };
    return out;
  }

  // Hermetic git: credential helpers are cleared, terminal prompting is
  // disabled, and global/system config are replaced by an empty file. The repo
  // is public https; if it ever goes private the plugin fails fast instead of
  // silently using the user's GitHub credentials.
  // hermetic git config: a real empty file, NOT a device path. git-for-windows
  // normalizes os.devNull (\\.\nul) to //./nul and then treats it as a remote
  // ("unable to access '//./nul'"); /dev/null only works via mingw mapping. An
  // empty regular file is unambiguous on every platform.
  let emptyGitCfgPath = null;
  function emptyGitConfig(runtimeDir) {
    if (emptyGitCfgPath) return emptyGitCfgPath;
    // Outside the plugin dir ON PURPOSE: plugin updates replace the plugin dir,
    // which must never wipe the store/install.
    emptyGitCfgPath = join(runtimeDir, "gitconfig-empty");
    try {
      mkdirSync(runtimeDir, { recursive: true });
      writeFileSync(emptyGitCfgPath, "", { mode: 0o600 });
    } catch { }
    return emptyGitCfgPath;
  }

  function gitAnon(args, timeoutMs) {
    return new Promise((resolve) => {
      Promise.all([resolveGit(), loadCfg()]).then(([gitPath, cfg]) => {
        if (!gitPath) {
          resolve({ ok: false, stdout: "", stderr: "git not found" });
          return;
        }
        execFile(gitPath, ["-c", "credential.helper=", ...args], {
          timeout: timeoutMs,
          maxBuffer: 1 << 22,
          windowsHide: true,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0",
                 GIT_CONFIG_GLOBAL: emptyGitConfig(cfg.runtimeDir), GIT_CONFIG_SYSTEM: emptyGitConfig(cfg.runtimeDir) },
        }, (err, stdout, stderr) =>
          resolve({ ok: !err, stdout: String(stdout || ""), stderr: String(stderr || "") }));
      });
    });
  }

  // git discovery: the plugin's git override > PATH > standard Windows install
  // locations. The ZCode app process can predate a git install (stale PATH), so
  // on Windows PATH alone is not enough - probing the files is.
  let gitPathCache = null;
  async function resolveGit() {
    if (gitPathCache) return gitPathCache;
    const candidates = [];
    if (process.env[d.env.git]) candidates.push(process.env[d.env.git]);
    candidates.push("git");
    if (IS_WIN) {
      const pf = process.env.ProgramFiles || "C:\\Program Files";
      const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
      if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, "Programs", "Git", "cmd", "git.exe"));
      candidates.push(join(pf, "Git", "cmd", "git.exe"));
      candidates.push(join(pf86, "Git", "cmd", "git.exe"));
      if (process.env.USERPROFILE) candidates.push(join(process.env.USERPROFILE, "scoop", "apps", "git", "current", "cmd", "git.exe"));
    }
    for (const c of candidates) {
      if (c !== "git" && !existsSync(c)) continue;
      const r = await runStep(c, ["--version"], 5000);
      if (r.ok) { gitPathCache = c; return c; }
    }
    return null;
  }
  
  async function gitBin() {
    return resolveGit();
  }

  let gitCache = { at: 0, key: null, val: null };
  async function gitInfo(cfg) {
    if (gitCache.val && gitCache.key === cfg.path && Date.now() - gitCache.at < 30_000) return gitCache.val;
    let out;
    if (!existsSync(join(cfg.path, ".git"))) {
      out = { cloned: false, repo: d.repo, branch: null, commit: null };
    } else {
      const commit = await gitAnon(["-C", cfg.path, "rev-parse", "--short", "HEAD"], 5000);
      const branch = await gitAnon(["-C", cfg.path, "rev-parse", "--abbrev-ref", "HEAD"], 5000);
      out = { cloned: true, repo: d.repo, branch: branch.ok ? branch.stdout.trim() : null, commit: commit.ok ? commit.stdout.trim() : null };
    }
    gitCache = { at: Date.now(), key: cfg.path, val: out };
    return out;
  }

  // ---- cross-process lock: one install/update/start at a time, across processes ----
  // The view tools run in the extension host and the MCP tools in a separate
  // process, both on the same runtime dir, so an in-memory promise is not enough.
  // mkdir is atomic. A lock whose owner is gone, or that is older than any of
  // these steps can take, is stale and gets removed.
  const LOCK_STALE_MS = 20 * 60_000;
  function pidAlive(pid) {
    try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; } // signal 0 only probes
  }
  async function withRuntimeLock(cfg, name, fn, waitMs = 10 * 60_000) {
    const dir = join(cfg.runtimeDir, `${name}.lock`);
    mkdirSync(cfg.runtimeDir, { recursive: true });
    const t0 = Date.now();
    for (;;) {
      try {
        mkdirSync(dir);
        break;
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        let owner = null;
        let age = 0;
        try { owner = parseInt(readFileSync(join(dir, "pid"), "utf8").trim(), 10) || null; } catch { }
        try { age = Date.now() - statSync(dir).mtimeMs; } catch { }
        const stale = age > LOCK_STALE_MS || (owner ? !pidAlive(owner) : age > 30_000);
        if (stale) {
          try { rmSync(dir, { recursive: true, force: true }); } catch { }
          continue;
        }
        if (Date.now() - t0 > waitMs) {
          throw new Error(`another ${name} is still running (pid ${owner ?? "?"}); try again when it has finished`);
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    try { writeFileSync(join(dir, "pid"), String(process.pid), { mode: 0o600 }); } catch { }
    try {
      return await fn();
    } finally {
      // only our own lock: it may have been taken over as stale while we ran
      try {
        const owner = parseInt(readFileSync(join(dir, "pid"), "utf8").trim(), 10);
        if (owner === process.pid) rmSync(dir, { recursive: true, force: true });
      } catch { }
    }
  }

  let installPromise = null;
  async function ensureInstall(cfg) {
    if (existsSync(cfg.cli)) return { ok: true, fresh: false };
    if (installPromise) return installPromise;
    installPromise = withRuntimeLock(cfg, "install", async () => {
      // another process may have finished the install while this one waited for the lock
      if (existsSync(cfg.cli)) return { ok: true, fresh: false };
      const r = await doInstall(cfg);
      if (r.ok) bustVersionCache();
      return r;
    }).catch((e) => ({ ok: false, error: String(e).slice(0, 300) }))
      .finally(() => { installPromise = null; });
    return installPromise;
  }

  async function doInstall(cfg) {
    const steps = [];
    try {
      await mkdir(cfg.path, { recursive: true });
      // 1. source: clone from GitHub into the managed install dir. Only the
      // plugin-owned dir is ever wiped/re-cloned (regenerable; the data store is
      // separate); an explicit gateway_path checkout is never touched.
      {
        const managed = cfg.path === cfg.installDir;
        if (!existsSync(join(cfg.path, ".git"))) {
          if (!managed) {
            return { ok: false, error: `no git tree in gateway_path: ${cfg.path}` };
          }
          if (existsSync(join(cfg.path, "pyproject.toml"))) {
            await rmSync(cfg.path, { recursive: true, force: true });
            steps.push("stale install dir wiped");
            await appendLog(cfg, "stale non-git install dir wiped for re-clone");
          }
          const git = await gitBin();
          if (!git) {
            return { ok: false, error: gitMissingError() };
          }
          const c = await gitAnon(["clone", d.repo, cfg.path], 300_000);
          if (!c.ok) {
            await appendLog(cfg, `clone failed: ${c.stderr.slice(0, 300)}`);
            return { ok: false, error: `git clone failed: ${c.stderr.slice(0, 200)}` };
          }
          steps.push("cloned from GitHub");
          await appendLog(cfg, `cloned ${d.repo}`);
        }
      }
      // 2. python >= 3.12
      const py = await findPython(cfg);
      if (!py.ok) { await appendLog(cfg, py.error); return { ok: false, error: py.error }; }
      steps.push(`python ${py.version}`);
      await appendLog(cfg, `using ${py.bin} (${py.version})`);
      // 3. venv
      if (!existsSync(cfg.py)) {
        const v = await runStep(py.bin, ["-m", "venv", join(cfg.path, ".venv")], 120_000);
        if (!v.ok) { await appendLog(cfg, `venv failed: ${v.stderr.slice(0, 300)}`); return { ok: false, error: `venv create failed: ${v.stderr.slice(0, 200)}` }; }
        steps.push("venv created");
        await appendLog(cfg, "venv created");
      }
      // 4. deps (network needed once; pyproject drives the versions)
      const pip = join(venvBin(cfg), IS_WIN ? "pip.exe" : "pip");
      const p = await runStep(pip, ["install", "--quiet", "--disable-pip-version-check", cfg.path], 420_000);
      if (!p.ok) { await appendLog(cfg, `pip failed: ${p.stderr.slice(0, 500)}`); return { ok: false, error: `pip install failed: ${p.stderr.slice(0, 300)}` }; }
      steps.push("pip install done");
      await appendLog(cfg, "pip install done");
      return { ok: true, fresh: true, steps };
    } catch (e) {
      return { ok: false, error: String(e).slice(0, 300) };
    }
  }
  
  function gitMissingError() {
    return IS_WIN
      ? "git not found - install Git for Windows (git-scm.com, default options), then try again (restart ZCode if it persists)"
      : "git not found - install git, then try again";
  }

  // ---- update: bring the managed install up to origin/<branch> ----
  // Bring the managed install up to origin/<branch> and make the venv match the
  // tree. Managed installs only: an external gateway_path checkout is never
  // written to. Every git call goes through the resolved, hermetic git, and a
  // step that cannot run is an error, never "already on latest".
  async function updateTree(cfg) {
    return withRuntimeLock(cfg, "update", async () => {
      if (!(await gitBin())) return { ok: false, error: gitMissingError() };
      const f = await gitAnon(["-C", cfg.path, "fetch", "origin", "--quiet"], 120_000);
      if (!f.ok) return { ok: false, error: `git fetch failed: ${f.stderr.slice(0, 200)}` };
      const behind = await gitAnon(["-C", cfg.path, "rev-list", "--count", `HEAD..origin/${d.branch}`], 10_000);
      if (!behind.ok) return { ok: false, error: `git rev-list failed: ${behind.stderr.slice(0, 200)}` };
      const n = Number(behind.stdout.trim());
      if (!Number.isInteger(n) || n < 0) return { ok: false, error: `git rev-list gave an unexpected answer: ${behind.stdout.trim().slice(0, 40)}` };
      const commitBefore = (await gitInfo(cfg)).commit;
      // nothing to do when the tree is current and the venv already matches it
      const installed = await installedGatewayVersion(cfg);
      if (n === 0 && installed != null && compareVersions(installed, await treeVersion(cfg)) === 0) {
        return { ok: true, updated: false, behind: 0, commit: commitBefore };
      }
      if (n > 0) {
        const r = await gitAnon(["-C", cfg.path, "reset", "--hard", `origin/${d.branch}`], 30_000);
        if (!r.ok) return { ok: false, error: `git reset failed: ${r.stderr.slice(0, 200)}` };
        await appendLog(cfg, `updated: ${n} commit(s), reset to origin/${d.branch}`);
      }
      // pip is mandatory: the CLI runs the copy installed in the venv, not the tree
      const pip = join(venvBin(cfg), IS_WIN ? "pip.exe" : "pip");
      const p = await runStep(pip, ["install", "--quiet", "--disable-pip-version-check", cfg.path], 420_000);
      if (!p.ok) return { ok: false, error: `pip install after update failed: ${p.stderr.slice(0, 200)}` };
      bustVersionCache();
      gitCache = { at: 0, key: null, val: null };
      return { ok: true, updated: true, behind: n, commit: (await gitInfo(cfg)).commit, commitBefore };
    });
  }

  // Poll until the gateway answers, it exits, or the time is up. The timeout is
  // generous for slow machines because an early exit is noticed at once.
  async function awaitStart(state, timeoutMs = START_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (state.exited) return { up: false };
      const h = await healthz();
      if (h.up) return h;
      if (Date.now() > deadline) return { up: false };
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  async function startInstalled(cfg, inst) {
    const notes = [];
    let req = await gatewayRequirement(cfg);
    let healed = null;
    if (req.outdated && req.managed) {
      // the extension mandates the gateway version: bring the install up to date first
      const upd = await updateTree(cfg);
      if (!upd.ok) {
        notes.push(`The gateway could not be updated: ${upd.error}`);
      } else {
        healed = { from: req.installed, to: await installedGatewayVersion(cfg), behind: upd.behind, commit: upd.commit };
        req = await gatewayRequirement(cfg);
      }
    }
    if (req.tooOld) {
      return {
        ok: false, gateway: req, healed, notes,
        message: `Not started: this extension needs gateway ${GATEWAY_MIN_VERSION} or newer, and ${req.installed} is installed.`,
        error: `gateway ${req.installed} is older than the minimum ${GATEWAY_MIN_VERSION}`,
        hint: req.managed ? "update the gateway (update…), then start again" : `update the checkout at ${cfg.path} yourself, then start again`,
      };
    }
    // only the options this gateway knows
    const args = d.serveArgs(cfg);
    const omitted = [];
    for (const [name, o] of Object.entries(SERVE_OPTIONS)) {
      const a = o.args();
      if (a == null) continue; // switched off by its setting
      if (req.unsupported.includes(name)) omitted.push(name); else args.push(name, ...a);
    }
    const messages = [];
    if (healed) {
      const count = healed.behind ? ` (${healed.behind} commit${healed.behind === 1 ? "" : "s"})` : "";
      messages.push(`Gateway updated from ${healed.from ?? "?"} to ${healed.to ?? "?"}${count}, then started.`);
    }
    for (const name of omitted) {
      const why = req.managed ? " and the update did not succeed" : ` and the checkout at ${cfg.path} is not changed by this plugin`;
      messages.push(`Started without ${SERVE_OPTIONS[name].what}: gateway ${req.installed} is older than ${SERVE_OPTIONS[name].since}${why}.`);
    }
    if (!messages.length) messages.push("Gateway is up.");
  
    await appendLog(cfg, `serve starting on ${cfg.host}:${cfg.port}${omitted.length ? ` (without ${omitted.join(", ")})` : ""}`);
    const logFrom = fileEnd(cfg.serveLog);
    let child;
    try {
      const log = openSync(cfg.serveLog, "a");
      child = spawn(cfg.cli, args, {
        detached: true,
        windowsHide: true,
        stdio: ["ignore", log, log],
        env: { ...process.env, ...d.childEnv(cfg) },
      });
      closeSync(log);
    } catch (e) {
      return { ok: false, gateway: req, healed, omitted, notes, message: "The gateway could not be launched.", error: String(e).slice(0, 200) };
    }
    // Watch it from the first moment: an exit before /healthz answers is the
    // gateway's own verdict and must come back at once, not after the timeout.
    const state = {};
    const onExit = (code, signal) => { state.exited = { code, signal }; };
    const onSpawnError = (e) => { state.exited = { error: String(e) }; };
    child.on("exit", onExit);
    child.on("error", onSpawnError);
    child.unref();
    // this plugin started it: remember the number so that stop can find it again
    try { await writeFile(join(cfg.runtimeDir, "serve.pid"), String(child.pid ?? ""), { mode: 0o600 }); } catch { }
    const up = await awaitStart(state);
    child.removeListener("exit", onExit);
    const extra = { gateway: req, healed, omitted, notes, args };
    if (up.up) {
      return { ok: true, installed: inst.fresh === true, steps: inst.steps ?? [], message: messages.join(" "), ...up, ...extra };
    }
    try { rmSync(join(cfg.runtimeDir, "serve.pid"), { force: true }); } catch { }
    const detail = await serveLogTail(cfg, logFrom);
    if (state.exited) {
      const how = state.exited.error ?? (state.exited.code != null ? `code ${state.exited.code}` : state.exited.signal ?? "an unknown status");
      return { ok: false, message: "The gateway exited at once instead of starting.", ...extra, error: `the gateway process exited with ${how}`, detail };
    }
    return {
      ok: false,
      message: `The gateway did not answer on ${cfg.baseUrl} within ${Math.round(START_TIMEOUT_MS / 1000)} s.`,
      ...extra,
      error: "the gateway did not come up",
      detail,
      log: cfg.serveLog,
    };
  }

  // ---- lifecycle ----
  async function gatewayStart() {
    const cfg = await loadCfg();
    const h = await healthz();
    if (h.up) return { ok: true, already: true, message: "The gateway was already running.", ...h };
    const inst = await ensureInstall(cfg);
    if (!inst.ok) {
      return { ok: false, error: inst.error, message: "The gateway could not be installed.", hint: `install needs python>=3.12 + network for pip; log: ${cfg.installLog}` };
    }
    try {
      return await withRuntimeLock(cfg, "start", async () => {
        // another process may have started it while this one waited for the lock
        const again = await healthz();
        if (again.up) return { ok: true, already: true, message: "The gateway was already running.", ...again };
        return startInstalled(cfg, inst);
      });
    } catch (e) {
      return { ok: false, error: String(e).slice(0, 300) };
    }
  }

  function fileEnd(path) {
    try { return statSync(path).size; } catch { return 0; }
  }
  
  // The gateway's last words in serve.log since a given point, without the noise
  // of the health polls (about two lines per 5 s while a view or chip polls).
  async function serveLogTail(cfg, fromByte, maxLines = 12) {
    try {
      const size = statSync(cfg.serveLog).size;
      const start = Math.max(fromByte, size - 64 * 1024);
      const fh = await open(cfg.serveLog, "r");
      try {
        const buf = Buffer.alloc(size - start);
        const { bytesRead } = await fh.read(buf, 0, buf.length, start);
        return buf.subarray(0, bytesRead).toString("utf8")
          .split("\n").map((l) => l.replace(/\r$/, "").trimEnd())
          .filter((l) => l && !l.includes("/healthz")).slice(-maxLines).join("\n");
      } finally {
        await fh.close();
      }
    } catch {
      return "";
    }
  }

  // Update like a manual install would, for the install this plugin manages.
  async function gatewayUpdate() {
    const cfg = await loadCfg();
    if (!existsSync(join(cfg.path, ".git"))) {
      return { ok: false, message: "Nothing to update yet.", error: "no git tree yet - run gateway_start first (it clones the repo)" };
    }
    if (cfg.path !== cfg.installDir) {
      // never write to an external checkout: say what to do instead
      const info = await gitInfo(cfg);
      return {
        ok: false, managed: false, path: cfg.path, commit: info.commit, installedVersion: await installedGatewayVersion(cfg),
        message: "This checkout is not managed by this plugin, so it was not changed.",
        error: `update it yourself: git -C "${cfg.path}" pull && "${cfg.py}" -m pip install "${cfg.path}"`,
      };
    }
    const wasUp = (await healthz()).up;
    const r = await updateTree(cfg);
    if (!r.ok) return { ok: false, message: "Update failed.", error: r.error };
    let restarted = false;
    if (r.updated && wasUp) {
      await gatewayStop();
      const again = await gatewayStart();
      if (!again.ok) return { ok: false, message: "Updated, but the gateway did not restart.", error: again.error ?? "unknown", detail: again.detail, behind: r.behind };
      restarted = true;
    }
    const gateway = await gatewayRequirement(cfg);
    let message;
    if (!r.updated) message = `Already on the latest version (commit ${r.commit}).`;
    else if (!r.behind) message = `Reinstalled the gateway to match the checkout (commit ${r.commit}).`;
    else message = `Updated: ${r.behind} commit${r.behind === 1 ? "" : "s"}, now at ${r.commit}${restarted ? "; the gateway was restarted" : ""}.`;
    return { ok: true, updated: r.updated, behind: r.behind, commit: r.commit, restarted, gateway, message };
  }

  // The command line of a process, or null when there is none.
  async function processCommandLine(pid) {
    if (IS_WIN) {
      const r = await runStep("powershell", ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${Number(pid)}').CommandLine`], 20_000);
      return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
    }
    if (process.platform === "darwin") {
      const r = await runStep("ps", ["-p", String(Number(pid)), "-o", "command="], 10_000);
      return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
    }
    try {
      return readFileSync(`/proc/${Number(pid)}/cmdline`, "utf8").replaceAll("\0", " ") || null;
    } catch {
      return null;
    }
  }
  
  // Is this the gateway this plugin started from this install? The descriptor
  // decides from the command line. A serve.pid left behind by a crash, the idle
  // exit or a reboot can point at any process, because numbers get reused.
  function isOurGateway(cmdline, cfg) {
    return d.processMatch(String(cmdline ?? ""), cfg);
  }

  // Stop the gateway this plugin started, and nothing else. A serve.pid that
  // does not belong to a gateway from this install is removed, never signalled.
  async function gatewayStop() {
    const cfg = await loadCfg();
    const pidFile = join(cfg.runtimeDir, "serve.pid");
    let pid = null;
    try { pid = parseInt(readFileSync(pidFile, "utf8").trim(), 10); } catch { }
    let ours = null;
    if (Number.isInteger(pid) && pid > 0) {
      if (isOurGateway(await processCommandLine(pid), cfg)) ours = pid;
      else { try { rmSync(pidFile, { force: true }); } catch { } }
    }
    const h = await healthz();
    if (!h.up) {
      return { ok: true, stopped: false, running: false, message: ours ? "The gateway is stopping or was not running." : "The gateway was not running.", ...h };
    }
    if (!ours) {
      return {
        ok: false, stopped: false, running: true, ...h,
        message: `Something else is answering on port ${cfg.port}. This plugin only stops the gateway it started.`,
        error: `a process this plugin did not start is answering on ${cfg.baseUrl}`,
      };
    }
    try { process.kill(ours); } catch { /* gone already */ }
    await waitForHealth(false, 10_000);
    const after = await healthz();
    if (after.up) {
      return { ok: false, stopped: false, running: true, ...after, message: "The gateway did not stop.", error: "the gateway is still answering after being asked to stop" };
    }
    try { rmSync(pidFile, { force: true }); } catch { }
    return { ok: true, stopped: true, running: false, ...after, message: "Gateway stopped." };
  }

  // After an idle exit, a crash or a reboot, serve.pid names a process that is
  // gone or that reused the number. Drop it so that nothing ever acts on it.
  async function dropStalePidFile(cfg) {
    const pidFile = join(cfg.runtimeDir, "serve.pid");
    let pid = null;
    try { pid = parseInt(readFileSync(pidFile, "utf8").trim(), 10); } catch { return; }
    if (isOurGateway(await processCommandLine(pid), cfg)) return;
    try { rmSync(pidFile, { force: true }); } catch { }
  }

  // Best effort: ask the OS to open the URL in the default browser. Resolves true
  // only when an opener really launched it (found + exit 0); false when there is
  // none (no xdg-open or no default browser: common on VMs and remote desktops).
  // Callers must still show the URL as text that can be typed by hand.
  async function openInBrowser(url) {
    const cmd = process.platform === "darwin" ? "open"
      : process.platform === "win32" ? "cmd" : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    return new Promise((resolve) => {
      let child;
      let timer = null;
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      try {
        child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
      } catch {
        return resolve(false);
      }
      // openers hand the URL over and exit at once; if one keeps running, assume
      // it did its job rather than wait on it
      timer = setTimeout(() => done(true), 5000);
      child.on("error", () => done(false));
      child.on("exit", (code) => done(code === 0));
      child.unref();
    });
  }

  // ---- for tests: forget everything cached about an install ----
  // A change made behind this module's back (a downgrade, a new checkout) is seen at once.
  function resetCaches() {
    bustVersionCache();
    gitCache = { at: 0, key: null, val: null };
    pyCache = { at: 0, val: null };
  }

  // Poll until the gateway answers (or not), it exits, or the time is up.
  async function waitForHealth(up, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const h = await healthz();
      if (h.up === up) return h;
      await new Promise((r) => setTimeout(r, 400));
    }
    return healthz();
  }

  // ---- status core: what the shared layer knows; a plugin adds its own fields ----
  async function gatewayStatusCore() {
    const cfg = await loadCfg();
    const h = await healthz();
    if (!h.up) await dropStalePidFile(cfg);
    return {
      up: h.up,
      latencyMs: h.latencyMs,
      baseUrl: cfg.baseUrl,
      path: cfg.path,
      ...(cfg.dataDir ? { dataDir: cfg.dataDir } : {}),
      installDir: cfg.installDir,
      repo: d.repo,
      platform: process.platform,
      pythonOk: (await findPython(cfg)).ok,
      installing: installPromise != null,
      venvOk: existsSync(cfg.cli),
      idleExitMin: Number(process.env[d.env.idleExit] ?? "30"),
      git: await gitInfo(cfg),
      gateway: await gatewayRequirement(cfg),
    };
  }

  return {
    healthz, gatewayStart, gatewayStop, gatewayUpdate,
    status: gatewayStatusCore,
    writePrivate, openInBrowser, processCommandLine, ensureInstall,
    resetCaches,
  };
}
