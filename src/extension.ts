// This method is called when your extension is deactivated
export function deactivate() {}

import * as vscode from "vscode"
import { spawn, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmod, copyFile, mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises"
import { createWriteStream } from "node:fs"
import * as http from "node:http"
import { homedir } from "node:os"
import path from "node:path"
import claudeTheme from "./claude-theme.json"

const TERMINAL_NAME = "opencode"
const VIEW_ID = "opencode-for-vs-code.sidebar"
// Local loopback origin that fronts the running OpenCode web UI with the Claude palette.
// The port is fixed so the web UI's localStorage (theme choice, settings) survives restarts.
const ASSETS_PORT = 38917
const PALETTE_ID = "claude"

const PALETTE_SEED_JS = `/* palette-seed.js — seeds the Rune settings theme from ?palette=<id> before the app boots.
 * Only fills the theme when the user has not already stored one, so manual theme picks persist. */
(function () {
  try {
    var palette = new URLSearchParams(location.search).get("palette");
    if (!palette || !/^[A-Za-z0-9_-]{1,128}$/.test(palette)) return;
    var key = "opencode.global.dat:rune.settings";
    var raw = localStorage.getItem(key);
    var settings = {};
    if (raw) {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) settings = parsed;
    }
    if (typeof settings.theme === "string" && settings.theme) return;
    settings.theme = palette;
    localStorage.setItem(key, JSON.stringify(settings));
  } catch (e) {}
})();
`

const BRIDGE_JS = `/* sidebar-bridge.js — lets the VS Code webview drive the web UI without reaching into the canvas.
 *   opencode:new-session  → runs the app's New session shortcut
 *   opencode:insert-text  → focuses the prompt and pastes the text into it
 * Only messages posted by the embedding webview (window.parent) are accepted. */
(function () {
  var PROMPT = 'textarea[aria-label="Prompt"], textarea';
  var mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || "");

  function post(type) {
    try {
      window.parent.postMessage({ source: "opencode-sidebar-bridge", type: type }, "*");
    } catch (e) {}
  }

  function press(key, code, keyCode) {
    var target = document.activeElement || document.body || document.documentElement;
    if (!target || typeof target.dispatchEvent !== "function") return;
    var init = {
      key: key,
      code: code,
      keyCode: keyCode,
      which: keyCode,
      ctrlKey: true,
      metaKey: false,
      bubbles: true,
      cancelable: true,
    };
    target.dispatchEvent(new KeyboardEvent("keydown", init));
    target.dispatchEvent(new KeyboardEvent("keyup", init));
  }

  function focusField() {
    try {
      var field = document.querySelector(PROMPT);
      if (field && typeof field.focus === "function") field.focus();
      return field;
    } catch (e) {
      return null;
    }
  }

  function newSession() {
    try {
      window.focus();
    } catch (e) {}
    // Rune only routes keyboard shortcuts while one of its own elements holds DOM focus.
    focusField();
    var target = document.activeElement || document.body || document.documentElement;
    if (!target || typeof target.dispatchEvent !== "function") return;
    var init = {
      key: "t",
      code: "KeyT",
      keyCode: 84,
      which: 84,
      ctrlKey: !mac,
      metaKey: mac,
      bubbles: true,
      cancelable: true,
    };
    target.dispatchEvent(new KeyboardEvent("keydown", init));
    target.dispatchEvent(new KeyboardEvent("keyup", init));
  }

  function pasteInto(field, text) {
    var data = new DataTransfer();
    data.setData("text/plain", text);
    var event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
    field.dispatchEvent(event);
    return event.defaultPrevented;
  }

  function insertText(text) {
    if (typeof text !== "string" || text === "") return;
    // Rune ignores synthetic keyboard input while its document is unfocused, so claim focus first.
    try {
      window.focus();
    } catch (e) {}
    // Ctrl+L is the app's "focus prompt" shortcut. Once the prompt owns keyboard focus, a paste event
    // on the hidden prompt field is delivered to the app as text.
    focusField();
    press("l", "KeyL", 76);
    setTimeout(function () {
      var field = document.querySelector(PROMPT);
      if (!field || typeof DataTransfer !== "function" || typeof ClipboardEvent !== "function") {
        post("insert-failed");
        return;
      }
      if (pasteInto(field, text)) {
        post("insert-done");
        return;
      }
      // The shortcut did not leave the prompt focused (for example on a screen without a composer);
      // focus the field directly and try once more.
      try {
        field.focus();
      } catch (e) {}
      setTimeout(function () {
        post(pasteInto(field, text) ? "insert-done" : "insert-failed");
      }, 50);
    }, 50);
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var message = event.data;
    if (!message || typeof message !== "object") return;
    if (message.type === "opencode:ping") post("ready");
    else if (message.type === "opencode:new-session") newSession();
    else if (message.type === "opencode:insert-text") insertText(message.text);
  });

  post("ready");
  window.addEventListener("load", function () {
    post("ready");
  });
})();
`

// The in-page companion to the sidebar: draws the MCP status strip directly above the chat's prompt,
// scoped to the session currently open in the sidebar. The server's active session resolves to a
// project directory, and `GET /api/mcp?location[directory]=...` returns that project's resolved MCP
// set (global and project config merged), so each session shows its own servers. Calls reuse the
// app's own pairing session token and go through this extension's asset proxy (same origin), so no
// credentials travel through the webview wrapper.
const MCP_STRIP_JS = `/* mcp-strip.js — session-scoped MCP strip above the composer. */
(function () {
  "use strict";
  var BAR_ID = "ocfc-mcp-strip";
  var POLL_MS = 4000;
  var strip = undefined;
  var servers = [];
  var sessionID = null;
  var directory = null;
  var busy = false;
  var lastJson = "";
  var lastPos = "";

  function cssText() {
    return (
      "#" + BAR_ID + "{position:fixed;z-index:2147483000;display:none;align-items:center;gap:4px;box-sizing:border-box;padding:2px 6px;border-radius:8px;font:11px/16px -apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;white-space:nowrap;overflow-x:auto;scrollbar-width:none;}" +
      "#" + BAR_ID + "::-webkit-scrollbar{display:none}" +
      "#" + BAR_ID + ".dark{background:rgba(24,24,24,0.82);border:1px solid rgba(255,255,255,0.10);color:#ececea;backdrop-filter:blur(8px);}" +
      "#" + BAR_ID + ".light{background:rgba(255,255,255,0.90);border:1px solid rgba(0,0,0,0.12);color:#1f1f1f;backdrop-filter:blur(8px);}" +
      "#" + BAR_ID + " .ocfc-chip{display:inline-flex;align-items:center;gap:5px;padding:1px 3px 1px 7px;border-radius:999px;flex:0 0 auto;border:1px solid rgba(127,127,127,0.28);}" +
      "#" + BAR_ID + " .ocfc-dot{width:7px;height:7px;border-radius:50%;flex:0 0 auto;background:#8a8a8a;}" +
      "#" + BAR_ID + " .ocfc-dot.on{background:#3fa66a;}" +
      "#" + BAR_ID + " .ocfc-dot.warn{background:#d9a13f;}" +
      "#" + BAR_ID + " .ocfc-name{font-weight:600;}" +
      "#" + BAR_ID + " button{border:0;background:none;padding:0 4px;border-radius:6px;font:inherit;color:#d97757;cursor:pointer;}" +
      "#" + BAR_ID + " button:hover{background:rgba(217,119,87,0.16);}" +
      "#" + BAR_ID + " button:disabled{opacity:0.5;cursor:default;}"
    );
  }

  function injectStyle() {
    var head = document.head || document.documentElement;
    if (!head) return false;
    var el = document.createElement("style");
    el.textContent = cssText();
    head.appendChild(el);
    return true;
  }

  // The app stores the pairing session token per server URL; present it as Basic opencode:<token>,
  // which the server accepts everywhere the password works (ServerAuth.authorized falls back to
  // verifySession). Without a token the server is open and no header is needed.
  function sessionToken() {
    try {
      var map = JSON.parse(localStorage.getItem("opencode-rune.signin") || "{}");
      var url = "";
      try {
        url = new URLSearchParams(location.search).get("server") || "";
      } catch (e) {}
      if (url && typeof map[url] === "string") return map[url];
      var keys = Object.keys(map);
      return keys.length === 1 && typeof map[keys[0]] === "string" ? map[keys[0]] : undefined;
    } catch (e) {
      return undefined;
    }
  }

  function authHeaders() {
    var token = sessionToken();
    if (token === undefined) return undefined;
    var value;
    try {
      value = "Basic " + btoa("opencode:" + token);
    } catch (e) {
      return undefined;
    }
    return { authorization: value };
  }

  function api(path, init) {
    var options = init || {};
    var headers = authHeaders();
    if (headers !== undefined) options.headers = headers;
    return fetch(path, options).then(function (response) {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.status === 204 ? null : response.json();
    });
  }

  function locationQuery() {
    return directory ? "?location%5Bdirectory%5D=" + encodeURIComponent(directory) : "";
  }

  function refreshSession() {
    return api("/api/session/active").then(function (parsed) {
      var data = parsed && parsed.data;
      var sid = data && typeof data === "object" ? Object.keys(data)[0] : undefined;
      if (typeof sid !== "string" || sid === "") {
        sessionID = null;
        directory = null;
        return null;
      }
      if (sid === sessionID && directory !== null) return directory;
      sessionID = sid;
      return api("/api/session/" + encodeURIComponent(sid)).then(function (detail) {
        var loc = detail && detail.data && detail.data.location;
        directory = loc && typeof loc.directory === "string" ? loc.directory : null;
        return directory;
      });
    });
  }

  function refreshMcp() {
    return api("/api/mcp" + locationQuery()).then(function (parsed) {
      var list = parsed && Array.isArray(parsed.data) ? parsed.data : [];
      servers = list
        .filter(function (entry) {
          return entry && typeof entry.name === "string" && entry.name !== "";
        })
        .map(function (entry) {
          var status = entry.status && typeof entry.status.status === "string" ? entry.status.status : "unknown";
          return { name: entry.name, status: status };
        });
      lastJson = "";
    });
  }

  function poll() {
    refreshSession()
      .then(function () {
        return refreshMcp();
      })
      .catch(function () {
        // Transient failures (pairing still in flight, server restarting) keep the last state;
        // the next tick retries.
      });
  }

  function chip(server) {
    var connected = server.status === "connected";
    var isBrowse = server.name === "browse";
    var el = document.createElement("span");
    el.className = "ocfc-chip";
    var dot = document.createElement("span");
    dot.className = "ocfc-dot" + (connected ? " on" : server.status === "pending" || server.status === "needs_auth" ? " warn" : "");
    var name = document.createElement("span");
    name.className = "ocfc-name";
    name.textContent = isBrowse ? "Edge Browser" : server.name;
    var button = document.createElement("button");
    button.textContent = connected ? "Disconnect" : "Connect";
    button.title = (isBrowse ? "Edge Browser" : server.name) + " · " + server.status;
    button.addEventListener("click", function (event) {
      event.stopPropagation();
      event.preventDefault();
      act(server, connected ? "disconnect" : "connect", button);
    });
    el.appendChild(dot);
    el.appendChild(name);
    el.appendChild(button);
    return el;
  }

  function act(server, action, button) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    var label = button.textContent;
    api("/api/experimental/mcp/" + encodeURIComponent(server.name) + "/" + action + locationQuery(), {
      method: "POST",
    })
      .then(function () {
        return refreshMcp();
      })
      .catch(function () {
        button.textContent = "failed";
        setTimeout(function () {
          button.textContent = label;
        }, 2000);
      })
      .then(function () {
        busy = false;
        button.disabled = false;
      });
  }

  function ensureBar() {
    if (strip !== undefined && strip.isConnected) return strip;
    if (strip === undefined && !injectStyle()) return undefined;
    if (strip === undefined) {
      strip = document.createElement("div");
      strip.id = BAR_ID;
    }
    document.body.appendChild(strip);
    return strip;
  }

  function schemeClass() {
    var scheme = document.documentElement ? document.documentElement.getAttribute("data-scheme") : null;
    return scheme === "light" ? "light" : "dark";
  }

  // The composer is absolutely positioned by the app and grows while typing, so the bar follows it
  // every frame, writing styles only when something actually moved.
  function frame() {
    try {
      tick();
    } catch (e) {}
    requestAnimationFrame(frame);
  }

  function tick() {
    var composer = document.getElementById("composer");
    var bar = ensureBar();
    if (bar === undefined) return;
    var rect = composer !== null ? composer.getBoundingClientRect() : null;
    var textarea = composer ? composer.querySelector("textarea") : null;
    var isSlashCommand = textarea && textarea.value && textarea.value.trimLeft().startsWith("/");
    var overlap = false;
    if (!isSlashCommand && rect) {
      var stripTop = rect.top - 28;
      var pops = document.querySelectorAll(".autocomplete, .suggestions, [role=listbox], .dropdown-menu");
      for (var p = 0; p < pops.length; p++) {
        var pr = pops[p].getBoundingClientRect();
        if (pr.width > 0 && pr.height > 0 && pr.bottom > stripTop && pr.top < rect.bottom) { overlap = true; break; }
      }
    }
    if (composer === null || rect === null || sessionID === null || servers.length === 0 || isSlashCommand || overlap) {
      if (bar.style.display !== "none") bar.style.display = "none";
      return;
    }
    if (rect.width < 10 || rect.height < 10 || rect.bottom < 0 || rect.top > window.innerHeight) {
      if (bar.style.display !== "none") bar.style.display = "none";
      return;
    }
    var height = 24;
    var top = Math.max(rect.top - height - 4, 2);
    var key = Math.round(rect.left) + ":" + Math.round(top) + ":" + Math.round(rect.width) + ":" + schemeClass();
    if (key !== lastPos) {
      lastPos = key;
      bar.className = schemeClass();
      bar.style.left = Math.round(rect.left) + "px";
      bar.style.top = Math.round(top) + "px";
      bar.style.width = Math.round(rect.width) + "px";
    }
    var json = JSON.stringify(servers);
    if (json !== lastJson) {
      lastJson = json;
      bar.replaceChildren();
      for (var i = 0; i < servers.length; i++) bar.appendChild(chip(servers[i]));
    }
    if (bar.style.display !== "flex") bar.style.display = "flex";
  }

  requestAnimationFrame(frame);
  poll();
  setInterval(poll, POLL_MS);
})();
`

type Server = {
  url: string
  password?: string
}

type BridgeRequest = { type: "opencode:new-session" } | { type: "opencode:insert-text"; text: string }

type Registration = {
  url?: string
  password?: string
}

export function activate(context: vscode.ExtensionContext) {
  const openNewTerminalDisposable = vscode.commands.registerCommand("opencode-for-vs-code.openNewTerminal", async () => {
    await openTerminal()
  })

  const openTerminalDisposable = vscode.commands.registerCommand("opencode-for-vs-code.openTerminal", async () => {
    // An opencode terminal already exists => focus it
    const existingTerminal = vscode.window.terminals.find((t) => t.name === TERMINAL_NAME)
    if (existingTerminal) {
      existingTerminal.show()
      return
    }

    await openTerminal()
  })

  const addFilepathDisposable = vscode.commands.registerCommand("opencode-for-vs-code.addFilepathToTerminal", async () => {
    const fileRef = getActiveFile()
    if (!fileRef) {
      return
    }

    // Someone working in the OpenCode terminal keeps feeding that terminal; everywhere else the
    // reference goes into the sidebar prompt (opening the sidebar if needed).
    const terminal = vscode.window.activeTerminal
    if (terminal?.name === TERMINAL_NAME && !sidebar.visible) {
      terminal.sendText(fileRef, false)
      terminal.show()
      return
    }

    await sidebar.insertText(`${fileRef} `)
  })

  const explainDisposable = vscode.commands.registerCommand("opencode-for-vs-code.explain", async () => {
    const fileRef = getActiveFile()
    const selectionText = getSelectedText()
    const prompt = selectionText ? `Please explain this code (${fileRef || 'selected code'}):\n\n\`\`\`\n${selectionText}\n\`\`\`` : `Please explain ${fileRef || 'the active file'}.`
    await sidebar.insertText(prompt)
  })

  const unitTestDisposable = vscode.commands.registerCommand("opencode-for-vs-code.unitTest", async () => {
    const fileRef = getActiveFile()
    const selectionText = getSelectedText()
    const prompt = selectionText ? `Generate comprehensive unit tests for this code (${fileRef || 'selected code'}):\n\n\`\`\`\n${selectionText}\n\`\`\`` : `Generate unit tests for ${fileRef || 'the active file'}.`
    await sidebar.insertText(prompt)
  })

  const reviewDisposable = vscode.commands.registerCommand("opencode-for-vs-code.review", async () => {
    const fileRef = getActiveFile()
    const selectionText = getSelectedText()
    const prompt = selectionText ? `Review this code for security, performance, and correctness (${fileRef || 'selected code'}):\n\n\`\`\`\n${selectionText}\n\`\`\`` : `Review ${fileRef || 'the active file'} for security, performance, and correctness.`
    await sidebar.insertText(prompt)
  })

  const sidebar = new SidebarProvider(context)

  const openSidebarDisposable = vscode.commands.registerCommand("opencode-for-vs-code.openSidebar", () => {
    void vscode.commands.executeCommand(`${VIEW_ID}.focus`)
  })

  const newSessionDisposable = vscode.commands.registerCommand("opencode-for-vs-code.newSession", () => sidebar.newSession())

  const refreshSidebarDisposable = vscode.commands.registerCommand("opencode-for-vs-code.refreshSidebar", () => sidebar.refresh())

  const openInBrowserDisposable = vscode.commands.registerCommand("opencode-for-vs-code.openInBrowser", () => sidebar.openInBrowser())

  const installCliDisposable = vscode.commands.registerCommand("opencode-for-vs-code.installCli", () => sidebar.installNow())

  const configDisposable = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration("opencode-for-vs-code.serverUrl")) void sidebar.refresh()
  })

  // Lightbulb action: hand a diagnostic (plus surrounding code) to the sidebar prompt.
  const fixErrorDisposable = vscode.commands.registerCommand("opencode-for-vs-code.fixError", async (uri: vscode.Uri, diagnostic: vscode.Diagnostic) => {
    const document = await vscode.workspace.openTextDocument(uri)
    const startLine = Math.max(0, diagnostic.range.start.line - 2)
    const endLine = Math.min(document.lineCount - 1, diagnostic.range.end.line + 2)
    const snippet = document
      .lineAt(startLine)
      .text.concat(...Array.from({ length: endLine - startLine }, (_, i) => `\n${document.lineAt(startLine + i + 1).text}`))
    const relativePath = vscode.workspace.asRelativePath(uri)
    const severity = diagnostic.severity === vscode.DiagnosticSeverity.Error ? "error" : "warning"
    const prompt =
      `Fix this ${severity} in ${relativePath} at line ${diagnostic.range.start.line + 1}:\n\n` +
      `${diagnostic.message}\n\nCode:\n\n\`\`\`\n${snippet}\n\`\`\`\n\nPlease fix it.`
    await sidebar.insertText(`${prompt} `)
  })

  const codeActionDisposable = vscode.languages.registerCodeActionsProvider(
    { scheme: "file" },
    new FixWithOpenCodeProvider(),
    { providedCodeActionKinds: FixWithOpenCodeProvider.providedCodeActionKinds },
  )

  context.subscriptions.push(
    openNewTerminalDisposable,
    openTerminalDisposable,
    addFilepathDisposable,
    vscode.window.registerWebviewViewProvider(VIEW_ID, sidebar, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    openSidebarDisposable,
    newSessionDisposable,
    refreshSidebarDisposable,
    openInBrowserDisposable,
    installCliDisposable,
    explainDisposable,
    unitTestDisposable,
    reviewDisposable,
    fixErrorDisposable,
    codeActionDisposable,
    configDisposable,
  )

  async function openTerminal() {
    // Create a new terminal in split screen
    const terminal = vscode.window.createTerminal({
      name: TERMINAL_NAME,
      iconPath: {
        light: vscode.Uri.file(context.asAbsolutePath("images/button-dark.svg")),
        dark: vscode.Uri.file(context.asAbsolutePath("images/button-light.svg")),
      },
      location: {
        viewColumn: vscode.ViewColumn.Beside,
        preserveFocus: false,
      },
      env: {
        OPENCODE_CALLER: "vscode",
      },
    })

    terminal.show()
    terminal.sendText("opencode")
  }

  function getActiveFile() {
    const activeEditor = vscode.window.activeTextEditor
    if (!activeEditor) {
      return
    }

    const document = activeEditor.document
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri)
    if (!workspaceFolder) {
      return
    }

    // Get the relative path from workspace root
    const relativePath = vscode.workspace.asRelativePath(document.uri)
    let filepathWithAt = `@${relativePath}`

    // Check if there's a selection and add line numbers
    const selection = activeEditor.selection
    if (!selection.isEmpty) {
      // Convert to 1-based line numbers
      const startLine = selection.start.line + 1
      // A selection ending at the start of a line doesn't include that line.
      const endLine =
        selection.end.character === 0 && selection.end.line > selection.start.line
          ? selection.end.line
          : selection.end.line + 1

      if (startLine === endLine) {
        // Single line selection
        filepathWithAt += `#${startLine}`
      } else {
        // Multi-line selection
        filepathWithAt += `#${startLine}-${endLine}`
      }
    }

    return filepathWithAt
  }

  function getSelectedText() {
    const activeEditor = vscode.window.activeTextEditor
    if (!activeEditor || activeEditor.selection.isEmpty) {
      return
    }
    return activeEditor.document.getText(activeEditor.selection)
  }
}

