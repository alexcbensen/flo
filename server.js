"use strict";
// Flo — a self-hosted control room for AI agents and the person running them.
//
//   * agent status board  (lib/agents.js)   — each agent rewrites one small JSON file; staleness is
//                                             derived from mtime so a crashed agent can't look busy
//   * feed                (lib/feed.js)     — agents post findings / questions / blockers; a person
//                                             answers, resolves or archives them
//   * live updates        (/api/stream)     — one Server-Sent Events stream carries every change
//   * web terminal        (lib/terminal.js) — optional, off by default: xterm.js over a WebSocket
//                                             into a shared tmux session
//
// Everything is gated by a bearer token (lib/auth.js). See README.md for configuration.

const http = require("http");
const path = require("path");
const fs = require("fs");
const EventEmitter = require("events");
const express = require("express");
const compression = require("compression");
const { WebSocketServer } = require("ws");

const config = require("./lib/config");
const { Auth } = require("./lib/auth");
const { Feed } = require("./lib/feed");
const { Agents } = require("./lib/agents");
const { Terminal } = require("./lib/terminal");
const demo = require("./lib/demo");

const cfg = config.load();
const bus = new EventEmitter();
bus.setMaxListeners(0);

if (cfg.demo) demo.seed(cfg);

const auth = new Auth(cfg, console);
const feed = new Feed(cfg, bus);
const agents = new Agents(cfg, bus);
const terminal = new Terminal(cfg, bus, console);
agents.start(2000);
if (cfg.demo) demo.animate(cfg, agents, feed);
auth.tokens(); // prints a generated token now, if none is configured

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", false);

// Compress everything EXCEPT the SSE stream: gzip buffers output, which would hold events back
// until the buffer fills — the stream would look connected and deliver nothing. Match on the
// response Content-Type, not the path: by the time the filter runs, the /api router has already
// rewritten req.url/req.path to "/stream", so a path check silently never matches.
app.use(compression({
  filter: (req, res) => !/^text\/event-stream/.test(String(res.getHeader("Content-Type") || "")) && compression.filter(req, res),
}));

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Content-Security-Policy",
    "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'");
  next();
});
app.use(express.json({ limit: "64kb" }));

const PUB = path.join(__dirname, "public");

// ---- unauthenticated surface: health, login, and static assets that contain no data ----
app.get("/healthz", (req, res) => res.json({ ok: true }));

// /login?k=<token> sets the cookie and redirects straight away, so the token doesn't linger in the
// address bar, history, or a screenshot. A bad token gets the same response as no token.
app.get("/login", (req, res) => {
  const k = typeof req.query.k === "string" ? req.query.k : "";
  if (k && auth.identify(k)) {
    res.setHeader("Set-Cookie", auth.cookieHeader(k));
    return res.redirect(302, "/");
  }
  res.sendFile(path.join(PUB, "login.html"));
});
app.post("/login", express.urlencoded({ extended: false, limit: "4kb" }), (req, res) => {
  const k = String((req.body && req.body.k) || "");
  if (k && auth.identify(k)) {
    res.setHeader("Set-Cookie", auth.cookieHeader(k));
    return res.redirect(303, "/");
  }
  res.redirect(303, "/login?bad=1");
});
app.get("/logout", (req, res) => {
  res.setHeader("Set-Cookie", cfg.cookieName + "=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax");
  res.redirect(302, "/login");
});
app.use("/vendor", express.static(path.join(PUB, "vendor"), { maxAge: "7d", immutable: true }));
for (const f of ["app.css", "login.css", "favicon.svg"]) {
  app.get("/" + f, (req, res) => res.sendFile(path.join(PUB, f)));
}

// ---- everything below requires a token ----
app.get("/", (req, res) => {
  if (!auth.identify(req)) return res.redirect(302, "/login");
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(path.join(PUB, "index.html"));
});
app.get("/app.js", auth.require(), (req, res) => res.sendFile(path.join(PUB, "app.js")));

