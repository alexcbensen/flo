"use strict";
// Configuration: environment variables, optionally layered over a JSON file (FLO_CONFIG).
// Every value has a safe default. The dangerous ones (the web terminal) default to OFF.

const fs = require("fs");
const path = require("path");

function bool(v, dflt) {
  if (v === undefined || v === null || v === "") return dflt;
  return /^(1|true|yes|on)$/i.test(String(v));
}

function loadFile(p) {
  if (!p) return {};
  try { return JSON.parse(fs.readFileSync(p, "utf8")); }
  catch (e) { throw new Error("FLO_CONFIG: cannot read " + p + ": " + e.message); }
}

function load(env) {
  env = env || process.env;
  const file = loadFile(env.FLO_CONFIG);
  const pick = (envKey, fileKey, dflt) =>
    env[envKey] !== undefined && env[envKey] !== "" ? env[envKey]
      : file[fileKey] !== undefined ? file[fileKey] : dflt;

  const dataDir = path.resolve(pick("FLO_DATA_DIR", "dataDir", path.join(__dirname, "..", "data")));

  const cfg = {
    port: parseInt(pick("PORT", "port", 7777), 10),
    host: pick("HOST", "host", "0.0.0.0"),
    title: pick("FLO_TITLE", "title", "Flo"),
    dataDir,
    agentsDir: path.join(dataDir, "agents"),
    feedDir: path.join(dataDir, "feed"),
    // Tokens: a JSON file {"<token>": {"name": "...", "role": "operator|viewer"}} or a single token.
    tokensFile: pick("FLO_TOKENS_FILE", "tokensFile", ""),
    token: pick("FLO_TOKEN", "token", ""),
    cookieName: pick("FLO_COOKIE", "cookieName", "flo_auth"),
    // Behind TLS (a reverse proxy), set this so the auth cookie is marked Secure.
    secureCookie: bool(pick("FLO_SECURE_COOKIE", "secureCookie", ""), false),
    // Extra allowed WebSocket origins besides the page's own host (comma-separated).
    allowedOrigins: String(pick("FLO_ALLOWED_ORIGINS", "allowedOrigins", "")).split(",").map(s => s.trim()).filter(Boolean),
    demo: bool(pick("FLO_DEMO", "demo", ""), false),
    agentStaleMs: parseInt(pick("FLO_AGENT_STALE_MS", "agentStaleMs", 10 * 60 * 1000), 10),
    feedMax: parseInt(pick("FLO_FEED_MAX", "feedMax", 50), 10),
    feedArchiveMax: parseInt(pick("FLO_FEED_ARCHIVE_MAX", "feedArchiveMax", 500), 10),
    terminal: {
      // OFF unless explicitly enabled. Only operator tokens may open it; viewers get read-only.
      enabled: bool(pick("FLO_TERMINAL", "terminalEnabled", ""), false),
      // The pty runs `tmux new-session -A -s <session>` so every browser shares one session that
      // survives disconnects. Sessions are named, never arbitrary commands from the client.
      sessions: String(pick("FLO_TERMINAL_SESSIONS", "terminalSessions", "main")).split(",").map(s => s.trim())
        .filter(s => /^[A-Za-z0-9_-]{1,32}$/.test(s)),
      shell: pick("FLO_TERMINAL_SHELL", "terminalShell", "/bin/sh"),
      tmuxSocket: pick("FLO_TMUX_SOCKET", "tmuxSocket", "flo"),
      cwd: pick("FLO_TERMINAL_CWD", "terminalCwd", process.env.HOME || "/"),
    },
  };
  if (!cfg.terminal.sessions.length) cfg.terminal.sessions = ["main"];
  return cfg;
}

module.exports = { load, bool };