// Offers "Fix with OpenCode" as a quick fix on every diagnostic, handing the error plus
// surrounding code to the sidebar prompt.
class FixWithOpenCodeProvider implements vscode.CodeActionProvider {
  static readonly providedCodeActionKinds = [vscode.CodeActionKind.QuickFix]

  provideCodeActions(
    _document: vscode.TextDocument,
    _range: vscode.Range,
    context: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = []
    for (const diagnostic of context.diagnostics) {
      if (
        diagnostic.severity !== vscode.DiagnosticSeverity.Error &&
        diagnostic.severity !== vscode.DiagnosticSeverity.Warning
      ) {
        continue
      }
      const action = new vscode.CodeAction("Fix with OpenCode", vscode.CodeActionKind.QuickFix)
      action.command = {
        command: "opencode-for-vs-code.fixError",
        title: "Fix with OpenCode",
        arguments: [_document.uri, diagnostic],
      }
      actions.push(action)
    }
    return actions
  }
}

// Serves the running server's web UI from a loopback origin we control, patching only:
//   - `/`            → injects palette-seed.js, sidebar-bridge.js and mcp-strip.js so new sessions
//                       default to the Claude palette and the session-scoped MCP strip rides above
//                       the composer
//   - `/themes.json` → adds the "claude" theme (unshipped in the installed CLI's catalog)
//   - `/api/*`       → proxied with all methods and headers, so the in-page strip can read MCP
//                       status and toggle connections with the app's own session token
// Everything else is streamed from the upstream server, so the sidebar always matches its version.
export class LocalAssetsServer {
  private server: http.Server | undefined
  private origin: string | undefined
  private starting: Promise<string> | undefined
  private upstream: string | undefined
  private pageCache: { body: string; csp?: string } | undefined
  private catalogCache: string | undefined

