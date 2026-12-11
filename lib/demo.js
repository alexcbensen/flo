"use strict";
// Demo mode (FLO_DEMO=1): seeds a few fictional agents and feed items into an EMPTY data dir and
// keeps the board moving, so the UI can be seen without wiring up real agents. It never touches a
// data dir that already has content.

const fs = require("fs");
const path = require("path");
const { ensureDir } = require("./store");

const AGENTS = {
  planner:    { label: "Planner",    status: "working", task: "Breaking the v2 release into tasks", progress: 0.35 },
  builder:    { label: "Builder",    status: "working", task: "Running the integration test suite", progress: 0.6 },
  reviewer:   { label: "Reviewer",   status: "waiting", task: "Waiting on builder for a green run" },
  researcher: { label: "Researcher", status: "idle",    task: "" },
  ops:        { label: "Ops",        status: "blocked", task: "Needs approval to rotate the staging certificate" },
};

const FEED = [
  { kind: "blocked", urgency: "urgent", agent: "ops", title: "Approve staging certificate rotation?",
    body: "The staging certificate expires in 6 days. Rotation restarts the staging proxy (about 5 s of downtime).", tags: ["staging"] },
  { kind: "ask", agent: "planner", title: "Ship the export feature in v2 or hold for v2.1?",
    body: "Export is done but has no docs yet. Holding it keeps the v2 scope at 14 tasks instead of 17.", tags: ["release"] },
  { kind: "result", agent: "researcher", title: "Benchmark: SSE vs polling for the status board",
    body: "SSE: 1 request per client, updates in under 50 ms.\nPolling at 2 s: 30 requests/min per client, up to 2 s lag.", tags: ["perf"] },
  { kind: "info", agent: "builder", title: "Nightly build passed", body: "412 tests, 0 failures, 3 skipped.", tags: ["ci"] },
];

function seed(cfg) {
  ensureDir(cfg.agentsDir);
  ensureDir(cfg.feedDir);
  if (!fs.readdirSync(cfg.agentsDir).length) {
    Object.keys(AGENTS).forEach(n => fs.writeFileSync(path.join(cfg.agentsDir, n + ".json"), JSON.stringify(AGENTS[n])));
  }
}

function animate(cfg, agents, feed) {
  if (!feed.items.length) {
    const now = Date.now();
    FEED.slice().reverse().forEach((f, i) => {
      const r = feed.add(f, { name: f.agent });
      if (r.item) { r.item.created = now - (FEED.length - i) * 7 * 60000; }
    });
    feed.save();
  }
  setInterval(() => {
    ["planner", "builder"].forEach(name => {
      const file = path.join(cfg.agentsDir, name + ".json");
      let doc;
      try { doc = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return; }
      if (doc.status !== "working") return;
      let p = (typeof doc.progress === "number" ? doc.progress : 0) + 0.03;
      if (p > 1) p = 0.05;
      agents.write(name, Object.assign(doc, { progress: Math.round(p * 100) / 100 }));
    });
  }, 4000).unref();
}

module.exports = { seed, animate };
