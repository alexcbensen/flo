"use strict";
// Browser terminal: xterm.js in the page <-> WebSocket <-> node-pty <-> a tmux client.
//
// DISABLED BY DEFAULT. It only exists when FLO_TERMINAL=1, only for authenticated users, and only
// operators can type into it; viewer tokens get a read-only tmux client (`attach -r`) whose input
// and resize messages are dropped server-side, not just hidden in the UI.
//
// Design notes:
//  * Every browser attaches to a NAMED tmux session (`new-session -A`), never a fresh shell. Closing
//    the tab detaches a tmux client; the session and whatever runs in it keep going, and the next
//    browser picks up exactly where the last left off. The client can only choose among the session
//    names in config — it never supplies a command.
//  * Window size with several browsers attached: tmux `window-size latest` sizes the window to the
//    client that was most recently active. Do NOT drive it with `resize-window -x/-y`: that silently
//    flips the window's `window-size` option to `manual`, after which no client ever resizes it again.
//  * Output is coalesced into ~1 frame batches (one WS message per animation frame instead of one per
//    pty read) and the pty is paused while the socket's send buffer is backed up, so a flood of output
//    (a big build log, `cat` of a large file) can't balloon server memory or freeze the browser.
//  * Two heartbeats: a protocol ping/pong to reap dead TCP connections, and an app-level JSON ping the
//    page uses to notice a silently stalled socket and reconnect.

const { WebSocket } = require("ws");

const HEARTBEAT_MS = 30000;
const FLUSH_MS = 16;
const HIGH_WATER = 1 << 20;   // pause the pty past 1 MiB queued on the socket
const LOW_WATER = 1 << 18;

let pty = null;
function loadPty() {
  if (pty) return pty;
  try { pty = require("node-pty"); } catch (e) { pty = false; }
  return pty;
}

class Terminal {
  constructor(cfg, bus, log) {
    this.cfg = cfg;
    this.bus = bus;
    this.log = log || console;
    this.clients = new Map();
    this.nextId = 1;
    this.available = cfg.terminal.enabled && !!loadPty();
    if (cfg.terminal.enabled && !this.available) this.log.error("[terminal] enabled but node-pty failed to load");
    if (this.available) this.configureTmux();
  }

  tmux(args) { return ["-L", this.cfg.terminal.tmuxSocket, "-u"].concat(args); }

  configureTmux() {
    // Server-wide options; harmless if the tmux server isn't running yet (applied on first attach).
    const { execFile } = require("child_process");
    execFile("tmux", this.tmux(["start-server", ";", "set", "-g", "window-size", "latest", ";",
      "set", "-g", "history-limit", "20000", ";", "set", "-g", "mouse", "off"]), () => {});
  }

  presence() {
    return Array.from(this.clients.values()).map(c => ({
      id: c.id, user: c.user.name, session: c.session, viewer: c.viewer,
      since: c.since, cols: c.cols, rows: c.rows,
    }));
  }

  // Called from the HTTP server's upgrade handler after auth has already passed.
  handle(ws, user, session) {
    const t = this.cfg.terminal;
    if (!this.available) { ws.close(1008, "terminal disabled"); return; }
    if (t.sessions.indexOf(session) < 0) { ws.close(1008, "unknown session"); return; }

    const viewer = user.role !== "operator";
    const id = this.nextId++;
    const rec = { id, user, session, viewer, since: Date.now(), cols: 120, rows: 40 };
    this.clients.set(id, rec);
    this.bus.emit("presence", this.presence());

    const args = viewer
      ? this.tmux(["attach-session", "-r", "-t", session])
      : this.tmux(["new-session", "-A", "-s", session, t.shell]);
    let term;
    try {
      term = pty.spawn("tmux", args, {
        name: "xterm-256color", cols: rec.cols, rows: rec.rows, cwd: t.cwd,
        env: Object.assign({}, process.env, { TERM: "xterm-256color", COLORTERM: "truecolor" }),
      });
    } catch (e) {
      this.log.error("[terminal] spawn failed: " + e.message);
      this.clients.delete(id);
      ws.close(1011, "spawn failed");
      return;
    }
    this.log.log("[terminal] #" + id + " " + user.name + " -> " + session + (viewer ? " (read-only)" : ""));

    // ---- output: coalesce + backpressure ----
    let pending = "", flushTimer = null, paused = false;
    const flush = () => {
      flushTimer = null;
      if (!pending || ws.readyState !== WebSocket.OPEN) return;
      ws.send(pending);
      pending = "";
      if (!paused && ws.bufferedAmount > HIGH_WATER) { paused = true; term.pause(); waitDrain(); }
    };
    const waitDrain = () => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount < LOW_WATER) { paused = false; term.resume(); return; }
      setTimeout(waitDrain, 50);
    };
    term.onData(d => {
      pending += d;
      if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
    });
    term.onExit(() => {
      flush();
      if (ws.readyState === WebSocket.OPEN) ws.close(1000, viewer ? "session not running" : "session ended");
    });

    // ---- input ----
    ws.on("message", (msg, isBinary) => {
      const s = isBinary ? msg.toString("utf8") : String(msg);
      if (s.charCodeAt(0) === 123 /* { */) {
        let p = null;
        try { p = JSON.parse(s); } catch (e) { /* not JSON: treat as keystrokes below */ }
        if (p && p.type === "resize") {
          if (viewer) return;   // viewers never resize the shared window
          const c = parseInt(p.cols, 10), r = parseInt(p.rows, 10);
          if (c > 1 && r > 1 && c <= 1000 && r <= 1000) {
            rec.cols = c; rec.rows = r;
            try { term.resize(c, r); } catch (e) { /* pty already gone */ }
          }
          return;
        }
        if (p && p.type === "pong") return;
        if (p && p.type === "input" && typeof p.data === "string") { if (!viewer) term.write(p.data); return; }
        if (p) return;
      }
      if (!viewer) term.write(s);
    });

    // ---- heartbeat ----
    ws.isAlive = true;
    ws.on("pong", () => { ws.isAlive = true; });
    const hb = setInterval(() => {
      if (!ws.isAlive) { ws.terminate(); return; }
      ws.isAlive = false;
      try { ws.ping(); ws.send(JSON.stringify({ type: "ping" })); } catch (e) { /* closing */ }
    }, HEARTBEAT_MS);

    ws.on("close", () => {
      clearInterval(hb);
      if (flushTimer) clearTimeout(flushTimer);
      // Killing the pty detaches this tmux client only; the session keeps running.
      try { term.kill(); } catch (e) { /* already exited */ }
      this.clients.delete(id);
      this.bus.emit("presence", this.presence());
    });
  }
}

module.exports = { Terminal };