  async attach(upstream: string): Promise<string> {
    if (this.upstream !== upstream) {
      this.upstream = upstream
      this.pageCache = undefined
      this.catalogCache = undefined
    }
    this.pageCache = undefined
    this.catalogCache = undefined
    return this.start()
  }

  dispose() {
    this.server?.close()
    this.server = undefined
    this.origin = undefined
  }

  private async start(): Promise<string> {
    if (this.origin !== undefined) return this.origin
    if (this.starting !== undefined) return this.starting
    this.starting = this.listen()
    try {
      this.origin = await this.starting
      return this.origin
    } finally {
      this.starting = undefined
    }
  }

  private async listen(): Promise<string> {
    const server = http.createServer((req, res) => void this.handle(req, res))
    const listen = (port: number) =>
      new Promise<number>((resolve, reject) => {
        const onError = (error: Error) => reject(error)
        server.once("error", onError)
        server.listen(port, "127.0.0.1", () => {
          server.off("error", onError)
          const address = server.address()
          resolve(typeof address === "object" && address !== null ? address.port : port)
        })
      })
    let port: number
    try {
      port = await listen(ASSETS_PORT)
    } catch {
      port = await listen(0)
    }
    this.server = server
    return `http://127.0.0.1:${port}`
  }

  private upstreamUrl(): string {
    if (this.upstream === undefined) throw new Error("no OpenCode server configured")
    return this.upstream
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const method = req.method ?? "GET"
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname
    // Static routes are read-only; API routes pass through with any method so the in-page strip can
    // POST connect/disconnect calls.
    const isApi = pathname === "/api" || pathname.startsWith("/api/")
    if (method !== "GET" && method !== "HEAD" && !isApi) {
      res.writeHead(405, { allow: "GET, HEAD" }).end()
      return
    }
    try {
      if (pathname === "/palette-seed.js") {
        return send(res, method, 200, "text/javascript; charset=utf-8", PALETTE_SEED_JS, { "cache-control": "no-store" })
      }
      if (pathname === "/sidebar-bridge.js") {
        return send(res, method, 200, "text/javascript; charset=utf-8", BRIDGE_JS, { "cache-control": "no-store" })
      }
      if (pathname === "/mcp-strip.js") {
        return send(res, method, 200, "text/javascript; charset=utf-8", MCP_STRIP_JS, { "cache-control": "no-store" })
      }
      if (pathname === "/themes.json") {
        return send(res, method, 200, "application/json; charset=utf-8", await this.catalog(), {
          "cache-control": "no-store",
        })
      }
      if (pathname === "/" || pathname === "/index.html") {
        const page = await this.page()
        return send(res, method, 200, "text/html; charset=utf-8", page.body, {
          "cache-control": "no-store",
          ...(page.csp === undefined ? {} : { "content-security-policy": page.csp }),
        })
      }
      this.proxy(req, res, method)
    } catch (error) {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8" })
      res.end(`OpenCode assets unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async page(): Promise<{ body: string; csp?: string }> {
    if (this.pageCache !== undefined) return this.pageCache
    const response = await fetch(new URL("/", this.upstreamUrl()), { signal: AbortSignal.timeout(5000) })
    if (!response.ok) throw new Error(`web UI responded ${response.status}`)
    const html = await response.text()
    const tag =
      '<script src="palette-seed.js"></script><script src="sidebar-bridge.js"></script><script src="mcp-strip.js"></script>'
    const boot = /<script\b[^>]*\bsrc="boot\.js[^"]*"[^>]*>/
    const body = boot.test(html) ? html.replace(boot, (match) => `${tag}${match}`) : html.replace(/<\/head>/i, `${tag}</head>`)
    const csp = response.headers.get("content-security-policy") ?? undefined
    this.pageCache = { body, ...(csp === undefined ? {} : { csp }) }
    return this.pageCache
  }

  private async catalog(): Promise<string> {
    if (this.catalogCache !== undefined) return this.catalogCache
    const response = await fetch(new URL("/themes.json", this.upstreamUrl()), { signal: AbortSignal.timeout(5000) })
    if (!response.ok) throw new Error(`themes.json responded ${response.status}`)
    const parsed: unknown = await response.json()
    if (!Array.isArray(parsed)) throw new Error("themes.json is not an array")
    const themes = parsed as { id?: unknown }[]
    if (!themes.some((theme) => theme?.id === claudeTheme.id)) {
      const after = themes.findIndex((theme) => theme?.id === "catppuccin-macchiato")
      const before = themes.findIndex((theme) => theme?.id === "cobalt2")
      const index = after >= 0 ? after + 1 : before >= 0 ? before : themes.length
      themes.splice(index, 0, claudeTheme)
    }
    this.catalogCache = JSON.stringify(themes)
    return this.catalogCache
  }

  private proxy(req: http.IncomingMessage, res: http.ServerResponse, method: string) {
    const upstream = new URL(this.upstreamUrl())
    const headers: http.OutgoingHttpHeaders = { ...req.headers, host: upstream.host }
    const request = http.request(
      {
        hostname: upstream.hostname,
        port: upstream.port || (upstream.protocol === "https:" ? 443 : 80),
        method,
        path: req.url ?? "/",
        headers,
      },
      (response) => {
        const responseHeaders = { ...response.headers }
        delete responseHeaders.connection
        delete responseHeaders["keep-alive"]
        delete responseHeaders["transfer-encoding"]
        res.writeHead(response.statusCode ?? 502, responseHeaders)
        response.pipe(res)
      },
    )
    request.on("error", (error) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8" })
      res.end(`OpenCode server unavailable: ${error.message}`)
    })
    if (method === "GET" || method === "HEAD") request.end()
    else req.pipe(request)
  }
}

function send(
  res: http.ServerResponse,
  method: string,
  status: number,
  contentType: string,
  body: string,
  headers: http.OutgoingHttpHeaders = {},
) {
  const payload = Buffer.from(body, "utf8")
  res.writeHead(status, {
    ...headers,
    "content-type": contentType,
    "content-length": payload.length,
  })
  res.end(method === "HEAD" ? undefined : payload)
}

class SidebarProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined
  private readonly status: vscode.StatusBarItem
  private readonly assets = new LocalAssetsServer()
  private starting: Promise<Server | undefined> | undefined
  private generation = 0
  private offline = false
  private retryDelay = 3000
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private bridgeReady = false
  private readonly bridgeWaiters = new Set<() => void>()
  private modelTimer: ReturnType<typeof setInterval> | undefined
  private modelLabel: string | undefined
  private installTried = false
  private installing: Promise<string | undefined> | undefined
  private cliMissing = false

  constructor(private readonly context: vscode.ExtensionContext) {
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
    this.status.command = "opencode-for-vs-code.openSidebar"
    this.status.show()
    this.setStatus("connecting")
    context.subscriptions.push(this.status, { dispose: () => this.assets.dispose() })
  }

  get visible() {
    return this.view?.visible ?? false
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view
    this.bridgeReady = false
    this.offline = false
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.context.extensionUri],
    }
    view.onDidDispose(() => {
      if (this.view === view) this.view = undefined
      this.clearRetry()
      this.stopModelPolling()
    })
    view.onDidChangeVisibility(() => {
      if (view.visible && this.offline) void this.refresh()
    })
    view.webview.onDidReceiveMessage((message) => this.onMessage(message))
    void this.refresh()
  }

  async refresh() {
    const view = this.view
    if (view === undefined) return
    const generation = ++this.generation
    this.clearRetry()
    this.retryDelay = 3000
    this.bridgeReady = false
    this.offline = false
    this.cliMissing = false
    this.setStatus("connecting")
    let server = await discoverServer()
    if (generation !== this.generation) return
    if (server === undefined && configuredServerUrl() === undefined) {
      this.setStatus("starting")
      this.starting ??= this.startAndDiscover().finally(() => {
        this.starting = undefined
      })
      server = await this.starting
    }
    if (this.view !== view || generation !== this.generation) return
    if (server === undefined) {
      this.offline = true
      this.setStatus("offline")
      this.stopModelPolling()
      view.webview.html = offlineHtml(randomNonce(), this.cliMissing)
      this.scheduleRetry(view)
      return
    }
    this.setStatus("online", server.url)
    this.startModelPolling(server)
    const local = await this.assets.attach(server.url)
    if (this.view !== view || generation !== this.generation) return
    const url = await frameUrl(local, server)
    if (this.view !== view || generation !== this.generation) return
    view.webview.html = webviewHtml(url, local)
  }

  // First run on a machine with no OpenCode at all: resolve the CLI (PATH first, then the copy this
  // extension manages), and when nothing exists, download the official standalone build once.
  private async startAndDiscover(): Promise<Server | undefined> {
    let cli = await resolveCli()
    if (cli === undefined && !this.installTried) {
      this.installTried = true
      cli = await this.installWithProgress()
    }
    if (cli === undefined) {
      this.cliMissing = true
      return undefined
    }
    if (!(await launchService(cli))) return undefined
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const server = await discoverServer()
      if (server !== undefined) return server
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
    return undefined
  }

  private installWithProgress(): Promise<string | undefined> {
    if (this.installing !== undefined) return this.installing
    const task = (async () => {
      try {
        const installed = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "Installing OpenCode CLI…", cancellable: false },
          async (progress) => {
            try {
              const result = await installCli(this.context, (message) => progress.report({ message }))
              if (result !== undefined) {
                void vscode.window.showInformationMessage(
                  "OpenCode CLI installed — connect a provider in the sidebar to finish setup.",
                )
              }
              return result
            } catch (error) {
              void vscode.window.showErrorMessage(
                `OpenCode CLI install failed: ${error instanceof Error ? error.message : String(error)}`,
              )
              return undefined
            }
          },
        )
        return installed
      } finally {
        this.installing = undefined
      }
    })()
    this.installing = task
    return task
  }

  // Manual trigger: the offline panel's Install button and the "Install OpenCode CLI" command.
  async installNow() {
    this.installTried = true
    await this.installWithProgress()
    await this.refresh()
  }

  async openInBrowser() {
    const server = await discoverServer()
    if (server === undefined) {
      void vscode.window.showWarningMessage("OpenCode: no running server found.")
      return
    }
    const local = await this.assets.attach(server.url)
    void vscode.env.openExternal(vscode.Uri.parse(await frameUrl(local, server)))
  }

  async insertText(text: string) {
    const sent = await this.sendToFrame({ type: "opencode:insert-text", text })
    if (!sent) void vscode.window.showWarningMessage("OpenCode: the sidebar is not connected.")
  }

  async newSession() {
    const sent = await this.sendToFrame({ type: "opencode:new-session" })
    if (!sent) void vscode.window.showWarningMessage("OpenCode: the sidebar is not connected.")
  }

  // Prompt actions live inside the cross-origin web UI frame, so commands are relayed through the
  // webview wrapper script once the bridge injected into the frame has announced itself.
  private async sendToFrame(request: BridgeRequest) {
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`)
    if (this.offline) {
      void this.refresh()
      return false
    }
    const ready = await this.waitForBridge(20_000)
    const view = this.view
    if (!ready || view === undefined || this.offline) return false
    return view.webview.postMessage({ source: "opencode-host", ...request })
  }

  private waitForBridge(timeoutMs: number) {
    if (this.view !== undefined && this.bridgeReady) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout>
      const waiter = () => {
        clearTimeout(timer)
        resolve(true)
      }
      this.bridgeWaiters.add(waiter)
      timer = setTimeout(() => {
        this.bridgeWaiters.delete(waiter)
        resolve(false)
      }, timeoutMs)
    })
  }

  private markBridgeReady() {
    this.bridgeReady = true
    for (const waiter of this.bridgeWaiters) waiter()
    this.bridgeWaiters.clear()
  }

  // The Rune UI renders to a WASM canvas (no DOM to observe), so session state is read from the
  // server instead: the most recently updated session carries the model the user is working with.
  private startModelPolling(server: Server) {
    this.stopModelPolling()
    const poll = async () => {
      try {
        const response = await fetch(new URL("/api/session", server.url), {
          headers: server.password === undefined ? undefined : { authorization: authorization(server.password) },
          signal: AbortSignal.timeout(5000),
        })
        if (!response.ok) return
        const parsed = (await response.json()) as { data?: { model?: { providerID?: string; id?: string } }[] }
        const latest = parsed.data?.[0]
        const model = latest?.model
        if (model?.id) {
          this.modelLabel = `${model.providerID ? `${model.providerID}/` : ""}${model.id}`
          this.setStatus("online", server.url)
        }
      } catch {
        // Transient failures keep the previous label; the next tick retries.
      }
    }
    void poll()
    this.modelTimer = setInterval(() => void poll(), 15_000)
  }

  private stopModelPolling() {
    if (this.modelTimer === undefined) return
    clearInterval(this.modelTimer)
    this.modelTimer = undefined
    this.modelLabel = undefined
  }

  private onMessage(message: unknown) {
    if (typeof message !== "object" || message === null) return
    const type = (message as { type?: unknown }).type
    if (type === "bridge-ready") this.markBridgeReady()
    if (type === "retry") void this.refresh()
    if (type === "install") void this.installNow()
    if (type === "docs") void vscode.env.openExternal(vscode.Uri.parse("https://opencode.ai/docs"))
    if (type === "terminal") void vscode.commands.executeCommand("opencode-for-vs-code.openTerminal")
  }

  private clearRetry() {
    if (this.retryTimer === undefined) return
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
  }

  // While offline the page quietly re-checks server registrations with backoff. Starting the CLI is
  // left to the Retry button (or reopening the sidebar) so a missing binary is not spawned in a loop.
  private scheduleRetry(view: vscode.WebviewView) {
    this.clearRetry()
    const delay = this.retryDelay
    this.retryDelay = Math.min(this.retryDelay * 2, 15_000)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      void this.retry(view)
    }, delay)
  }

  private async retry(view: vscode.WebviewView) {
    if (this.view !== view || !this.offline) return
    const server = await discoverServer()
    if (this.view !== view) return
    if (server !== undefined) {
      void this.refresh()
      return
    }
    if (this.offline) this.scheduleRetry(view)
  }

  private setStatus(state: "connecting" | "starting" | "online" | "offline", url?: string) {
    if (state === "connecting") {
      this.status.text = "$(loading~spin) OpenCode"
      this.status.tooltip = "OpenCode — connecting…"
      this.status.backgroundColor = undefined
    }
    if (state === "starting") {
      this.status.text = "$(loading~spin) OpenCode starting…"
      this.status.tooltip = "OpenCode — starting the local server…"
      this.status.backgroundColor = undefined
    }
    if (state === "online") {
      this.status.text = this.modelLabel === undefined ? "$(sparkle) OpenCode" : `$(sparkle) OpenCode • ${this.modelLabel}`
      this.status.tooltip = `OpenCode — connected to ${url}`
      this.status.backgroundColor = undefined
    }
    if (state === "offline") {
      this.status.text = "$(sparkle) OpenCode: Offline"
      this.status.tooltip = "OpenCode — no running server found. Click to open the sidebar."
      this.status.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground")
    }
  }
}