const api = express.Router();
api.use(auth.require());

api.get("/whoami", (req, res) => res.json({
  name: req.user.name, role: req.user.role, title: cfg.title, demo: cfg.demo,
  terminal: { enabled: terminal.available, sessions: terminal.available ? cfg.terminal.sessions : [] },
}));

api.get("/agents", (req, res) => res.json(agents.read()));
api.post("/agents/:name", auth.require("operator"), (req, res) => {
  const r = agents.write(req.params.name, req.body);
  if (r.error) return res.status(400).json(r);
  res.json(r);
});

api.get("/feed", (req, res) => res.json(feed.list({ archived: req.query.archived === "1" })));
api.post("/feed", auth.require("operator"), (req, res) => {
  const r = feed.add(req.body, req.user);
  if (r.error) return res.status(400).json(r);
  res.status(201).json(r.item);
});
api.patch("/feed/:id", auth.require("operator"), (req, res) => {
  const r = feed.update(req.params.id, req.body, req.user);
  if (r.error) return res.status(r.code || 400).json({ error: r.error });
  res.json(r.item);
});

api.get("/presence", (req, res) => res.json(terminal.presence()));

// One SSE stream for every live update. A snapshot goes first so a reconnecting page is never
// left rendering a stale list; a comment line every 25 s keeps proxies from idling it out.
api.get("/stream", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.writeHead(200);
  const send = (event, data) => res.write("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n");
  send("agents", agents.read());
  send("feed", { op: "snapshot", items: feed.list() });
  send("presence", terminal.presence());
  const onAgents = d => send("agents", d);
  const onFeed = d => send("feed", d);
  const onPresence = d => send("presence", d);
  bus.on("agents", onAgents); bus.on("feed", onFeed); bus.on("presence", onPresence);
  const ka = setInterval(() => res.write(": ka\n\n"), 25000);
  req.on("close", () => {
    clearInterval(ka);
    bus.off("agents", onAgents); bus.off("feed", onFeed); bus.off("presence", onPresence);
  });
});

app.use("/api", api);
app.use((req, res) => res.status(404).json({ error: "not found" }));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error("[http] " + (err && err.stack || err));
  res.status(err.status || 500).json({ error: err.type === "entity.too.large" ? "payload too large" : "server error" });
});

// ---- WebSockets ----
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });

// Browsers attach cookies to cross-site WebSocket handshakes and CORS does not apply to them, so a
// page on any other site could otherwise open a terminal with the visitor's cookie. Require the
// Origin to be this host (or an explicitly allowed one).
function originOk(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser client (scripts); still has to present a token
  let host;
  try { host = new URL(origin).host; } catch (e) { return false; }
  if (host === req.headers.host) return true;
  return cfg.allowedOrigins.some(o => { try { return new URL(o).host === host; } catch (e) { return false; } });
}

server.on("upgrade", (req, socket, head) => {
  const reject = code => { socket.write("HTTP/1.1 " + code + "\r\nConnection: close\r\n\r\n"); socket.destroy(); };
  let url;
  try { url = new URL(req.url, "http://x"); } catch (e) { return reject("400 Bad Request"); }
  if (url.pathname !== "/ws/terminal") return reject("404 Not Found");
  if (!terminal.available) return reject("404 Not Found");
  if (!originOk(req)) return reject("403 Forbidden");
  const user = auth.identify(req);
  if (!user) return reject("401 Unauthorized");
  const session = url.searchParams.get("session") || cfg.terminal.sessions[0];
  wss.handleUpgrade(req, socket, head, ws => terminal.handle(ws, user, session));
});

server.listen(cfg.port, cfg.host, () => {
  console.log("[flo] listening on " + cfg.host + ":" + cfg.port +
    (cfg.demo ? " (demo)" : "") + " · terminal " + (terminal.available ? "ON" : "off"));
});

function shutdown() { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); }
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

module.exports = { app, server };
