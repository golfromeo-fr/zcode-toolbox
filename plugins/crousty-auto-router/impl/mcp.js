#!/usr/bin/env node
// crousty-auto-router MCP server: exposes the local gateway's control plane as
// MCP tools over stdio (zero-dep, line-delimited JSON-RPC 2.0). Launched from
// the plugin manifest's mcpServers entry. The protocol plumbing below is shared
// with the copilot-gateway MCP server by design (same shape, same guarantees).
import { gatewayStatus, gatewayStart, gatewayStop, gatewayUpdate, gatewayConfig,
         setKey, clearKey } from "./gateway.js";

const VERSION = "0.1.0";

// ---- protocol plumbing ----
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    handleLine(line).catch((e) => {
      process.stderr.write(`crousty-auto-router mcp: ${String(e).slice(0, 300)}\n`);
    });
  }
});

// Tools mutate shared gateway state via read-modify-write files/CLI — run
// strictly one at a time so parallel harness calls can't race each other.
let queueTail = Promise.resolve();
function enqueue(fn) {
  const next = queueTail.then(fn, fn);
  queueTail = next.catch(() => {});
  return next;
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleLine(line) {
  const msg = JSON.parse(line);
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return;
  if (msg.id === undefined || msg.id === null) return; // notification: no reply
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0", id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "crousty-auto-router", version: VERSION },
      },
    });
    return;
  }
  if (msg.method === "ping") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0", id: msg.id,
      result: {
        tools: Object.entries(TOOLS).map(([name, t]) => ({
          name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      },
    });
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    const t = TOOLS[name];
    if (!t) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown tool: ${name}` } });
      return;
    }
    try {
      const out = await enqueue(() => t.run(args));
      send({
        jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out, null, 1) }] },
      });
    } catch (e) {
      send({
        jsonrpc: "2.0", id: msg.id,
        result: { isError: true, content: [{ type: "text", text: String(e).slice(0, 400) }] },
      });
    }
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
}
const obj = (props, req = null) => ({ type: "object", properties: props, required: req ?? [] });
const s = (desc) => ({ type: "string", description: desc });

const TOOLS = {
  crousty_status: {
    description: "Local crousty-auto-router gateway: up/down + latency, version, router models, key mode (forwarded from the harness vs set on the gateway), counters (requests, adjusted, healed), install info.",
    inputSchema: obj({}),
    run: () => gatewayStatus(),
  },
  crousty_start: {
    description: "Start the gateway. First run clones it from GitHub and installs it (git, python>=3.12, network once). An installed gateway older than this extension needs is updated first on a plugin-managed install, or started without the newer feature; the result says which. No-op when already up. Always relay its message, notes, error and detail.",
    inputSchema: obj({}),
    run: () => gatewayStart(),
  },
  crousty_stop: {
    description: "Stop the gateway this extension started, and nothing else. When the gateway is not running or something else answers on the port, nothing is signalled and the result says so.",
    inputSchema: obj({}),
    run: () => gatewayStop(),
  },
  crousty_update: {
    description: "Update the plugin-managed gateway to the latest on its main branch: fetch, reset, reinstall, restart if it was running. Never changes an external gateway_path checkout; returns the command to run there instead. A step that cannot run is an error, never 'already on latest'.",
    inputSchema: obj({}),
    run: () => gatewayUpdate(),
  },
  crousty_config: {
    description: "Provider recipes for pointing a harness at the gateway: ZCode provider settings (Anthropic Messages), Codex config.toml (Responses), OpenAI-compatible tools (Chat Completions). Includes baseUrl, models and where the Alibaba key belongs.",
    inputSchema: obj({}),
    run: () => gatewayConfig(),
  },
  crousty_set_key: {
    description: "Optional: store the Alibaba key (sk-sp-...) in the gateway's .env (mode 0600). Default is the key living in the harness (ZCode provider settings) with the gateway forwarding it. Stop + start the gateway for it to take effect.",
    inputSchema: obj({ apiKey: s("Alibaba API key, sk-sp-...") }, ["apiKey"]),
    run: (a) => setKey(String(a.apiKey ?? "")),
  },
  crousty_clear_key: {
    description: "Remove CROUSTY_API_KEY from the gateway's .env; the gateway forwards the harness key again (the default).",
    inputSchema: obj({}),
    run: () => clearKey(),
  },
};
