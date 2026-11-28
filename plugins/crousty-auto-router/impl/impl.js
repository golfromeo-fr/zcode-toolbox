// crousty-auto-router in-process impl: composer chip + side-pane gateway view.
// Chip: up/down + latency, tooltip with version/models/key mode/counters; polls
// gatewayStatus() every 5s (healthz 1.5s timeout). A service has no session
// events, so chip scope comes from ctx.workbench.visibleSessions() each tick.
import { gatewayStatus, gatewayStart, gatewayStop, gatewayUpdate, setKey, clearKey, gatewayConfig } from "./gateway.js";

const POLL_MS = 5000;
let timer = null;

export async function activate(ctx) {
  const rendered = new Map(); // sessionId -> last chip payload (skip no-op updates)
  const views = new Set(); // open "gateway" view instances
  let lastSnapshot = ""; // serialized status; change-detects view notifications
  const stateUri = `ui://${ctx.extension.id}/state`;

  const chipFor = (st) => {
    if (!st || st.up === false) {
      // an outdated install is the one case where "down" has a cause worth naming
      const why = st?.gateway?.outdated
        ? `gateway ${st.gateway.installed} is out of date (this extension wants ${st.gateway.wantedVersion}); start updates it first`
        : "gateway not running; press start";
      return { text: `cr down${st?.gateway?.outdated ? " · outdated" : ""}`, tooltip: `crousty-auto-router v${ctx.extension.version} · ${why}` };
    }
    const c = st.counters ?? {};
    const parts = [
      `crousty-auto-router v${ctx.extension.version}`,
      st.baseUrl,
      ...(st.gateway?.outdated ? [`gateway ${st.gateway.installed} is out of date (this extension wants ${st.gateway.wantedVersion}); start or update brings it up to date`] : []),
      `models ${st.models ?? "?"}`,
      `key ${st.keyMode}`,
      `req ${c.requests ?? 0} · adjusted ${c.adjusted ?? 0} · healed ${c.healed ?? 0}`,
    ];
    return {
      text: `cr ${st.latencyMs ?? "?"}ms${st.gateway?.outdated ? " · outdated" : ""}`,
      tooltip: parts.join(" · ").slice(0, 400),
    };
  };

  const renderChip = (sessionId, st) => {
    const payload = chipFor(st);
    const prev = rendered.get(sessionId);
    if (prev && prev.text === payload.text && prev.tooltip === payload.tooltip) return;
    rendered.set(sessionId, payload);
    try {
      ctx.slots.update("gateway", payload, { sessionId });
    } catch {
      // slot updates must never break the poll loop
    }
  };
  const tick = async () => {
    let st = null;
    try {
      st = await gatewayStatus();
    } catch {
      st = null; // render down-state on transient control-layer errors
    }
    for (const s of (await ctx.workbench.visibleSessions().catch(() => [])) ?? []) {
      if (s.sessionId) renderChip(s.sessionId, st);
    }
    const snap = JSON.stringify(st ?? { down: true });
    if (views.size && snap !== lastSnapshot) {
      lastSnapshot = snap;
      for (const view of views) {
        try {
          view.notify(stateUri);
        } catch {
          // a dead view must not break the poll loop
        }
      }
    }
  };

  timer = setInterval(() => void tick(), POLL_MS);
  if (timer.unref) timer.unref();
  const viewTools = {
    status: { description: "Full gateway status: up/latency, version, models, key mode, counters, install info", inputSchema: { type: "object", properties: {} }, run: () => gatewayStatus() },
    start: { description: "Start the gateway. First run clones from GitHub and installs it. An installed gateway older than this extension is updated first (managed install) or started without the newer feature; the result says which", inputSchema: { type: "object", properties: {} }, run: () => gatewayStart() },
    stop: { description: "Stop the gateway this extension started, and nothing else; the result says when it was not running or something else is on the port", inputSchema: { type: "object", properties: {} }, run: () => gatewayStop() },
    update: { description: "Update the plugin-managed gateway to the latest on its main branch (fetch, reset, reinstall, restart if it was running); never changes an external checkout", inputSchema: { type: "object", properties: {} }, run: () => gatewayUpdate() },
    setKey: { description: "Store the Alibaba key (sk-sp-...) in the gateway's .env (0600); the gateway stops forwarding the harness key", inputSchema: { type: "object", properties: { apiKey: { type: "string" } }, required: ["apiKey"] }, run: (a) => setKey(String(a?.apiKey ?? "")) },
    clearKey: { description: "Remove CROUSTY_API_KEY from the gateway's .env; the gateway forwards the harness key again", inputSchema: { type: "object", properties: {} }, run: () => clearKey() },
    config: { description: "Provider recipes for pointing a harness (ZCode, Codex, OpenAI-style) at the gateway", inputSchema: { type: "object", properties: {} }, run: () => gatewayConfig() },
  };
  ctx.views.register("gateway", {
    entry: "./view.html",
    onDidOpen: (view) => {
      views.add(view);
      ctx.log.info(`CROUSTY_GATEWAY didOpen view=${view.id}`);
      view.onDidClose(() => views.delete(view));
    },
    tools: viewTools,
    resources: {
      [stateUri]: {
        mimeType: "application/json",
        read: async () => JSON.stringify({ revision: Date.now() }),
      },
    },
  });

  ctx.commands.register("open", async (call) => {
    const scope = call.scope.kind === "session" ? { sessionId: call.scope.sessionId } : undefined;
    await ctx.views.open("gateway", scope);
  });

  ctx.log.info(`CROUSTY_GATEWAY activated v${ctx.extension.version}`);
}

export async function deactivate() {
  if (timer) clearInterval(timer);
  timer = null;
}
