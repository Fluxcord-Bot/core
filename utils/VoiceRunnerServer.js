import { WebSocketServer, WebSocket } from "ws";
import http from "node:http";
import { log } from "./Logger.js";
import Config from "./ConfigHandler.js";
const PORT = Config.RunnerWsPort;
const SECRET = Config.RunnerSecret;
const runnerAvailableListeners = new Set();
import Package from "../package.json" with { type: "json" };
import getCommitHash from "../utils/GetCommitHash.js";
const runners = new Map();
const channelRunner = new Map();
const handlers = new Map();
const pendingSpawns = new Map();
const channelGenerations = new Map();
function runnerLoad(ws) {
  let n = 0;
  for (const assigned of channelRunner.values()) {
    if (assigned === ws) n += 1;
  }
  return n;
}
function gap(left, right, width) {
  const spaces = Math.max(width - left.length - right.length, 0);
  return left + " ".repeat(spaces) + right;
}
const text = `███████╗██╗     ██╗   ██╗██╗  ██╗ ██████╗ ██████╗ ██████╗ ██████╗
██╔════╝██║     ██║   ██║╚██╗██╔╝██╔════╝██╔═══██╗██╔══██╗██╔══██╗
█████╗  ██║     ██║   ██║ ╚███╔╝ ██║     ██║   ██║██████╔╝██║  ██║
██╔══╝  ██║     ██║   ██║ ██╔██╗ ██║     ██║   ██║██╔══██╗██║  ██║
██║     ███████╗╚██████╔╝██╔╝ ██╗╚██████╗╚██████╔╝██║  ██║██████╔╝
╚═╝     ╚══════╝ ╚═════╝ ╚═╝  ╚═╝ ╚═════╝ ╚═════╝ ╚═╝  ╚═╝╚═════╝
${gap("Voice Runner WS Server", `Version ${Package.version}+${getCommitHash()}`, 65)}

This is Fluxcord's voice runner WebSocket server. Voice runners
connect here to receive jobs that bridge voice channels between
Discord and Fluxer.

You should not be here. There is nothing here to query.

Self-host Fluxcord: https://fluxcord.jbcrn.dev/self-hosting
Fluxcord Support:   https://fluxer.gg/jbcrn
                    https://fluxfur.com/invite/fluxcord
                    https://discord.jbcrn.dev`;
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(text);
});

const wss = new WebSocketServer({ server });
server.listen(PORT, () => {
  log("VOICE", `Runner server listening on :${PORT}`);
});
wss.on("connection", (ws, req) => {
  if (req.headers["x-runner-secret"] !== SECRET) {
    ws.close(4001, "Unauthorized");
    return;
  }
  runners.set(ws, { region: "" });
  ws.on("message", data => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg.type === "hello") {
      const meta = runners.get(ws);
      if (meta) meta.region = msg.region ?? "";
      log("VOICE", `Runner connected (region: ${msg.region || "any"})`);
      for (const listener of runnerAvailableListeners) {
        listener();
      }
      return;
    }
    const h = handlers.get(msg.channelId);
    if (!h) return;
    const expectedGeneration = channelGenerations.get(msg.channelId);
    if (msg.generation !== undefined && expectedGeneration !== undefined && msg.generation !== expectedGeneration) {
      return;
    }
    if (msg.type === "message") h.onMessage(msg.msg);
    else if (msg.type === "exit") {
      handlers.delete(msg.channelId);
      channelRunner.delete(msg.channelId);
      pendingSpawns.delete(msg.channelId);
      h.onExit(msg.code);
    } else if (msg.type === "error") h.onError(msg.message);
    else if (msg.type === "busy") {
      const req = pendingSpawns.get(msg.channelId);
      channelRunner.delete(msg.channelId);
      if (req) {
        const next = selectRunner(req.livekitUrl, ws);
        if (next) {
          channelRunner.set(msg.channelId, next);
          next.send(JSON.stringify({ type: "spawn", channelId: msg.channelId, env: req.env, generation: req.generation }));
          return;
        }
        pendingSpawns.delete(msg.channelId);
      }
      handlers.delete(msg.channelId);
      h.onExit(8);
    }
  });
  ws.on("close", () => {
    const meta = runners.get(ws);
    log("VOICE", `Runner disconnected (region: ${meta?.region || "any"})`);
    runners.delete(ws);
    for (const [channelId, assignedRunner] of channelRunner) {
      if (assignedRunner !== ws) continue;
      channelRunner.delete(channelId);
      const h = handlers.get(channelId);
      if (!h) continue;
      handlers.delete(channelId);
      h.onExit(null);
    }
  });
});
export function hasRunner() {
  for (const [ws] of runners) {
    if (ws.readyState === WebSocket.OPEN) return true;
  }
  return false;
}
export function onRunnerAvailable(listener) {
  runnerAvailableListeners.add(listener);
  return () => {
    runnerAvailableListeners.delete(listener);
  };
}
let selectionCursor = 0;

function selectRunner(livekitUrl, exclude) {
  const candidates = [];
  for (const [ws, meta] of runners) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    if (exclude && ws === exclude) continue;
    candidates.push({ ws, meta, load: runnerLoad(ws) });
  }
  if (candidates.length === 0) return null;

  const minLoad = Math.min(...candidates.map(c => c.load));
  const tied = candidates.filter(c => c.load === minLoad);
  const chosen = tied[selectionCursor % tied.length];
  selectionCursor = (selectionCursor + 1) % tied.length;
  return chosen.ws;
}
export function spawnBridge(channelId, livekitUrl, env, callbacks) {
  const runner = selectRunner(livekitUrl, null);
  if (!runner) {
    log("VOICE", "No runner available, cannot spawn bridge");
    return false;
  }
  const previousRunner = channelRunner.get(channelId);
  if (previousRunner && previousRunner !== runner && previousRunner.readyState === WebSocket.OPEN) {
    previousRunner.send(JSON.stringify({ type: "kill", channelId }));
  }
  const generation = (channelGenerations.get(channelId) ?? 0) + 1;
  channelGenerations.set(channelId, generation);
  handlers.set(channelId, callbacks);
  channelRunner.set(channelId, runner);
  pendingSpawns.set(channelId, { livekitUrl, env, generation });
  runner.send(JSON.stringify({ type: "spawn", channelId, env, generation }));
  log("VOICE", `Assigning ${channelId} to runner region=${runners.get(runner)?.region || "any"} load=${runnerLoad(runner)}`);
  return true;
}

export function killBridge(channelId) {
  pendingSpawns.delete(channelId);
  const runner = channelRunner.get(channelId);
  const handlersForChannel = handlers.get(channelId);
  if (runner && runner.readyState === WebSocket.OPEN) {
    runner.send(JSON.stringify({ type: "kill", channelId }));
    return true;
  }
  handlers.delete(channelId);
  channelRunner.delete(channelId);
  if (handlersForChannel) {
    Promise.resolve().then(() => handlersForChannel.onExit(null));
  }
  return false;
}
export function sendBridgeCommand(channelId, payload) {
  const runner = channelRunner.get(channelId);
  if (!runner || runner.readyState !== WebSocket.OPEN) return false;
  runner.send(JSON.stringify({ ...payload, channelId }));
  return true;
}
