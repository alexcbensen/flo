"use strict";
// Agent status board. Each agent owns one JSON file in <data>/agents/<name>.json and rewrites it
// whenever its state changes:
//
//   { "name": "builder", "status": "working", "task": "Running the test suite", "progress": 0.4 }
//
// The server never trusts the file's own idea of freshness: an agent that says "working" but hasn't
// touched its file in `agentStaleMs` is reported as STALE, because a crashed process can't update
// its own status. Freshness comes from the file mtime, which the agent can't forget to set.

const fs = require("fs");
const path = require("path");
const { ensureDir } = require("./store");

const STATUS = { idle: 1, working: 1, waiting: 1, blocked: 1, done: 1, error: 1 };
const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;

class Agents {
  constructor(cfg, bus) {
    this.cfg = cfg;
    this.bus = bus;
    ensureDir(cfg.agentsDir);
    this._last = "";
    this._timer = null;
  }

  read() {
    let names = [];
    try { names = fs.readdirSync(this.cfg.agentsDir).filter(f => f.endsWith(".json")); } catch (e) { return []; }
    const now = Date.now();
    return names.map(f => {
      const name = f.slice(0, -5);
      if (!NAME_RE.test(name)) return null;
      const file = path.join(this.cfg.agentsDir, f);
      let raw = {}, mtime = 0;
      try { mtime = fs.statSync(file).mtimeMs; raw = JSON.parse(fs.readFileSync(file, "utf8")) || {}; }
      catch (e) { return { name, status: "error", task: "unreadable status file", updated: mtime, stale: false }; }
      const status = STATUS[raw.status] ? raw.status : "idle";
      const live = status === "working" || status === "waiting";
      return {
        name,
        label: typeof raw.label === "string" ? raw.label.slice(0, 40) : name,
        status,
        task: typeof raw.task === "string" ? raw.task.slice(0, 300) : "",
        progress: typeof raw.progress === "number" ? Math.max(0, Math.min(1, raw.progress)) : null,
        updated: mtime,
        stale: live && now - mtime > this.cfg.agentStaleMs,
      };
    }).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
  }

  // Server-side write, used by POST /api/agents/:name (so remote agents don't need file access).
  write(name, body) {
    if (!NAME_RE.test(name)) return { error: "bad agent name" };
    body = body || {};
    const doc = {
      status: STATUS[body.status] ? body.status : "idle",
      task: typeof body.task === "string" ? body.task.slice(0, 300) : "",
    };
    if (typeof body.label === "string") doc.label = body.label.slice(0, 40);
    if (typeof body.progress === "number") doc.progress = body.progress;
    const file = path.join(this.cfg.agentsDir, name + ".json");
    const tmp = file + ".tmp." + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(doc));
    fs.renameSync(tmp, file);
    this.poll();
    return { ok: true };
  }

  // Poll rather than fs.watch: watch is unreliable on network filesystems and bind mounts, and
  // the poll also catches the time-based transition to STALE, which no file event would.
  start(intervalMs) {
    this.poll();
    this._timer = setInterval(() => this.poll(), intervalMs || 2000);
    this._timer.unref();
  }

  poll() {
    const list = this.read();
    const sig = JSON.stringify(list.map(a => [a.name, a.status, a.task, a.progress, a.stale, a.updated]));
    if (sig !== this._last) { this._last = sig; this.bus.emit("agents", list); }
  }
}

module.exports = { Agents, STATUS };
