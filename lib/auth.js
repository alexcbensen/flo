"use strict";
// Token authentication.
//
// The bearer token is the only identity signal: it arrives as an httpOnly cookie (set once by
// visiting /login?k=<token>, which immediately redirects so the token never stays in the URL bar
// or in history), an `Authorization: Bearer` header, or an `x-flo-token` header for scripts and
// agents. Network position is never trusted — a request from localhost gets no more access than
// one from the internet.
//
// Roles:
//   operator — full read/write, may open the web terminal (if enabled)
//   viewer   — read-only: may load the page and watch, may not write or type into a terminal

const fs = require("fs");
const crypto = require("crypto");

const ROLES = { operator: 1, viewer: 1 };

function sha(s) { return crypto.createHash("sha256").update(String(s)).digest(); }

// Constant-time comparison over fixed-length digests, so neither the token's content nor its
// length leaks through response timing.
function tokenEq(a, b) { return crypto.timingSafeEqual(sha(a), sha(b)); }

function parseCookies(header) {
  const out = {};
  String(header || "").split(";").forEach(part => {
    const i = part.indexOf("=");
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    if (!k) return;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch (e) { /* malformed: skip */ }
  });
  return out;
}

class Auth {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log || console;
    this._map = null;
    this._mapAt = 0;
    this._generated = null;
  }

  // token → {name, role}. Re-read at most every 5 s so a token can be revoked without a restart.
  tokens() {
    const now = Date.now();
    if (this._map && now - this._mapAt < 5000) return this._map;
    let map = {};
    if (this.cfg.tokensFile) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.cfg.tokensFile, "utf8"));
        Object.keys(raw).forEach(tok => {
          const v = raw[tok] || {};
          if (tok.length < 16) { this.log.warn("[auth] ignoring token shorter than 16 chars for " + (v.name || "?")); return; }
          map[tok] = { name: String(v.name || "user").slice(0, 40), role: ROLES[v.role] ? v.role : "viewer" };
        });
      } catch (e) {
        // Fail CLOSED: an unreadable token file means nobody gets in, not everybody.
        this.log.error("[auth] cannot read tokens file: " + e.message);
        map = {};
      }
    }
    if (this.cfg.token) map[this.cfg.token] = { name: "operator", role: "operator" };
    if (!Object.keys(map).length) {
      // Nothing configured: mint a random operator token for this process and print it once,
      // the way notebook servers do. There is never an unauthenticated mode.
      if (!this._generated) {
        this._generated = crypto.randomBytes(24).toString("base64url");
        this.log.log("[auth] no tokens configured; generated a one-time operator token.");
        this.log.log("[auth] open: http://localhost:" + this.cfg.port + "/login?k=" + this._generated);
      }
      map[this._generated] = { name: "operator", role: "operator" };
    }
    this._map = map;
    this._mapAt = now;
    return map;
  }

  tokenFrom(req) {
    const h = req.headers || {};
    if (h["x-flo-token"]) return String(h["x-flo-token"]);
    const m = /^Bearer\s+(\S+)$/i.exec(String(h.authorization || ""));
    if (m) return m[1];
    return parseCookies(h.cookie)[this.cfg.cookieName] || "";
  }

  // → {name, role} or null
  identify(tokenOrReq) {
    const tok = typeof tokenOrReq === "string" ? tokenOrReq : this.tokenFrom(tokenOrReq);
    if (!tok) return null;
    const map = this.tokens();
    let hit = null;
    // Compare against every token (no early exit) so timing doesn't reveal which one matched.
    Object.keys(map).forEach(t => { if (tokenEq(t, tok) && !hit) hit = map[t]; });
    return hit;
  }

  cookieHeader(token) {
    return this.cfg.cookieName + "=" + encodeURIComponent(token) +
      "; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax" + (this.cfg.secureCookie ? "; Secure" : "");
  }

  // Express middleware: attaches req.user, or answers 401.
  require(role) {
    return (req, res, next) => {
      const who = this.identify(req);
      if (!who) return res.status(401).json({ error: "unauthorized" });
      if (role === "operator" && who.role !== "operator") return res.status(403).json({ error: "read-only token" });
      req.user = who;
      next();
    };
  }
}

module.exports = { Auth, parseCookies, tokenEq };
