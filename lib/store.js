"use strict";
// Small persistence helpers. Runtime state lives under the configured data dir (mount it as a
// volume) and never inside the image, so rebuilding or redeploying the container keeps it.

const fs = require("fs");
const path = require("path");

function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }

function readJson(file, dflt) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) { return dflt; }
}

// Write-to-temp then rename: a crash mid-write leaves the previous file intact instead of a
// truncated one, and readers never observe a half-written document.
function writeJsonAtomic(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = file + ".tmp." + process.pid + "." + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

module.exports = { ensureDir, readJson, writeJsonAtomic };
