# OpenCode in VS Code

[![Version](https://img.shields.io/visual-studio-marketplace/v/sahananjana.opencode-for-vs-code?label=Marketplace&color=blue)](https://marketplace.visualstudio.com/items?itemName=sahananjana.opencode-for-vs-code)
[![Installs](https://img.shields.io/visual-studio-marketplace/i/sahananjana.opencode-for-vs-code)](https://marketplace.visualstudio.com/items?itemName=sahananjana.opencode-for-vs-code)
[![Rating](https://img.shields.io/visual-studio-marketplace/stars/sahananjana.opencode-for-vs-code)](https://marketplace.visualstudio.com/items?itemName=sahananjana.opencode-for-vs-code)

A Visual Studio Code extension that embeds the [OpenCode](https://opencode.ai) agent directly into VS Code's right secondary sidebar — styled to match Claude Code, with automatic server start/repair and deep editor integrations.

> **Unofficial project.** Not affiliated with or endorsed by the OpenCode or Anthropic teams. Based on the MIT-licensed [sst/opencode](https://github.com/sst/opencode) VS Code extension.

![OpenCode in VS Code sidebar](images/screenshot.png)

## Features

- **Claude-themed sidebar** — the OpenCode web UI runs inside VS Code's secondary (right) sidebar with a custom `claude` palette, so it feels like a native companion panel.
- **Zero-config connection** — auto-discovers a running OpenCode service, or starts one in the background (`opencode serve --service`) when none is registered. If the CLI itself is missing, it's downloaded and installed automatically the first time you open the sidebar.
- **Always-on server** — while VS Code is open, the extension starts the OpenCode server and checks it every 10 seconds, even with the sidebar closed. If the server stops, it is restarted and the sidebar reconnects. The server is shared with your terminals and other windows, so it keeps running after VS Code closes; `opencode service stop` stops it. If the server cannot start because its port is blocked, for example by a frozen OpenCode process, the sidebar names the process and offers **Use another port**. If you set `serverUrl`, that server is only watched, never started.
- **Quick Launch** — `Ctrl+Esc` (`Cmd+Esc` on macOS) focuses the sidebar instantly.
- **New Session** — `Ctrl+Shift+Esc` (`Cmd+Shift+Esc`) or the `+` title-bar button starts a fresh session.
- **Status bar intelligence** — shows the model of your most recent session (e.g. `✦ OpenCode • anthropic/claude-...`), refreshed from the server while connected.

- **MCP status strip** — a bar right above the chat's text input shows the MCP servers of the session you're in (e.g. **Edge Browser** / Browse) with one-click **Disconnect** / **Connect**, Claude-Code style. It follows the active session and its project's resolved MCP config, hides when the session has none, and steps out of the way while the `/` command menu is open.
- **Model-switch suggestions** — when a turn fails with a provider error (rate limit, quota, sign-in, outage, unavailable model), a slim bar above the composer names the failure (e.g. `Rate limited (HTTP 429) · provider/model`) and offers **Switch model**, which opens the model picker in one click. It hides while the `/` menu is open and clears on the next successful turn or session switch.
- **File references** — `Ctrl+Alt+K` (`Cmd+Option+K`) inserts the active selection as an `@file#37-42` mention into the prompt.
- **Fix with OpenCode** — a lightbulb quick fix on any error/warning diagnostic sends the message and surrounding code straight into the agent prompt.
- **Selection commands** — right-click to *Explain*, *Generate Unit Tests*, or *Review Code* with OpenCode.

## Requirements

- **Nothing to install up front.** If the [OpenCode CLI](https://opencode.ai) isn't already on your PATH, the extension downloads the official standalone build automatically on first use (into `~/.opencode/bin`) and starts the server for you.
- You'll then connect a provider (API key or login) from the sidebar to start chatting.
- VS Code 1.94 or newer.

## Keyboard shortcuts

| Action | Windows / Linux | macOS |
| --- | --- | --- |
| Focus the OpenCode sidebar | `Ctrl+Esc` | `Cmd+Esc` |
| New terminal session | `Ctrl+Shift+Esc` | `Cmd+Shift+Esc` |
| Insert `@file#line` reference | `Ctrl+Alt+K` | `Cmd+Option+K` |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `opencode-for-vs-code.serverUrl` | `""` | URL of an OpenCode server to use. Leave empty to auto-discover, auto-start and keep the local service running. |

## Development

1. Clone the repo and run `npm install`.
2. Press `F5` (Run Extension) to launch a Development Host with the extension loaded.
3. Package a VSIX: `npm run package && npx vsce package`.

## Attribution & license

This project is a fork of the official OpenCode VS Code extension ([sst/opencode](https://github.com/sst/opencode), `sdks/vscode`), extended with a Claude-themed embedded sidebar, a webview bridge for prompt injection, service auto-start with offline recovery, status-bar model reporting, and editor quick fixes.

Licensed under the MIT License — see [LICENSE](LICENSE).