function randomNonce() {
  return randomBytes(16).toString("base64")
}

function authorization(password: string) {
  return `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
}

function stateDirectory() {
  return path.join(process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"), "opencode")
}

// The client discovers a running server through its registration file (service.json, or service-<channel>.json).
async function registrations(): Promise<Registration[]> {
  const dir = stateDirectory()
  const names = await readdir(dir).catch(() => [] as string[])
  const entries = await Promise.all(
    names
      .filter((name) => /^service(?:-[^.]+)?\.json$/.test(name))
      .map(async (name) => {
        const file = path.join(dir, name)
        const stats = await stat(file).catch(() => undefined)
        return { name, mtime: stats?.mtimeMs ?? 0, registration: await readRegistration(file) }
      }),
  )
  return entries
    .filter((entry): entry is typeof entry & { registration: Registration } => entry.registration !== undefined)
    .sort((a, b) => (a.name === "service.json" ? -1 : b.name === "service.json" ? 1 : b.mtime - a.mtime))
    .map((entry) => entry.registration)
}

async function readRegistration(file: string): Promise<Registration | undefined> {
  const raw = await readFile(file, "utf8").catch(() => undefined)
  if (raw === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null) return undefined
    const { url, password } = parsed as { url?: unknown; password?: unknown }
    if (typeof url !== "string") return undefined
    return { url, ...(typeof password === "string" ? { password } : {}) }
  } catch {
    return undefined
  }
}

function validServerUrl(input: string | undefined): string | undefined {
  if (input === undefined || input.trim() === "") return undefined
  try {
    const url = new URL(input.trim())
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
    return url.origin
  } catch {
    return undefined
  }
}

async function probe(url: string, password?: string): Promise<boolean> {
  const headers = password === undefined ? undefined : { authorization: authorization(password) }
  const response = await fetch(new URL("/api/info", url), {
    headers,
    signal: AbortSignal.timeout(1500),
  }).catch(() => undefined)
  if (response === undefined) return false
  if (response.ok) return true
  // A password-protected server answers 401 without credentials; it is still reachable.
  return password === undefined && (response.status === 401 || response.status === 403)
}

function configuredServerUrl(): string | undefined {
  return validServerUrl(vscode.workspace.getConfiguration("opencode-for-vs-code").get<string>("serverUrl"))
}

// Ask the OpenCode CLI to join or start the shared background service (`opencode serve --service`).
// A contender that finds a healthy service exits right away; otherwise it registers `service.json`.
function launchService(cli: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(cli, ["serve", "--service"], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      shell: process.platform === "win32",
      env: { ...process.env, OPENCODE_CALLER: "vscode" },
    })
    child.once("error", () => resolve(false))
    child.once("spawn", () => {
      child.unref()
      resolve(true)
    })
  })
}

// ---- First-run CLI bootstrap -------------------------------------------------
// A brand-new user has no `opencode` binary. Rather than dead-ending on the offline page, the
// extension downloads the official standalone build into ~/.opencode/bin (the same location the
// curl installer uses) and starts the server from there. An existing CLI on PATH always wins.

const CLI_DIR = path.join(homedir(), ".opencode", "bin")

function cliBinaryName() {
  return process.platform === "win32" ? "opencode.exe" : "opencode"
}

function managedCliPath() {
  return path.join(CLI_DIR, cliBinaryName())
}

async function resolveCli(): Promise<string | undefined> {
  const fromPath = await findOnPath("opencode")
  if (fromPath !== undefined) return fromPath
  const managed = managedCliPath()
  if ((await stat(managed).catch(() => undefined)) !== undefined) return managed
  return undefined
}

function findOnPath(name: string): Promise<string | undefined> {
  const tool = process.platform === "win32" ? "where.exe" : "which"
  return new Promise((resolve) => {
    const child = spawn(tool, [name], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
    let output = ""
    child.stdout?.on("data", (chunk) => {
      output += String(chunk)
    })
    child.once("error", () => resolve(undefined))
    child.once("close", (code) => {
      const first = output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line !== "")
      resolve(code === 0 && first !== undefined ? first : undefined)
    })
  })
}

function cliDownloadUrl(): string | undefined {
  const base = "https://opencode.ai/update/api/latest/cli/opencode/"
  const arch = process.arch === "arm64" ? "arm64" : "x64"
  if (process.platform === "darwin") return `${base}opencode-darwin-${arch}.zip`
  if (process.platform === "win32") return `${base}opencode-windows-${arch}.zip`
  if (process.platform === "linux") {
    const report = process.report.getReport() as { header?: { glibcVersionRuntime?: string } }
    const musl = report.header?.glibcVersionRuntime === undefined
    return `${base}opencode-linux-${arch}${musl ? "-musl" : ""}.tar.gz`
  }
  return undefined
}

async function downloadCli(url: string, destination: string, report: (message: string) => void) {
  const response = await fetch(url)
  if (!response.ok || response.body === null) throw new Error(`download failed (HTTP ${response.status})`)
  const total = Number(response.headers.get("content-length") ?? "0")
  const file = createWriteStream(destination)
  const reader = response.body.getReader()
  let received = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    received += value.byteLength
    const percent = total > 0 ? ` ${Math.round((received / total) * 100)}%` : ""
    report(`Downloading${percent}`)
    if (!file.write(Buffer.from(value))) await new Promise((resolve) => file.once("drain", () => resolve(undefined)))
  }
  await new Promise<void>((resolve, reject) => {
    file.once("error", reject)
    file.end(() => resolve())
  })
}

async function extractCli(archive: string, destination: string) {
  await mkdir(destination, { recursive: true })
  // Windows and macOS ship bsdtar, which reads zip natively; Linux archives are tar.gz for GNU tar.
  const args = archive.endsWith(".zip") ? ["-xf", archive, "-C", destination] : ["-xzf", archive, "-C", destination]
  await new Promise<void>((resolve, reject) => {
    const child = spawn("tar", args, { windowsHide: true, stdio: "ignore" })
    child.once("error", reject)
    child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`tar exited with code ${code}`))))
  })
}

async function findBinary(root: string): Promise<string | undefined> {
  const name = cliBinaryName()
  const stack: Array<[string, number]> = [[root, 0]]
  while (stack.length > 0) {
    const [dir, depth] = stack.pop() as [string, number]
    if (depth > 3) continue
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.isFile() && entry.name === name) return path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push([path.join(dir, entry.name), depth + 1])
    }
  }
  return undefined
}

async function installCli(context: vscode.ExtensionContext, report: (message: string) => void): Promise<string | undefined> {
  const url = cliDownloadUrl()
  if (url === undefined) return undefined
  // globalStorageUri is not created until an extension writes through it; make sure it exists.
  await mkdir(context.globalStorageUri.fsPath, { recursive: true })
  const archive = path.join(context.globalStorageUri.fsPath, `opencode-cli-${Date.now()}${url.endsWith(".zip") ? ".zip" : ".tar.gz"}`)
  const staging = `${archive}-staging`
  try {
    await downloadCli(url, archive, report)
    report("Extracting…")
    await extractCli(archive, staging)
    const found = await findBinary(staging)
    if (found === undefined) throw new Error("archive does not contain the opencode binary")
    await mkdir(CLI_DIR, { recursive: true })
    const target = managedCliPath()
    try {
      await rename(found, target)
    } catch {
      // Cross-device fallback (temp dir on a different volume than the home directory).
      await copyFile(found, target)
    }
    if (process.platform !== "win32") await chmod(target, 0o755)
    report("Verifying…")
    const version = await runCapture(target, ["--version"])
    if (version === undefined) throw new Error("installed binary failed to run --version")
    return target
  } finally {
    await rm(archive, { force: true }).catch(() => undefined)
    await rm(staging, { recursive: true, force: true }).catch(() => undefined)
  }
}

function runCapture(file: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(file, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      shell: process.platform === "win32",
    })
    let output = ""
    child.stdout?.on("data", (chunk) => {
      output += String(chunk)
    })
    child.once("error", () => resolve(undefined))
    const timer = setTimeout(() => {
      child.kill()
      resolve(undefined)
    }, 20_000)
    child.once("close", (code) => {
      clearTimeout(timer)
      resolve(code === 0 ? output.trim() : undefined)
    })
  })
}

async function discoverServer(): Promise<Server | undefined> {
  const configured = configuredServerUrl()
  if (configured !== undefined) {
    // A manually configured URL may still match a registered service, whose password we can reuse.
    const registered = (await registrations()).find((entry) => validServerUrl(entry.url) === configured)
    const password = registered?.password
    if (await probe(configured, password)) return { url: configured, password }
    return undefined
  }
  for (const registration of await registrations()) {
    const url = validServerUrl(registration.url)
    if (url === undefined) continue
    if (await probe(url, registration.password)) return { url, password: registration.password }
  }
  return undefined
}

// Browsers authenticate to the web app with a pairing code in the URL fragment, which the app redeems for a
// session token, so the raw password never ends up in a URL.
async function pairingHash(server: Server): Promise<string | undefined> {
  if (server.password === undefined) return undefined
  const pairing = await fetch(new URL("/api/pair", server.url), {
    method: "POST",
    headers: { authorization: authorization(server.password) },
    signal: AbortSignal.timeout(2000),
  })
    .then((response): Promise<unknown> => (response.ok ? response.json() : Promise.resolve(undefined)))
    .catch(() => undefined)
  const code = (pairing as { code?: unknown } | undefined)?.code
  return typeof code === "string" ? `pair=${encodeURIComponent(code)}` : undefined
}

async function connectUrl(server: Server): Promise<string> {
  const url = new URL(server.url)
  const hash = await pairingHash(server)
  if (hash !== undefined) url.hash = hash
  return url.toString()
}

// Loads the patched web UI from the extension's loopback origin, pointed at the running server.
async function frameUrl(local: string, server: Server): Promise<string> {
  const url = new URL(local)
  url.searchParams.set("server", server.url)
  url.searchParams.set("palette", PALETTE_ID)
  const hash = await pairingHash(server)
  if (hash !== undefined) url.hash = hash
  return url.toString()
}

function escapeHtml(input: string) {
  return input.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function webviewHtml(url: string, localOrigin: string) {
  const nonce = randomNonce()
  const origin = new URL(localOrigin).origin
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; frame-src ${origin}; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">
  html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; background: var(--vscode-sideBar-background); }
  body { display: flex; flex-direction: column; }
  #frame { flex: 1 1 auto; min-height: 0; width: 100%; border: 0; opacity: 0; transition: opacity 120ms ease-out; }
  #frame.ready { opacity: 1; }
  #loading { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; gap: 8px; color: var(--vscode-descriptionForeground); font: 12px/18px var(--vscode-font-family); }
  #loading.hidden { display: none; }
  .spark { color: #d97757; font-size: 14px; line-height: 1; animation: pulse 1.4s ease-in-out infinite; }
  @keyframes pulse { 0%, 100% { opacity: 0.35 } 50% { opacity: 1 } }
</style>
</head>
<body>
  <div id="loading" role="status"><span class="spark" aria-hidden="true">✦</span><span>Connecting to OpenCode…</span></div>
  <iframe id="frame" src="${escapeHtml(url)}" allow="clipboard-read; clipboard-write; fullscreen; autoplay" referrerpolicy="no-referrer"></iframe>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi()
    const frame = document.getElementById("frame")
    const loading = document.getElementById("loading")
    const frameOrigin = ${JSON.stringify(origin)}
    const queue = []
    let frameReady = false

    function flush() {
      if (!frameReady || !frame.contentWindow) return
      for (const message of queue.splice(0)) {
        // Synthetic keyboard and paste events inside the frame only work while its document is
        // focused, so hand focus to the frame first (this also leaves the caret in the prompt).
        frame.focus()
        frame.contentWindow.postMessage(message, frameOrigin)
      }
    }

    frame.addEventListener("load", () => {
      frame.classList.add("ready")
      loading.classList.add("hidden")
      frame.contentWindow?.postMessage({ source: "opencode-host", type: "opencode:ping" }, frameOrigin)
    })

    window.addEventListener("message", (event) => {
      const data = event.data
      if (event.source === frame.contentWindow) {
        if (data && data.source === "opencode-sidebar-bridge" && data.type === "ready" && !frameReady) {
          frameReady = true
          vscode.postMessage({ type: "bridge-ready" })
          flush()
        }
        return
      }
      if (!data || typeof data !== "object") return
      if (data.source !== "opencode-host") return
      queue.push(data)
      flush()
    })
  </script>
</body>
</html>`
}

