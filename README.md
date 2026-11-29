# Agent Flow

Real-time visualization of Claude Code and Codex agent orchestration. Watch your agents think, branch, and coordinate as they work. [Demo video here](https://www.youtube.com/watch?v=Ud6eDrFN-TA). 

![Agent Flow visualization](https://res.cloudinary.com/dxlvclh9c/image/upload/v1773924941/screenshot_e7yox3.png)

## Why Agent Flow?

I built Agent Flow while developing [Antics](https://antics.gg), a game creation platform driven by AI agents. Debugging agent behavior was painful, so we made it visual. Now we're sharing it.

Claude Code is powerful, but its execution is a black box — you see the final result, not the journey. Agent Flow makes the invisible visible:

- **Understand agent behavior** — See how Claude breaks down problems, which tools it reaches for, and how subagents coordinate
- **Debug tool call chains** — When something goes wrong, trace the exact sequence of decisions and tool calls that led there
- **See where time is spent** — Identify slow tool calls, unnecessary branching, or redundant work at a glance
- **Learn by watching** — Build intuition for how to write better prompts by observing how Claude interprets and executes them

Running many sessions at once? Agent Flow pairs with [Ravenry](https://patoles.github.io/ravenry/): Agent Flow shows what one session is doing inside, Ravenry puts all your Claude Code and Codex sessions on one board, shows which one needs you, and lets you answer from your phone.

## Features

- **Live agent visualization**: Watch agent execution as an interactive node graph with real-time tool calls, branching, and return flows
- **Claude Code + Codex**: Auto-detects sessions from both runtimes concurrently and shows them side-by-side, or restrict to one via the `agentVisualizer.runtime` setting
- **Claude Code hooks**: Lightweight HTTP hook server receives events directly from Claude Code for zero-latency streaming
- **Codex rollout tailing**: Reads `~/.codex/sessions/**/rollout-*.jsonl` (respects `CODEX_HOME`) and surfaces tool calls, reasoning, and authoritative token counts from Codex's own event stream
- **Multi-session support**: Track multiple concurrent agent sessions with tabs
- **Interactive canvas**: Pan, zoom, click agents and tool calls to inspect details
- **Timeline & transcript panels**: Review the full execution timeline, file attention heatmap, and message transcript
- **JSONL log file support**: Point at any JSONL event log to replay or watch agent activity

## Getting Started

### Quick Start (no VS Code required)

```bash
npx agent-flow-app
```

Run this command from the workspace you use in Codex or Claude Code. Open or resume a session in that workspace to see its activity in the browser.

Options:
- `--port <number>` — change the server port (default: 3001)
- `--no-open` — don't open the browser automatically
- `--verbose` — show detailed event logs

### Standalone Web App (from source)

```bash
git clone https://github.com/patoles/agent-flow.git
cd agent-flow
pnpm i
pnpm run setup      # configure Claude Code hooks (one-time)
pnpm run dev        # start the web app + event relay
```

Open http://localhost:3000 and start a Codex or Claude Code session in the same workspace. Codex reads directly from local rollout files. The hook setup step applies only to Claude Code.

### VS Code Extension

1. Install the extension
2. Open the Command Palette (`Cmd+Shift+P`) and run **Agent Flow: Open Agent Flow**
3. Start a Claude Code or Codex session in your workspace — Agent Flow will auto-detect it

Agent Flow automatically configures Claude Code hooks the first time you open the panel. To manually reconfigure, run **Agent Flow: Configure Claude Code Hooks** from the Command Palette.

#### Sessions from this window only

In VS Code, an Agent Flow panel shows only the Claude Code and Codex sessions started from its own window:

- chats in that window's Claude Code and Codex extensions
- `claude` and `codex` CLIs running in that window's integrated terminals

Sessions in the same folder from an external terminal, the Codex desktop app, or another VS Code window don't appear. Agent Flow matches each session to the process that runs it: Claude Code records its process in `~/.claude/sessions/<pid>.json`. Codex keeps a lock file in `thread-writer-locks` beneath `CODEX_HOME` open while it writes a thread. Agent Flow then checks whether that process descends from this window's extension host or from one of its terminal shells.

**Codex CLI runs with `--no-daemon` in VS Code terminals.** By default the Codex CLI runs its sessions in a shared background daemon, which isn't tied to any terminal or window, so those sessions would be hidden. Agent Flow therefore puts a small `codex` wrapper first on the `PATH` of the terminals VS Code starts (for PowerShell, cmd and sh/Git Bash): plain `codex` there runs `codex --no-daemon`, so the session runs in that terminal's own process and shows in its window. The wrapper leaves commands that work with the daemon itself (`codex agents`, `queue`, `remote-control`, login and other housekeeping) alone, as well as calls where you pass `--no-daemon` or `--remote` yourself. It is removed when the extension is uninstalled, or when the runtime is set to `claude` (the next time Agent Flow starts in that workspace). Terminals that were already open when Agent Flow first set this up need a relaunch (VS Code marks them). PowerShell gets its own wrapper only when every installed PowerShell runs local scripts (checked at startup). Where the execution policy blocks scripts, PowerShell falls back to the cmd wrapper, so arguments then go through cmd's parser as with npm's `codex.cmd`: `%VAR%` is expanded and quoted `&` in a prompt can run a command. Don't pass untrusted text to `codex` from PowerShell scripts on such a machine. A daemon session that is still hidden shows as `N CODEX HIDDEN` in the panel's top bar. When you move a thread from the shared daemon to `codex --no-daemon` in this window's terminal, it can take up to about a minute to appear: Agent Flow re-checks threads held by another process only every 45–75 seconds, unless that process exits or the thread's lock file changes.

While Agent Flow works out which sessions belong to the window, the top bar shows `SCOPING…`; this takes a few seconds after VS Code starts. If it can't determine this for a runtime, the top bar shows `SCOPE UNAVAILABLE` (or, for example, `CODEX SCOPE UNAVAILABLE` when only Codex is affected). New sessions of that runtime aren't shown until it can, and sessions already on the panel stay. Hover the badge for the reason; the extension logs (**Help > Toggle Developer Tools**) have details. This can happen if the process helper fails or the platform isn't supported. Supported platforms are Windows (Windows PowerShell helpers: one for the process list, and one for the Restart Manager that starts only when there is a Codex thread to check), macOS (`ps` and `lsof`), and Linux (`ps`, plus `lsof` or `/proc`).

The standalone app (`npx agent-flow-app`, `pnpm run dev`) is unchanged: it shows every session in the folder it was started from.

### Runtime selection

By default Agent Flow watches both Claude Code (`~/.claude/projects/`) and Codex (`~/.codex/sessions/`) concurrently in all three entry points (VS Code extension, `pnpm run dev`, `npx agent-flow-app`). Sessions are shown side-by-side and tagged by runtime. If you only use one, the other is a harmless no-op — no visible effect, no user action needed.

To restrict to one runtime:

- **VS Code extension:** set `agentVisualizer.runtime` to `"auto"` / `"claude"` / `"codex"` in your settings
- **`pnpm run dev` and `npx agent-flow-app`:** set the `AGENT_FLOW_RUNTIME` environment variable to `claude` or `codex` (defaults to watching both)

Run `npx agent-flow-app` from your project to watch both runtimes. To watch only Codex on macOS and Linux, launch it with `AGENT_FLOW_RUNTIME=codex npx agent-flow-app`. In Windows PowerShell, `$env:AGENT_FLOW_RUNTIME = 'codex'` lasts for the rest of that shell session and hides Claude Code sessions from every later launch there; clear it with `Remove-Item Env:AGENT_FLOW_RUNTIME`. For a source build, run `pnpm run build:app` in this repository and invoke `node /path/to/agent-flow/app/dist/app.js` from the project you want to watch.

Agent Flow reads `sessions` beneath `CODEX_HOME`, which defaults to `.codex` in your home directory. When Codex runs in WSL, a remote SSH session, or a container, run the dashboard or the VS Code workspace extension in that same environment so it can read the rollout files and resolve workspace paths. Shell call details include the command, working directory, output preview, and exit code when Codex records one.

### JSONL Event Log

You can also point Agent Flow at a JSONL event log file:

1. Set `agentVisualizer.eventLogPath` in your VS Code settings to the path of a `.jsonl` file
2. Agent Flow will tail the file and visualize events as they arrive

## Commands

| Command | Description |
|---------|-------------|
| `Agent Flow: Open Agent Flow` | Open the visualizer panel |
| `Agent Flow: Open Agent Flow to Side` | Open in a side editor column |
| `Agent Flow: Connect to Running Agent` | Manually connect to an agent session |
| `Agent Flow: Configure Claude Code Hooks` | Set up Claude Code hooks for live streaming |

## Keyboard Shortcut

| Shortcut | Action |
|----------|--------|
| `Cmd+Alt+A` (Mac) / `Ctrl+Alt+A` (Win/Linux) | Open Agent Flow |

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `agentVisualizer.runtime` | `"auto"` | Which agent runtime(s) to watch: `"auto"` (both), `"claude"`, or `"codex"` |
| `agentVisualizer.devServerPort` | `0` | Development server port (0 = production mode) |
| `agentVisualizer.eventLogPath` | `""` | Path to a JSONL event log file to watch |
| `agentVisualizer.autoOpen` | `false` | Auto-open when an agent session starts |

## Requirements

- For source builds, use Node.js 20.19+ on the 20.x line or Node.js 22.12+ and pnpm. [Node.js](https://nodejs.org/) · [pnpm](https://pnpm.io/)
- Codex or Claude Code running in the workspace you want to visualize
- For the VS Code extension: a VSCode-compatible IDE 1.85+ (e.g. [VS Code](https://code.visualstudio.com/), [Cursor](https://cursor.sh/), [Windsurf](https://windsurf.com/))

## Development

```bash
pnpm i              # install dependencies for all packages
pnpm run setup      # configure Claude Code hooks (one-time)
pnpm run dev        # start dev server + event relay
```

`pnpm run dev` starts the Next.js dev server and streams Codex and Claude Code events to the browser.

Other scripts:

| Script | Description |
|--------|-------------|
| `pnpm run dev:demo` | Start with demo/mock data |
| `pnpm run dev:relay` | Run the event relay server standalone |
| `pnpm run dev:extension` | Watch-build the extension |
| `pnpm run build:all` | Production build (webview + extension) |
| `pnpm run build:web` | Build the Next.js web app |
| `pnpm run build:extension` | Build the extension |
| `pnpm run build:webview` | Build the webview assets |

## Star History

[![Star History Chart](https://api.star-history.com/chart?repos=patoles/agent-flow&type=date&legend=bottom-right)](https://www.star-history.com/?repos=patoles%2Fagent-flow&type=date&legend=bottom-right)


## Author

Created by [Simon Patole](https://github.com/patoles), for [Antics](https://antics.gg). Also by me: [Ravenry](https://patoles.github.io/ravenry/), one board for all your agent sessions.

Want an MCP server for your product, or Claude Code set up for your team? [Work with me](https://simonpatole.com).

## Privacy & Telemetry

Agent Flow ships **opt-out** anonymous usage telemetry, enabled by default only
in the published `npx agent-flow-app` binary. `pnpm run dev` and the VS Code
extension emit nothing. Only aggregate events are sent — session count,
duration, event count, OS/arch, Agent Flow version, distinct model IDs
observed, which runtimes were watched, and error class names. Prompts, file
paths, tool calls, user info, and environment variables are never sent.

- **Turn off:** `export AGENT_FLOW_TELEMETRY=false` or `export DO_NOT_TRACK=1`
  (disabled installs write zero state to disk — no `~/.agent-flow/` directory)
- **Inspect the payload:** `cat ~/.agent-flow/telemetry/events.jsonl`
- **Full schema + exact fields:** see the v0.8.1 entry in
  [extension/CHANGELOG.md](extension/CHANGELOG.md) or the `serialize()` function
  in [scripts/telemetry.ts](scripts/telemetry.ts)
- **Reset your anonymous identity:** delete `~/.agent-flow/installation-id` —
  a fresh random UUIDv4 will be generated on next run


## License

Apache 2.0 — see [LICENSE](LICENSE) for details.

The name "Agent Flow" and associated logos are trademarks of Simon Patole. See [TRADEMARK.md](TRADEMARK.md) for usage guidelines.
