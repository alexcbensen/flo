"use strict";
// The feed: a shared surface where agents (or scripts, or people) post items for a human to look
// at — a finding, a question that needs an answer, a blocked task, a result. Items carry a kind,
// an urgency and an open/resolved status, and every change is pushed live to connected browsers.
//
// Retention: at most `feedMax` LIVE items. Past that the oldest live item is archived, not
// deleted; archived items are pruned oldest-first only past `feedArchiveMax`.

const crypto = require("crypto");
const path = require("path");
const { readJson, writeJsonAtomic, ensureDir } = require("./store");

const KIND = { info: 1, ask: 1, blocked: 1, result: 1, active: 1 };
const URGENCY = { urgent: 1, normal: 1, low: 1 };
const STATUS = { open: 1, resolved: 1 };
const URGENCY_RANK = { urgent: 0, normal: 1, low: 2 };

function str(v, max) { return typeof v === "string" ? v.slice(0, max) : ""; }

class Feed {
  constructor(cfg, bus) {
    this.cfg = cfg;
    this.bus = bus;
    this.file = path.join(cfg.feedDir, "items.json");
    ensureDir(cfg.feedDir);
    this.items = readJson(this.file, []);
    if (!Array.isArray(this.items)) this.items = [];
  }

  save() { writeJsonAtomic(this.file, this.items); }

  list(opts) {
    opts = opts || {};
    const live = this.items.filter(i => opts.archived ? i.archived : !i.archived);
    // Open before resolved, then by urgency, then newest first.
    return live.slice().sort((a, b) =>
      (a.status === "open" ? 0 : 1) - (b.status === "open" ? 0 : 1) ||
      URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency] ||
      b.created - a.created);
  }

  // Validates against allow-lists rather than stripping known-bad values: anything not explicitly
  // permitted is rejected or defaulted.
  build(b, by) {
    b = b || {};
    const title = str(b.title, 200).trim();
    if (!title) return { error: "title required" };
    const kind = KIND[b.kind] ? b.kind : "info";
    const item = {
      id: crypto.randomBytes(6).toString("hex"),
      title,
      body: str(b.body, 8000),
      kind,
      urgency: URGENCY[b.urgency] ? b.urgency : (kind === "blocked" ? "urgent" : "normal"),
      status: kind === "info" || kind === "result" ? "resolved" : "open",
      agent: str(b.agent, 40) || by.name,
      tags: Array.isArray(b.tags) ? b.tags.filter(t => typeof t === "string").slice(0, 8).map(t => t.slice(0, 24)) : [],
      created: Date.now(),
      replies: [],
    };
    if (b.link && /^https?:\/\//i.test(b.link)) item.link = str(b.link, 500);
    return { item };
  }

  add(b, by) {
    const r = this.build(b, by);
    if (r.error) return r;
    this.items.unshift(r.item);
    this.cap();
    this.save();
    this.bus.emit("feed", { op: "add", item: r.item });
    return r;
  }

  find(id) { return this.items.find(i => i.id === id); }

  update(id, patch, by) {
    const it = this.find(id);
    if (!it) return { error: "not found", code: 404 };
    patch = patch || {};
    if (patch.status !== undefined) {
      if (!STATUS[patch.status]) return { error: "bad status" };
      it.status = patch.status;
      if (patch.status === "resolved") { it.resolvedBy = by.name; it.resolvedAt = Date.now(); }
      else { delete it.resolvedBy; delete it.resolvedAt; }
    }
    if (patch.urgency !== undefined) {
      if (!URGENCY[patch.urgency]) return { error: "bad urgency" };
      it.urgency = patch.urgency;
    }
    if (typeof patch.reply === "string" && patch.reply.trim()) {
      it.replies.push({ by: by.name, text: patch.reply.slice(0, 4000), at: Date.now() });
      if (it.replies.length > 50) it.replies.splice(0, it.replies.length - 50);
    }
    if (patch.archived !== undefined) {
      if (patch.archived) it.archived = Date.now(); else delete it.archived;
    }
    it.updated = Date.now();
    this.save();
    this.bus.emit("feed", { op: "update", item: it });
    return { item: it };
  }

  cap() {
    const live = this.items.filter(i => !i.archived).sort((a, b) => b.created - a.created);
    live.slice(this.cfg.feedMax).forEach(i => { i.archived = Date.now(); });
    const arch = this.items.filter(i => i.archived).sort((a, b) => b.archived - a.archived);
    const drop = new Set(arch.slice(this.cfg.feedArchiveMax).map(i => i.id));
    if (drop.size) this.items = this.items.filter(i => !drop.has(i.id));
  }
}

module.exports = { Feed, KIND, URGENCY, STATUS };
