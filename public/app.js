/* Flo — page script. No framework, no build step. */
(function () {
  "use strict";

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var state = { me: null, agents: [], feed: [], archived: [], filter: "open", presence: [] };

  function ago(ms) {
    var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return s + "s";
    if (s < 3600) return Math.round(s / 60) + "m";
    if (s < 86400) return Math.round(s / 3600) + "h";
    return Math.round(s / 86400) + "d";
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;   // textContent only: feed content is never parsed as HTML
    return e;
  }
  function api(method, url, body) {
    return fetch(url, {
      method: method, credentials: "same-origin",
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      if (r.status === 401) { location.href = "/login"; throw new Error("unauthorized"); }
      return r.json();
    });
  }

  // ---------------- tabs ----------------
  var current = "overview";
  function showTab(name) {
    current = name;
    document.querySelectorAll(".tabs button").forEach(function (b) {
      b.setAttribute("aria-selected", String(b.dataset.tab === name));
    });
    document.querySelectorAll(".tab").forEach(function (t) { t.classList.toggle("active", t.id === "tab-" + name); });
    try { localStorage.setItem("flo.tab", name); } catch (e) {}
    if (name === "terminal") Term.open();
  }
  document.querySelectorAll(".tabs button").forEach(function (b) {
    b.addEventListener("click", function () { showTab(b.dataset.tab); });
  });

  // ---------------- agents ----------------
  function renderAgents() {
    var box = $("#agents");
    box.textContent = "";
    var counts = {};
    state.agents.forEach(function (a) {
      var st = a.stale ? "stale" : a.status;
      counts[st] = (counts[st] || 0) + 1;
      var card = el("div", "agent st-" + a.status + (a.stale ? " stale" : ""));
      var row = el("div", "row");
      row.appendChild(el("span", "dot"));
      row.appendChild(el("span", "name", a.label || a.name));
      row.appendChild(el("span", "status", a.stale ? "stale" : a.status));
      row.appendChild(el("span", "ago", a.updated ? ago(a.updated) : ""));
      card.appendChild(row);
      card.appendChild(el("div", "task", a.task || "—"));
      if (a.progress != null && a.status === "working") {
        var bar = el("div", "bar-p"), fill = el("i");
        fill.style.width = Math.round(a.progress * 100) + "%";
        bar.appendChild(fill);
        card.appendChild(bar);
      }
      box.appendChild(card);
    });
    if (!state.agents.length) box.appendChild(el("div", "empty", "No agents yet"));
    $("#agent-counts").textContent = Object.keys(counts).map(function (k) { return counts[k] + " " + k; }).join(" · ");
  }

  // ---------------- feed ----------------
  var tpl = $("#tpl-item");
  function renderFeed() {
    var box = $("#feed");
    var list = state.filter === "archived" ? state.archived
      : state.feed.filter(function (i) { return state.filter === "all" || i.status === "open"; });
    box.textContent = "";
    list.forEach(function (it) {
      var n = tpl.content.firstElementChild.cloneNode(true);
      n.dataset.id = it.id;
      n.classList.add("k-" + it.kind, "u-" + it.urgency);
      if (it.status === "resolved") n.classList.add("resolved");
      var chip = $(".kind", n); chip.textContent = it.kind; chip.classList.add("k-" + it.kind);
      $(".title", n).textContent = it.title;
      $(".meta", n).textContent = it.agent + " · " + ago(it.created);
      $(".body", n).textContent = it.body || "";
      var reps = $(".replies", n);
      (it.replies || []).forEach(function (r) {
        var d = el("div", "reply"); d.appendChild(el("b", null, r.by)); d.appendChild(document.createTextNode(r.text));
        reps.appendChild(d);
      });
      $('[data-act="resolve"]', n).textContent = it.status === "open" ? "Resolve" : "Reopen";
      $('[data-act="archive"]', n).textContent = it.archived ? "Unarchive" : "Archive";
      box.appendChild(n);
    });
    if (!list.length) box.appendChild(el("div", "empty", state.filter === "open" ? "Nothing waiting" : "Empty"));
  }
  function loadArchived() {
    api("GET", "/api/feed?archived=1").then(function (l) { state.archived = l; renderFeed(); });
  }
  $("#feed-filters").addEventListener("click", function (e) {
    var b = e.target.closest("button"); if (!b) return;
    state.filter = b.dataset.f;
    document.querySelectorAll("#feed-filters button").forEach(function (x) { x.classList.toggle("on", x === b); });
    if (state.filter === "archived") loadArchived(); else renderFeed();
  });
  $("#feed").addEventListener("click", function (e) {
    var b = e.target.closest("button[data-act]"); if (!b) return;
    var card = b.closest(".item"), id = card.dataset.id;
    var it = state.feed.concat(state.archived).filter(function (x) { return x.id === id; })[0];
    if (!it) return;
    if (b.dataset.act === "resolve") api("PATCH", "/api/feed/" + id, { status: it.status === "open" ? "resolved" : "open" });
    if (b.dataset.act === "archive") api("PATCH", "/api/feed/" + id, { archived: !it.archived }).then(function () {
      if (state.filter === "archived") loadArchived();
    });
    if (b.dataset.act === "reply") { var f = $(".reply-form", card); f.hidden = !f.hidden; if (!f.hidden) $("input", f).focus(); }
  });
  $("#feed").addEventListener("submit", function (e) {
    e.preventDefault();
    var f = e.target, id = f.closest(".item").dataset.id, v = f.r.value.trim();
    if (v) api("PATCH", "/api/feed/" + id, { reply: v });
  });
  function applyFeed(ev) {
    if (ev.op === "snapshot") { state.feed = ev.items; }
    else {
      var i = state.feed.findIndex(function (x) { return x.id === ev.item.id; });
      if (ev.item.archived) { if (i >= 0) state.feed.splice(i, 1); }
      else if (i >= 0) state.feed[i] = ev.item;
      else state.feed.unshift(ev.item);
    }
    renderFeed();
  }

  // ---------------- presence ----------------
  function renderPresence() {
    var box = $("#presence"); box.textContent = "";
    var seen = {};
    state.presence.forEach(function (p) {
      if (seen[p.user]) return; seen[p.user] = 1;
      box.appendChild(el("span", "who", p.user + (p.viewer ? " (watching)" : "")));
    });
  }

  // ---------------- live stream ----------------
  // EventSource reconnects on its own; the dot shows whether updates are flowing right now.
  function stream() {
    var es = new EventSource("/api/stream");
    var conn = $("#conn");
    es.onopen = function () { conn.className = "conn live"; };
    es.onerror = function () { conn.className = "conn down"; };
    es.addEventListener("agents", function (e) { state.agents = JSON.parse(e.data); renderAgents(); });
    es.addEventListener("feed", function (e) { applyFeed(JSON.parse(e.data)); });
    es.addEventListener("presence", function (e) { state.presence = JSON.parse(e.data); renderPresence(); });
  }
  setInterval(function () { renderAgents(); }, 30000); // keep the "ago" labels honest

  // ---------------- terminal ----------------
  var Term = (function () {
    var term = null, fit = null, ws = null, attempts = 0, retryTimer = null, opened = false;
    var FONT_KEY = "flo.termFont";
    var fontSize = parseInt(localStorage.getItem(FONT_KEY), 10) || 13;
    var stateEl = $("#term-state"), sel = $("#term-session");

    function setState(s) { stateEl.textContent = s; }
    function sendSize() {
      if (!fit || !ws || ws.readyState !== 1) return;
      try { fit.fit(); } catch (e) {}
      ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    }
    function create() {
      term = new Terminal({
        cursorBlink: true, scrollback: 5000, fontSize: fontSize,
        fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--mono"),
        smoothScrollDuration: 120, scrollSensitivity: 0.5, allowProposedApi: true,
        theme: { background: "#0b0e14", foreground: "#e7edf5", cursor: "#6ea8ff", selectionBackground: "rgba(110,168,255,.3)",
          black: "#0b0e14", red: "#ff6b66", green: "#56d49a", yellow: "#e3b341", blue: "#6ea8ff",
          magenta: "#b59cff", cyan: "#5fd0c4", white: "#e7edf5" }
      });
      fit = new FitAddon.FitAddon();
      term.loadAddon(fit);
      term.loadAddon(new WebLinksAddon.WebLinksAddon());
      term.loadAddon(new Unicode11Addon.Unicode11Addon());
      term.unicode.activeVersion = "11";
      term.open($("#terminal"));
      term.onData(function (d) { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "input", data: d })); });
      // Refit whenever the container's size changes (window resize, tab shown, mobile keyboard),
      // coalesced to one animation frame.
      var raf = 0;
      new ResizeObserver(function () {
        if (raf) return;
        raf = requestAnimationFrame(function () { raf = 0; if (current === "terminal") sendSize(); });
      }).observe($("#terminal"));
    }
    function connect() {
      clearTimeout(retryTimer);
      if (ws && ws.readyState <= 1) return;
      var url = (location.protocol === "https:" ? "wss:" : "ws:") + "//" + location.host +
        "/ws/terminal?session=" + encodeURIComponent(sel.value);
      setState("connecting…");
      var sock = new WebSocket(url);
      ws = sock;
      sock.onopen = function () {
        attempts = 0;
        setState(state.me.role === "operator" ? "connected" : "connected (read-only)");
        term.reset();
        sendSize();
        term.focus();
      };
      sock.onmessage = function (e) {
        if (typeof e.data === "string" && e.data.charAt(0) === "{" && e.data.indexOf('"type":"ping"') > 0) {
          sock.send('{"type":"pong"}'); return;
        }
        term.write(e.data);
      };
      sock.onclose = function (e) {
        if (ws !== sock) return;
        // Exponential backoff with a cap; a closed tab simply stops retrying.
        var wait = Math.min(15000, 500 * Math.pow(2, attempts++));
        setState((e.reason || "disconnected") + " — retrying in " + Math.round(wait / 1000) + "s");
        retryTimer = setTimeout(connect, wait);
      };
    }
    function open() {
      if (!opened) { opened = true; create(); }
      requestAnimationFrame(function () { sendSize(); });
      connect();
      term.focus();
    }
    sel.addEventListener("change", function () { if (ws) { var old = ws; ws = null; old.close(); } connect(); });
    function font(d) {
      fontSize = Math.max(9, Math.min(24, fontSize + d));
      localStorage.setItem(FONT_KEY, fontSize);
      if (term) { term.options.fontSize = fontSize; sendSize(); }
    }
    $("#term-font-dn").addEventListener("click", function () { font(-1); });
    $("#term-font-up").addEventListener("click", function () { font(1); });
    return { open: open, sessions: function (list) {
      sel.textContent = "";
      list.forEach(function (s) { var o = el("option", null, s); o.value = s; sel.appendChild(o); });
      sel.hidden = list.length < 2;
    } };
  })();

  // ---------------- boot ----------------
  api("GET", "/api/whoami").then(function (me) {
    state.me = me;
    document.title = me.title;
    $("#title").textContent = me.title;
    var who = $("#me"); who.textContent = "";
    who.appendChild(el("b", null, me.name)); who.appendChild(document.createTextNode(" · " + me.role));
    if (me.role !== "operator") document.body.classList.add("readonly");
    if (me.terminal.enabled) {
      $("#tab-terminal-btn").hidden = false;
      Term.sessions(me.terminal.sessions);
    }
    stream();
    var last = null; try { last = localStorage.getItem("flo.tab"); } catch (e) {}
    if (last === "terminal" && me.terminal.enabled) showTab("terminal");
  });
})();
