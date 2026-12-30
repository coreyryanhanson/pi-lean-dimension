# pi-lean-portal User Guide

> **pi-lean-portal** gives the Pi coding agent interactive web browsing via
> Playwright Chromium/Firefox, accessibility-tree snapshots with `@e` element
> refs, persistent profiles, cookies, and domain-aware navigation guides. A
> `/web` toggle removes the tools from the agent's context when switched off, so
> web browsing doesn't consume tokens on sessions that aren't doing web work. If
> a site blocks the shipped browsers, drop in your own backend (e.g.
> [Camoufox](https://github.com/daijro/camoufox)).
>
> Part of the
> [pi-lean-dimension](https://github.com/coreyryanhanson/pi-lean-dimension)
> web-tools suite. For SearXNG search support, install
> [`pi-lean-search`](https://www.npmjs.com/package/pi-lean-search).

---

## Quick Start

```bash
pi install npm:pi-lean-portal
```

Then run **`/web install`** inside pi to download browser binaries (these are
not installed via npm).

Once loaded, you'll see a notification like:

> 🌐 Browser extension loaded (plugins: chromium, firefox). Try: web-fetch for
> static pages or browser-navigate for interactive browsing.

The browser tools are **enabled by default**: `web-fetch` for static pages,
`browser-navigate` (plus click/type/scroll/screenshots via `@e` refs) for
interactive browsing.

---

## `/web` Command — Browser Toggle & Profiles

The `/web` command controls whether web tools are visible to the AI agent,
toggles guide-saving mode, and manages browser profiles.

### Three-State Toggle

| Command      | Effect                                                                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/web on`    | **Browsing only**: all interactive browser tools + `web-fetch` are available. `web-learn` is hidden. If `pi-lean-search` is also installed, `web-search` is enabled too. |
| `/web learn` | **Browsing + guide-saving**: same as `on`, plus the `web-learn` tool is available so the AI can save/update navigation guides on request.                                |
| `/web off`   | **All web tools hidden**: saves ~1500–2000 tokens per turn by removing tool schemas from the prompt. `web-fetch` and `web-search` are also hidden.                       |

### Check Current State

| Command        | Effect                                                                                                                             |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `/web`         | Show the `/web` help block (grammar, sub-commands, and flags). Live toggle state lives in `/web status` and the status bar.        |
| `/web status`  | **Detailed runtime status** including toggle state, plugin health, browser-binary presence, active sessions, and profiles on disk. |
| `/web install` | **Install browser binaries** via the bundled playwright CLI (checkbox dialog in the TUI; prints the manual command elsewhere).     |

`--help` works at every level, e.g. `/web --help` and
`/web cookies remove --help`.

```text
🌐 Browser tools: ✅ on  |  📖 Learn mode: ❌ off
────────────────────────────────────────
Status: idle
Plugins: chromium, firefox
Browsers: chromium ✓ firefox ✓
Use web-fetch for stateless HTTP fetches.
Active sessions: 1
  PW [chromium] https://example.com — Example Domain [profile: session]
Profiles: 1 on disk (named)
  shopping  (0.3 KB) ← active
Session profiles: 1 (manage with /web profile)
```

### Persistence

Toggle state persists across `/reload`, `/resume`, `/fork`, and `/tree` — it's
stored in the conversation's branch history. Fresh conversations start from the
`toolsetDefaults` block in `settings.json`
([Configuration](#configuration-settingsjson)).

---

## Profiles — Persistent Sessions

Profiles let the AI agent maintain persistent browser state (cookies,
localStorage) across calls, conversations, and even across different subagents.

### Profile Modes

| Mode    | `browser-navigate profile=`  | Behavior                                                                             |
| ------- | ---------------------------- | ------------------------------------------------------------------------------------ |
| None    | `"none"`                     | Clean slate every time (no cookies or state)                                         |
| Session | `"session"` (default)        | Persists state for the current conversation; survives `/reload` and `/resume`        |
| Named   | `"shopping"`, `"work"`, etc. | Shared across conversations and subagents, similar to browser tabs sharing a profile |

An explicitly passed `profile="<name>"` must already exist — create it with
`/web profile create`. Profiles declared as the settings `defaultProfile` or a
conversation default are created automatically on first use.

### Managing Profiles with `/web profile`

| Sub-command                        | Effect                                                                                                         |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `/web profile list`                | List all profiles on disk with their state size                                                                |
| `/web profile create shopping`     | Create a new named profile                                                                                     |
| `/web profile session`             | Set conversation-scoped default to session mode                                                                |
| `/web profile none`                | Reset default to ephemeral (no persistence)                                                                    |
| `/web profile shopping`            | Switch default profile to an existing named profile                                                            |
| `/web profile clear shopping`      | Delete the saved state for a profile (keeps the directory)                                                     |
| `/web profile clear-all --confirm` | Clear ALL profile states                                                                                       |
| `/web profile delete shopping`     | Remove a named profile entirely (directory + saved state); resets the conversation default if it pointed there |
| `/web profile prune --confirm`     | Remove stale session profiles for ended conversations                                                          |

> **How it works:** Profile state is stored at
> `<agent dir>/pi-lean-portal/browser-state/<profile-name>/storage-state.json`.
> Session-scoped profiles are removed with `/web profile prune --confirm`.

---

## Cookie Management

The `/web cookies` command acts on the **selected profile** — the conversation
default (set via `/web profile <name>`), else the conversation's active or
parked session profile, else the settings default (`browser.defaultProfile`):

| Sub-command                      | Effect                                                                                                                                                                                                                                                                         |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/web cookies list`              | List cookies of the selected profile (live jar if this conversation runs on it, else its saved state on disk)                                                                                                                                                                  |
| `/web cookies clear --confirm`   | Clear ALL cookies of the selected profile, wherever they live                                                                                                                                                                                                                  |
| `/web cookies remove [<name>]`   | Remove individual cookies of the selected profile: with a `name` and `--confirm`, every case-sensitive name match; with several matches, choose the subset in a TUI picker pre-filtered to the matches; with no argument, a TUI multi-select picker over the profile's cookies |
| `/web cookies forget [<domain>]` | Forget whole domains of the selected profile: with a `domain` and `--confirm`, every domain match (`example.com` covers `.example.com`, never subdomains); with no argument, a TUI multi-select picker over the profile's domains                                              |
| `/web cookies import [<file>]`   | Import a Netscape `cookies.txt` export (from a browser cookie-export extension) into the selected profile; with no file, paste the export into an editor dialog (TUI only)                                                                                                     |
| `/web cookies export [<file>]`   | Write the selected profile's cookies as a Netscape `cookies.txt` file (round-trips back through import; `sameSite` is not expressible in the format and is dropped); with no file, render the text for copy-out. Refuses to overwrite an existing file                         |

> Cookies are saved as part of profile state. When you switch profiles, the
> cookies from the old profile are preserved and the new profile's cookies are
> loaded.
>
> **Import notes:** merging only — nothing already saved is removed, and
> `httpOnly`/`secure` are never lowered on collision. Paste mode (TUI) is lossy
> for values with runs of spaces or trailing spaces — use file mode when exact
> values matter. Only import files you exported yourself; the file's domains are
> trusted as cookie scope.

---

## All 12 Tools

`pi-lean-portal` registers 12 tools. Three are **stateless**; the rest require a
**browser session** (created by `browser-navigate`).

| Tool                                                                                   | What it does                                                    | State     |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------- | --------- |
| `web-fetch`                                                                            | Fetch a URL → Markdown, no browser session                      | stateless |
| `web-guide` / `web-learn`                                                              | Read / save navigation guides (learn mode via `/web learn`)     | stateless |
| `browser-navigate`                                                                     | Open a page → accessibility tree with `@e` element refs         | session   |
| `browser-snapshot`                                                                     | Refresh the tree (`full=true` returns the uncompacted tree)     | session   |
| `browser-click` / `browser-type` / `browser-scroll` / `browser-back` / `browser-press` | Interact via `@e` refs (click, type, scroll, history, keyboard) | session   |
| `browser-console`                                                                      | Read captured console messages; also evaluates JS in the page   | session   |
| `browser-inspect`                                                                      | Targeted element/text queries without loading a full snapshot   | session   |

### Automatic Artifacts

Session tools save their full output to disk so the agent never needs a second
call:

- **Screenshots**: `browser-navigate` and `browser-snapshot` auto-capture a
  viewport-sized (1280×720) JPEG to
  `/tmp/pi-lean-portal/screenshot-<contextKey>.jpg`[^1].
- **Full Snapshots**: Any snapshot compacted for size is cached in full at
  `/tmp/pi-lean-portal/snapshot-*.txt` (last 2 per context key).

Both file paths are surfaced as hints in the tool output, which the agent can
follow up with the `read` tool.

[^1]: Not full-page.

> 💡 **Tip — capturing raw authenticated page content:** the accessibility tree
> is not the wire bytes. When a capture must be as-received (evidence, fixtures,
> parser development), use `browser-console` to
> `fetch(location.href, {credentials: "include"})` in the page context, then
> deliver via a programmatic `<a download>` blob click — see the `raw-capture`
> pattern guide (`web-guide guide="raw-capture"`) for the full recipe and
> gotchas.

---

## Navigation Guides

### Built-in Pattern Guides

`pi-lean-portal` ships with five built-in pattern guides that appear in the
guide footer when relevant:

| Guide            | Trigger                               | What It Covers                                                                                 |
| ---------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `bot-detection`  | Bot blocking detected (`botDetected`) | Cloudflare, challenge pages, what NOT to do                                                    |
| `cookie-consent` | Dialog detected (`dialogDetected`)    | Accept/Reject buttons, Escape key, verification                                                |
| `pagination`     | On-demand                             | Next buttons, infinite scroll, pages                                                           |
| `search`         | On-demand                             | Search boxes, comboboxes, result lists                                                         |
| `raw-capture`    | On-demand                             | Saving as-received HTML / large payloads from a live session (in-page `fetch` + download blob) |

### Overriding Built-in Guides

A same-named `.md` file in `<agent dir>/pi-lean-portal/web-guides/` (e.g.
`bot-detection.md`) **shadows the builtin entirely**; the whole guide is
replaced, not field-merged. To keep a pattern guide firing, include
`trigger.signal: botDetected` (or `dialogDetected`) in the frontmatter; omitting
it disables the trigger.

```yaml
---
category: pattern
trigger.signal: botDetected
icon: 🤖
shortName: my bot guide
---
Custom guidance text for bot challenges.
```

Site guides and pattern guides live in **disjoint namespaces** — a site guide
for `www.botdetection.com` does not collide with the `bot-detection` pattern
guide; both fire when applicable.

### Domain Matching

A guide's declared domain matches the **exact hostname or any subdomain of it**.
Declaring `reddit.com` covers `www.reddit.com`, `old.reddit.com`, and any other
subdomain, so a guide saved once resurfaces across a site's URL variations. This
is what makes guides cheap to author: you rarely need more than the apex domain.
A domain may match multiple guides (a web guide plus one or more API guides) —
all matching guides surface together, sorted host-first (API guides before web
guides).

### API guides from `pi-lean-host` (co-install)

When `pi-lean-host` is installed alongside portal and `/api` is on, its
user-authored API guides also **surface in the navigate footer** alongside your
web guides using the same reactive mechanism, with no extra setup. API guides
sort first (API access is cheaper than browsing) but both always appear, so a
partial-coverage API keeps its web guide for the gaps the API doesn't cover. The
footer routes API guides to `api-guide({domain, guide})` rather than
`web-guide`. See the
[host README](https://github.com/coreyryanhanson/pi-lean-dimension/blob/main/packages/pi-lean-host/README.md#co-installing-with-pi-lean-portal)
for the host side of the contract.

---

## Backend Architecture

`pi-lean-portal` uses a **plugin-based architecture**. The core framework is
backend-agnostic; plugins implement a standard `BrowserPlugin` interface, and
the router dispatches tool calls to the right plugin based on a `strategy`
parameter.

### Shipped Backends

| Backend           | Engine   | Type                | Default                          |
| ----------------- | -------- | ------------------- | -------------------------------- |
| `chromium`        | Chromium | Node/Playwright     | **Enabled** (auto strategy)      |
| `firefox`         | Firefox  | Node/Playwright     | **Enabled**                      |
| `chromium-remote` | Chromium | Node/CDP attach     | Opt-in (needs `config.endpoint`) |
| `firefox-remote`  | Firefox  | Node/connect attach | Opt-in (needs `config.endpoint`) |
| `chromium-py`     | Chromium | Python/Playwright   | Opt-in (parity reference)        |
| `firefox-py`      | Firefox  | Python/Playwright   | Opt-in (parity reference)        |

> **Install Firefox:** run `/web install` inside pi to download the Firefox
> binary for the Node `firefox` backend. For the Python parity backends, use a
> Python `>=3.12` interpreter with Playwright `>=1.64.1` installed (`python3` by
> default): `python3 -m playwright install firefox`, or set `pythonPath` on the
> backend's `browser.plugins[]` entry to a venv interpreter that already has it.

All shipped backends support screenshots (viewport-sized, not full-page),
console capture, JS evaluation, bot detection, dialog auto-dismissal, context
reuse across same-profile navigations, and cancellation on `browser-navigate`.
The divergences: Python `-py` backends require Python Playwright `>=1.64.1`, and
remote-attach backends never override the browser's user-agent — the attached
browser's honest UA and client hints pass through.

> The `-py` backends are not registered by default — they ship as parity
> references for the Python bridge contract and as templates for authoring your
> own Python-based backends. To use one, name it in `browser.plugins[]` and
> select it with `strategy: "chromium-py"` on `browser-navigate`; the worked
> registration example lives in
> [`contributed/README.md`](https://github.com/coreyryanhanson/pi-lean-dimension/blob/main/packages/pi-lean-portal/contributed/README.md)
> ("Shipped `-py` backends"). They need a Python `>=3.12` interpreter with
> Playwright installed (`python3` by default), and no `pythonPath`.

The remote-attach backends are configured under
[Remote-Attach Backends](#remote-attach-backends-chromium-remote--firefox-remote)
below.

### How Plugin Selection Works

- The **order** of plugins in the config array determines priority; the first
  enabled plugin is the "auto" default (typically Chromium).
- The **AI agent explicitly selects** which backend to use via the `strategy`
  parameter in `browser-navigate`:
  - `strategy="auto"` → uses the conversation's active backend when enabled,
    otherwise the first enabled plugin (typically Chromium)
  - `strategy="firefox"` → uses the Firefox Node backend
  - `strategy="chromium-py"` → uses the Python Chromium backend
- Switching backends parks the previous same-profile session instead of closing
  it; omit the URL to resume it. **No automatic fallbacks** — if a plugin fails,
  the agent decides what to do next.

### Stealth & Custom Browser Backends

Stealth engines like **Camoufox** are intentionally **left to users** to author:
drop a `bridge.py` into `<agent dir>/pi-lean-portal/user-backends/<name>-py/` —
a separate tree from the package's `backends/` directory (never edited after
install, so custom backends survive updates) and never in the default fallback
list. Register one in `browser.plugins` with an **absolute** `pythonPath` (see
[Configuration](#configuration-settingsjson)).

The full install flow, the quirks schema, and the worked Camoufox template live
in
[`contributed/README.md`](https://github.com/coreyryanhanson/pi-lean-dimension/blob/main/packages/pi-lean-portal/contributed/README.md);
[`contributed/CHOOSING.md`](https://github.com/coreyryanhanson/pi-lean-dimension/blob/main/packages/pi-lean-portal/contributed/CHOOSING.md)
covers when to reach for one at all (most users never need one). Node-based
custom backends follow the same shape via `PlaywrightPluginBase`.

---

## Configuration (`settings.json`)

Browser settings are read from `<agent dir>/settings.json` (global) and
`.pi/settings.json` (project-local, merged per key over global for trusted
projects). The agent dir defaults to `~/.pi/agent` and relocates with pi's
`--agent-dir`; paths in this document are shown at their default.

### `browser.plugins` Array

Controls which browser backends are loaded. Entries are processed in order (the
first enabled plugin is the `"auto"` default).

```jsonc
{
	"browser": {
		"plugins": [
			{
				"name": "chromium", // Required: unique plugin identifier
				"dir": "chromium", // Required: backend directory
				"enabled": true, // Optional, defaults to true
				"config": {} // Optional, passed to the plugin's init()
			}
		]
	}
}
```

A user-installed stealth backend additionally puts an **absolute** `pythonPath`
and a `launch` object into `config` — see
[`contributed/README.md`](https://github.com/coreyryanhanson/pi-lean-dimension/blob/main/packages/pi-lean-portal/contributed/README.md#6-register-in-settingsjson).

### Remote-Attach Backends (`chromium-remote` / `firefox-remote`)

Two opt-in backends that attach to a browser someone else started — normally the
visual-browsing container from
[`docker/remote-browser/`](https://github.com/coreyryanhanson/pi-lean-dimension/tree/main/docker/remote-browser)
(headed browser under Xvfb/noVNC, so a human can watch the agent's screen live
and take over the mouse/keyboard mid-run). Neither ever launches a browser
itself; the endpoint is the only config:

| Backend           | Protocol                       | Endpoint shape                          |
| ----------------- | ------------------------------ | --------------------------------------- |
| `chromium-remote` | CDP (`connectOverCDP`)         | `http://<host>:9222`                    |
| `firefox-remote`  | Playwright connect (`connect`) | `ws://<host>:9223/firefox` (fixed path) |

```jsonc
{
	"browser": {
		"plugins": [
			{
				"name": "chromium-remote",
				"dir": "chromium-remote",
				"config": { "endpoint": "http://127.0.0.1:9222" }
			},
			{
				"name": "firefox-remote",
				"dir": "firefox-remote",
				"config": { "endpoint": "ws://127.0.0.1:9223/firefox" }
			},
			{ "name": "chromium", "dir": "chromium", "config": {} }
		]
	}
}
```

Shared rules:

- A user-supplied `plugins` array **replaces** the default list wholesale — list
  any shipped backends you still want alongside it (as above).
- Array order decides `auto`: put an entry first to make it the default, or
  reach it per navigate via `strategy: "chromium-remote"` /
  `strategy: "firefox-remote"` on `browser-navigate` (interaction tools follow
  the session created at navigate time). An enabled but unreachable backend
  fails loudly at navigate time — there is no failover.
- Isolation: the container keeps the browser process and live session state off
  the host, but profile persistence still writes `storageState` (cookies
  - localStorage) to host disk whenever a profile is active (`defaultProfile`
    defaults to `"session"`). At-rest isolation holds exactly when the backend
    runs with `profile: "none"` (per navigate, or
    `browser.defaultProfile: "none"`).
- Registration mechanics are the same user-added path stealth backends ride on —
  see
  [`contributed/README.md`](https://github.com/coreyryanhanson/pi-lean-dimension/blob/main/packages/pi-lean-portal/contributed/README.md)
  for how to add backends yourself.

Per-engine notes:

- **chromium-remote:** the swap path is any Playwright-launched Chromium
  exposing `--remote-debugging-port` — a user's own local launch is a supported
  no-container configuration, forgoing isolation and noVNC.
- **firefox-remote:** the swap path is a user's own
  `firefox.launchServer({ wsPath })` with **`_sharedBrowser: true`** — without
  that flag, agent contexts (pages included) are wiped the moment the connection
  drops. CDP does not exist for Firefox, and `connect()` hard-fails when the
  plugin's playwright major.minor differs from the remote browser's (CDP forgave
  drift; connect does not) — keep the plugin's playwright version in lockstep
  with the image tag.

### `browser.defaultProfile`

The profile mode or named profile used when `browser-navigate` doesn't specify a
`profile` parameter:

```jsonc
{
	"browser": {
		"defaultProfile": "session" // "none", "session", or a named profile string
	}
}
```

### `toolsetDefaults`

Whether browser tools are enabled on fresh conversations. Read by the
`pi-tool-masking` library at restore time, between the chat-branch tier and the
toolset's packaged default:

```jsonc
{
	"toolsetDefaults": {
		"toolset-state:pi-lean-dimension.web": { "enabled": true },
		"toolset-state:pi-lean-dimension.web-learn": { "enabled": false },
		"toolset-state:pi-lean-dimension.search": { "enabled": true }
	}
}
```

- Keys are the toolsets' `persistKey` values (`toolset-state:<id>`).
- Omit a `toolsetDefaults` key to use the toolset's packaged default (`web` and
  `search` default `true`; `web-learn` defaults `false`).
- The `search` key only applies when `pi-lean-search` is installed.
- Pins do not apply in spawned subagent children (see pi-tool-masking's
  `piToolMasking.childPolicy` for the opt-out).

### `browser.maxStorageStateSize`

Size threshold for profile state warnings (default: 10 MB):

```jsonc
{
	"browser": {
		"maxStorageStateSize": 10485760
	}
}
```

---

## Tips & Best Practices

### When to use `web-fetch` vs `browser-navigate`

| Use `web-fetch`                    | Use `browser-navigate`                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------ |
| Static content, docs, READMEs      | Interactive pages, JS-heavy SPAs                                                           |
| Quick lookups, no session needed   | Form filling, clicking, authentication                                                     |
| Content you want as clean Markdown | Visual inspection (auto-captured screenshots), pages where you need the accessibility tree |

### Working with `@e` Element References & Large Pages

The agent interacts via `@e1`, `@e2` refs from the accessibility tree — no CSS
selectors or XPath. Snapshots are auto-compacted to ~2500 chars; full trees and
screenshots spill to `/tmp/pi-lean-portal/` (paths are surfaced in tool output).

### Bot Detection

When a page triggers anti-automation, the agent sees a warning plus a
bot-detection guide footer, and challenge pages with <5 visible elements fail
hard rather than being interacted with. If a site consistently blocks the
shipped Chromium/Firefox, that's the trigger to install a stealth backend (see
[Stealth & Custom Browser Backends](#stealth--custom-browser-backends)) — not
something to configure up front.

### Security

- URLs are parsed with `new URL()` as input validation. Malformed URLs are
  rejected, but no SSRF boundary is enforced (a coding agent already has
  filesystem and shell access, so blocking localhost or private IPs would be
  theater)
- Profile state is stored with restricted file permissions (0700 dirs, 0600
  files)

---

> License: AGPL-3.0-only