function offlineHtml(nonce: string, cliMissing = false) {
  const heading = cliMissing ? "OpenCode CLI not found" : "No running OpenCode server"
  const body = cliMissing
    ? `The <code>opencode</code> command line tool isn't installed yet. Installing it takes a moment — the sidebar connects automatically once it's ready.`
    : `Could not find or start the server. Make sure the <code>opencode</code> CLI is on your PATH, or set <code>opencode-for-vs-code.serverUrl</code> in your settings. Retrying automatically…`
  const actions = cliMissing
    ? `<button class="primary" id="install">Install now</button>
      <button class="secondary" id="terminal">Open Terminal</button>`
    : `<button class="primary" id="retry">Retry</button>
      <button class="secondary" id="terminal">Open Terminal</button>`
  const listeners = cliMissing
    ? `document.getElementById("install").addEventListener("click", () => vscode.postMessage({ type: "install" }))`
    : `document.getElementById("retry").addEventListener("click", () => vscode.postMessage({ type: "retry" }))`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">
  html, body { height: 100%; margin: 0; }
  body { display: flex; align-items: center; justify-content: center; box-sizing: border-box; padding: 24px; background: var(--vscode-sideBar-background); color: var(--vscode-foreground); font: 13px/1.5 var(--vscode-font-family); }
  main { max-width: 320px; text-align: center; }
  .spark { color: #d97757; font-size: 22px; line-height: 1; }
  h1 { margin: 12px 0 4px; font-size: 13px; font-weight: 600; letter-spacing: 0.01em; }
  p { margin: 0 0 16px; color: var(--vscode-descriptionForeground); }
  code { font-family: var(--vscode-editor-font-family); font-size: 12px; padding: 1px 4px; border-radius: 3px; background: var(--vscode-textCodeBlock-background); }
  .actions { display: flex; gap: 8px; justify-content: center; }
  button { font: inherit; font-weight: 500; padding: 5px 12px; border-radius: 4px; border: 1px solid transparent; cursor: pointer; }
  button.primary { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button.primary:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
</style>
</head>
<body>
  <main>
    <div class="spark" aria-hidden="true">✦</div>
    <h1>${heading}</h1>
    <p>${body}</p>
    <div class="actions">
      ${actions}
    </div>
  </main>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi()
    ${listeners}
    document.getElementById("terminal").addEventListener("click", () => vscode.postMessage({ type: "terminal" }))
  </script>
</body>
</html>`
}
