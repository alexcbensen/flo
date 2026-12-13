# Flo

A self-hosted control room for AI agents and the person running them.

When several agents work in parallel, the hard part is no longer the agents. It's knowing what each
one is doing, which of them is waiting on you, and getting an answer back to it. Flo puts that on one
page:

- **Agent board.** Each agent writes one small JSON status file (or POSTs to the API). The board updates
  live, and an agent that says it's working but hasn't updated recently is marked **stale**, because a
  crashed process can't report its own crash.
- **Feed.** Agents post findings, questions, blockers and results. You answer, resolve or archive them.
  Open questions and blockers sort to the top.
- **Web terminal (optional, off by default).** xterm.js in the browser, attached to a shared tmux
  session on the server. Close the tab and the session keeps running; any device picks it up where it
  left off.

No framework, no build step. Node + Express on the server, plain JS in the page.

![Overview](docs/overview.png)

## Why "Flo"

Short for *workflow*. Flo is the room you watch your agents' work flow through: what's running, what they found, and what's waiting on you.

## Quick start

```sh
docker build -t flo .
docker run --rm -p 7777:7777 -e FLO_DEMO=1 flo
```

With no tokens configured, Flo generates a one-time operator token at startup and prints a login URL
in the container log. `FLO_DEMO=1` seeds a few fictional agents and feed items so there's something to
look at.

Without Docker (Node 18+):

```sh
npm install
npm run demo
```

## Configuration

Environment variables. All are optional, and any of them can also be set in a JSON file named by
`FLO_CONFIG`.

| Variable | Default | |
|---|---|---|
| `PORT` | `7777` | |
| `FLO_DATA_DIR` | `./data` (`/data` in Docker) | Agent status files and the feed. Mount it as a volume. |
| `FLO_TOKENS_FILE` | | JSON map of token to `{name, role}`. See `tokens.example.json`. Re-read every 5 s, so tokens can be added or revoked without a restart. |
| `FLO_TOKEN` | | A single operator token, for simple setups. |
| `FLO_SECURE_COOKIE` | off | Set when serving over HTTPS. |
| `FLO_ALLOWED_ORIGINS` | | Extra origins allowed to open the terminal WebSocket. |
| `FLO_TERMINAL` | **off** | `1` enables the web terminal. |
| `FLO_TERMINAL_SESSIONS` | `main` | Comma-separated tmux session names a browser may attach to. |
| `FLO_TERMINAL_SHELL` | `/bin/sh` | What a new session runs. |
| `FLO_AGENT_STALE_MS` | `600000` | How long a working agent can go silent before it's marked stale. |
| `FLO_FEED_MAX` | `50` | Live feed items kept; older ones are archived, not deleted. |
| `FLO_DEMO` | off | Seed demo data into an empty data dir. |

Generate a token with `openssl rand -base64 24`.

## Reporting from an agent

Write a file:

```sh
echo '{"status":"working","task":"Running the test suite","progress":0.4}' > data/agents/builder.json
```

or use the API:

```sh
curl -H "x-flo-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"status":"waiting","task":"Needs a decision on the schema"}' \
  http://localhost:7777/api/agents/builder

curl -H "x-flo-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"kind":"ask","title":"Drop the legacy endpoint?","body":"No traffic in 30 days.","agent":"builder"}' \
  http://localhost:7777/api/feed
```

Statuses: `idle`, `working`, `waiting`, `blocked`, `done`, `error`.
Feed kinds: `info`, `ask`, `blocked`, `result`, `active`. Urgency: `urgent`, `normal`, `low`.

## API

| Method | Path | Role | |
|---|---|---|---|
| GET | `/api/whoami` | any | Identity, role, enabled features |
| GET | `/api/agents` | any | Agent list |
| POST | `/api/agents/:name` | operator | Set an agent's status |
| GET | `/api/feed[?archived=1]` | any | Feed items |
| POST | `/api/feed` | operator | Post an item |
| PATCH | `/api/feed/:id` | operator | `{status, urgency, reply, archived}` |
| GET | `/api/stream` | any | Server-Sent Events: `agents`, `feed`, `presence` |
| WS | `/ws/terminal?session=<name>` | any (viewers read-only) | Terminal, if enabled |

A token can be sent as the `flo_auth` cookie (set by `/login`), `Authorization: Bearer <token>`, or
`x-flo-token: <token>`.

## Architecture

```
 browser ──── HTTPS ───► Express ──┬── lib/auth.js      token → {name, role}
   │                               ├── lib/agents.js    polls data/agents/*.json
   │  EventSource /api/stream ◄────┤── lib/feed.js      data/feed/items.json
   │                               │        │
   │                               │   EventEmitter bus ─► every open stream
   │
   └── WebSocket /ws/terminal ───► lib/terminal.js ── node-pty ── tmux attach ── shell
```

Some decisions worth calling out:

- **One event stream for everything.** The page opens a single SSE connection; the server pushes a full
  snapshot first, then deltas. A reconnecting page can't be left showing a stale list. Compression is
  skipped for `text/event-stream` responses, since gzip would buffer the events until its window fills.
- **Freshness from the filesystem, not the agent.** Staleness is computed from the status file's mtime.
  An agent can't forget to set it, and a dead one can't keep claiming to be busy.
- **Polling the agent directory instead of `fs.watch`.** Watch events are unreliable on network and
  bind-mounted filesystems, and the poll also catches the time-based transition to stale, which no file
  event would ever fire for.
- **Atomic writes.** State is written to a temp file and renamed, so a crash mid-write leaves the
  previous version intact.
- **Allow-lists for every input.** Kinds, statuses, urgencies, agent names and terminal session names are
  matched against fixed lists. The terminal client picks a session by name and never supplies a command.

### Security model

- Every page and API route except `/login`, `/healthz` and static vendor assets requires a token. There
  is no unauthenticated mode. If no token is configured, a random one is generated, and an unreadable
  tokens file locks everyone out rather than letting everyone in.
- Tokens are compared in constant time over SHA-256 digests.
- `/login?k=<token>` sets an `HttpOnly; SameSite=Lax` cookie and redirects immediately, so the token
  doesn't stay in the address bar or history.
- **The web terminal is a shell on your server.** It is off unless `FLO_TERMINAL=1`. Only operator tokens
  can type; viewer tokens attach with `tmux attach -r` and their input and resize messages are dropped
  on the server. The WebSocket handshake checks `Origin`, because browsers send cookies on cross-site
  WebSocket handshakes and CORS doesn't apply to them.
- Feed content is rendered with `textContent` only, and the page sends a strict Content-Security-Policy
  (`script-src 'self'`).
- Put it behind TLS (a reverse proxy) before exposing it beyond your own network, and set
  `FLO_SECURE_COOKIE=1`.

### Web terminal details

- Each browser runs `tmux new-session -A -s <name>`, so all devices share one session and it survives
  disconnects.
- With several browsers attached at different sizes, tmux `window-size latest` sizes the window to
  whichever was used most recently. Driving it with `resize-window -x/-y` instead silently switches the
  window to `manual` sizing, after which it never follows a client again.
- Output is batched into roughly one WebSocket message per frame, and the pty is paused while the socket's
  send buffer is over 1 MiB, so a flood of output can't grow server memory without bound or lock up the
  browser.
- Two heartbeats: a WebSocket ping to reap dead TCP connections, and an application-level ping the page
  uses to notice a stalled socket. The page reconnects with capped exponential backoff.

## Tests

```sh
npm test
```

## License

MIT. Vendored xterm.js is MIT, see `public/vendor/LICENSE-xterm.txt`.
