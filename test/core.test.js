"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const EventEmitter = require("events");
const config = require("../lib/config");
const { Auth, parseCookies } = require("../lib/auth");
const { Feed } = require("../lib/feed");
const { Agents } = require("../lib/agents");

function tmpCfg(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flo-test-"));
  return config.load(Object.assign({ FLO_DATA_DIR: dir }, env || {}));
}
const quiet = { log() {}, warn() {}, error() {} };

test("terminal is off unless explicitly enabled", () => {
  assert.strictEqual(tmpCfg().terminal.enabled, false);
  assert.strictEqual(tmpCfg({ FLO_TERMINAL: "1" }).terminal.enabled, true);
});

test("terminal session names are restricted", () => {
  const c = tmpCfg({ FLO_TERMINAL_SESSIONS: "main,ok_2,bad name,;rm" });
  assert.deepStrictEqual(c.terminal.sessions, ["main", "ok_2"]);
});

test("auth: token file roles, unknown token rejected, short tokens ignored", () => {
  const c = tmpCfg();
  const f = path.join(c.dataDir, "tokens.json");
  fs.writeFileSync(f, JSON.stringify({
    "op-token-0123456789abcdef": { name: "a", role: "operator" },
    "vw-token-0123456789abcdef": { name: "b", role: "viewer" },
    "short": { name: "c", role: "operator" },
  }));
  c.tokensFile = f;
  const a = new Auth(c, quiet);
  assert.strictEqual(a.identify("op-token-0123456789abcdef").role, "operator");
  assert.strictEqual(a.identify("vw-token-0123456789abcdef").role, "viewer");
  assert.strictEqual(a.identify("short"), null);
  assert.strictEqual(a.identify("nope"), null);
  assert.strictEqual(a.identify({ headers: { cookie: "flo_auth=vw-token-0123456789abcdef" } }).name, "b");
});

test("auth: unreadable token file fails closed", () => {
  const c = tmpCfg({ FLO_TOKENS_FILE: "/nonexistent/tokens.json" });
  const a = new Auth(c, quiet);
  // Falls back to a freshly generated random token, never to "no auth".
  assert.strictEqual(a.identify(""), null);
  assert.strictEqual(a.identify("anything-at-all-0123456789"), null);
});

test("parseCookies tolerates junk", () => {
  assert.deepStrictEqual(parseCookies("a=1; b=%E0%A4%A; =x; c=3"), { a: "1", c: "3" });
});

test("feed: validation, ordering, archive cap", () => {
  const c = tmpCfg({ FLO_FEED_MAX: "3" });
  const f = new Feed(c, new EventEmitter());
  assert.ok(f.add({}, { name: "t" }).error);
  for (let i = 0; i < 5; i++) f.add({ title: "item " + i, kind: "ask" }, { name: "t" });
  assert.strictEqual(f.list().length, 3);
  assert.strictEqual(f.list({ archived: true }).length, 2);
  const u = f.add({ title: "urgent", kind: "blocked" }, { name: "t" }).item;
  assert.strictEqual(f.list()[0].id, u.id);
  assert.ok(f.update(u.id, { status: "bogus" }, { name: "t" }).error);
  f.update(u.id, { status: "resolved", reply: "done" }, { name: "t" });
  assert.strictEqual(f.find(u.id).replies[0].text, "done");
  const again = new Feed(c, new EventEmitter());
  assert.strictEqual(again.items.length, f.items.length, "persisted to disk");
});

test("agents: stale detection uses mtime, not the file's claims", () => {
  const c = tmpCfg({ FLO_AGENT_STALE_MS: "1000" });
  const a = new Agents(c, new EventEmitter());
  a.write("worker", { status: "working", task: "x" });
  const file = path.join(c.agentsDir, "worker.json");
  assert.strictEqual(a.read()[0].stale, false);
  const old = new Date(Date.now() - 5000);
  fs.utimesSync(file, old, old);
  assert.strictEqual(a.read()[0].stale, true);
  assert.ok(a.write("../etc", {}).error);
});
