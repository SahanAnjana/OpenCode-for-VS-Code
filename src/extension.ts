// This method is called when your extension is deactivated
export function deactivate() {}

import * as vscode from "vscode"
import { spawn, type ChildProcess } from "node:child_process"
import { randomBytes, randomInt } from "node:crypto"
import { chmod, copyFile, mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises"
import { closeSync, createWriteStream, openSync } from "node:fs"
import * as http from "node:http"
import * as net from "node:net"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import claudeTheme from "./claude-theme.json"

const TERMINAL_NAME = "opencode"
const VIEW_ID = "opencode-for-vs-code.sidebar"
// Local loopback origin that fronts the running OpenCode web UI with the Claude palette.
// The port is fixed so the web UI's localStorage (theme choice, settings) survives restarts.
const ASSETS_PORT = 38917
// WSL can share loopback ports with Windows, so remote windows use their own range.
const REMOTE_ASSETS_PORT = 38927
const ASSETS_PORT_ATTEMPTS = 10
const PALETTE_ID = "claude"
// The server is checked while VS Code is open. One slow answer does not mean it stopped, so it is only
// relaunched after several failed checks, and launches that keep failing are spaced out.
const WATCH_INTERVAL_MS = 10_000
const WATCH_PROBE_TIMEOUT_MS = 5000
const WATCH_FAILURES = 3
const LAUNCH_RETRY_MIN_MS = 10_000
const LAUNCH_RETRY_MAX_MS = 5 * 60_000
// The CLI waits up to about 18 seconds for a taken port before it gives up and says so.
const LAUNCH_TIMEOUT_MS = 30_000
// Replacement ports come from below the ranges that systems hand out for outgoing connections.
const FREE_PORT_MIN = 20_000
const FREE_PORT_MAX = 32_000
const FREE_PORT_ATTEMPTS = 20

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
  var lastURLSession = null;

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

  // The web app mirrors the open session into the page URL (?session=<id>), so the strip follows
  // exactly the session on screen. (/api/session/active only lists turns that are running.)
  function urlSessionID() {
    try {
      var sid = new URLSearchParams(location.search).get("session");
      return typeof sid === "string" && sid !== "" ? sid : null;
    } catch (e) {
      return null;
    }
  }

  function refreshSession() {
    var sid = urlSessionID();
    if (sid === null) {
      sessionID = null;
      directory = null;
      servers = [];
      lastJson = "";
      return Promise.resolve(null);
    }
    if (sid === sessionID && directory !== null) return Promise.resolve(directory);
    return api("/api/session/" + encodeURIComponent(sid)).then(function (detail) {
      var loc = detail && detail.data && detail.data.location;
      var dir = loc && typeof loc.directory === "string" ? loc.directory : null;
      if (sid !== sessionID) {
        servers = [];
        lastJson = "";
      }
      sessionID = sid;
      directory = dir;
      return directory;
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
        if (sessionID === null) return undefined;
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
  // every frame, writing styles only when something actually moved. It hides while an app drawer, menu
  // or picker (exposed through ARIA roles) covers that area.
  function frame() {
    try {
      tick();
    } catch (e) {}
    requestAnimationFrame(frame);
  }

  function tick() {
    var sid = urlSessionID();
    if (sid !== lastURLSession) {
      lastURLSession = sid;
      poll();
    }
    var composer = document.getElementById("composer");
    var bar = ensureBar();
    if (bar === undefined) return;
    var rect = composer !== null ? composer.getBoundingClientRect() : null;
    // Rune renders the UI on a canvas: the real textarea lives at the body level, not under #composer.
    var textarea = document.querySelector('textarea[aria-label="Prompt"], textarea');
    var isSlashCommand = textarea && textarea.value && textarea.value.trimLeft().startsWith("/");
    var overlap = false;
    if (!isSlashCommand && rect) {
      var stripTop = rect.top - 28;
      var pops = document.querySelectorAll("[role=dialog], [role=alertdialog], [role=menu], [role=listbox], .autocomplete, .suggestions, .dropdown-menu");
      for (var p = 0; p < pops.length; p++) {
        var pr = pops[p].getBoundingClientRect();
        if (pr.width > 0 && pr.height > 0 && pr.bottom > stripTop && pr.top < rect.bottom) { overlap = true; break; }
      }
    }
    if (composer === null || rect === null || sid === null || sid !== sessionID || servers.length === 0 || isSlashCommand || overlap) {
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

  lastURLSession = urlSessionID();
  requestAnimationFrame(frame);
  poll();
  setInterval(poll, POLL_MS);
})();
`

// The companion above the MCP strip: when the session open in the sidebar ends a turn with a
// provider error (rate limit, quota, outage, bad credentials, missing model...), offer a one-click
// "Switch model" button that opens the web UI's own model picker. The app renders its timeline on
// a WASM canvas, so chat errors cannot be decorated in place; the suggestion is drawn as a small
// DOM bar riding above the composer instead. State comes from the server's message list for the
// session id in the page URL (the same ?session=<id> the web app keeps up to date).
const ERROR_HINT_JS = `/* error-hint.js — suggests switching models when the open session's last turn failed. */
(function () {
  "use strict";
  var BAR_ID = "ocfc-error-hint";
  var POLL_MS = 2000;
  var bar = undefined;
  var sessionID = null;
  var seenSession = null;
  var sessionModel = "";
  var failure = null;
  var dismissedID = null;
  var lastJSON = "";
  var lastKey = "";
  var inflight = false;
  var mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || "");

  function cssText() {
    return (
      "#" + BAR_ID + "{position:fixed;z-index:2147483001;display:none;align-items:center;gap:6px;box-sizing:border-box;padding:2px 4px 2px 8px;border-radius:8px;font:11px/16px -apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;white-space:nowrap;overflow:hidden;}" +
      "#" + BAR_ID + ".dark{background:rgba(30,26,20,0.92);border:1px solid rgba(217,161,63,0.5);color:#f1e6d0;backdrop-filter:blur(8px);}" +
      "#" + BAR_ID + ".light{background:rgba(255,248,235,0.96);border:1px solid rgba(191,128,24,0.5);color:#3d2e12;backdrop-filter:blur(8px);}" +
      "#" + BAR_ID + " .ocfc-warn{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:14px;height:14px;border-radius:50%;background:#d9a13f;color:#201607;font:700 10px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;}" +
      "#" + BAR_ID + " .ocfc-msg{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;font-weight:500;}" +
      "#" + BAR_ID + " .ocfc-switch{flex:0 0 auto;border:0;border-radius:999px;padding:1px 8px;background:#d97757;color:#fff;font:inherit;font-weight:600;cursor:pointer;}" +
      "#" + BAR_ID + " .ocfc-switch:hover{background:#c86545;}" +
      "#" + BAR_ID + " .ocfc-dismiss{flex:0 0 auto;border:0;background:none;padding:0 4px;font:13px/14px inherit;color:inherit;opacity:0.6;cursor:pointer;}" +
      "#" + BAR_ID + " .ocfc-dismiss:hover{opacity:1;}"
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

  // Same pairing-session Basic auth the strip uses; the server accepts it wherever the password works.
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
    try {
      return { authorization: "Basic " + btoa("opencode:" + token) };
    } catch (e) {
      return undefined;
    }
  }

  function api(path) {
    var headers = authHeaders();
    return fetch(path, headers === undefined ? undefined : { headers: headers }).then(function (response) {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.status === 204 ? null : response.json();
    });
  }

  function urlSessionID() {
    try {
      var sid = new URLSearchParams(location.search).get("session");
      return typeof sid === "string" && sid !== "" ? sid : null;
    } catch (e) {
      return null;
    }
  }

  function modelName(model) {
    if (!model || typeof model !== "object") return "";
    var provider = typeof model.providerID === "string" ? model.providerID : "";
    var id = typeof model.id === "string" ? model.id : "";
    if (provider && id) return provider + "/" + id;
    return id || provider;
  }

  // Which failures are worth a model switch: every provider-side error, any HTTP 4xx/5xx, and
  // transport/quota wording even when the server labels the error "unknown".
  function qualifies(error) {
    if (!error || typeof error !== "object") return false;
    var type = typeof error.type === "string" ? error.type : "";
    if (type.indexOf("provider.") === 0) return true;
    var status = typeof error.status === "number" ? error.status : 0;
    if (status >= 400 && status <= 599) return true;
    var message = typeof error.message === "string" ? error.message : "";
    return /rate.?limit|too many requests|quota|overloaded|capacity|try again|unavailable|econn|timed out|http 4[0-9][0-9]|http 5[0-9][0-9]/i.test(message);
  }

  function failureLabel(error) {
    var type = typeof error.type === "string" ? error.type : "";
    var status = typeof error.status === "number" ? error.status : 0;
    var message = typeof error.message === "string" ? error.message : "";
    if (type === "provider.rate-limit" || status === 429 || /rate.?limit|too many requests/i.test(message)) return "Rate limited";
    if (status === 402 || /free-limit|go-limit|go-access|go-active|budget-limit|chatgpt-limit|chatgpt-workspace-limit/.test(type) || /quota|usage limit|spend limit|insufficient/i.test(message)) return "Usage limit reached";
    if (type === "provider.auth" || status === 401 || status === 403) return "Sign-in failed";
    if (type === "provider.no-route" || status === 404 || /model unavailable|not found/i.test(message)) return "Model unavailable";
    if (type === "provider.transport" || type === "provider.timeout" || /econn|timed out|reach the/i.test(message)) return "Provider unreachable";
    if (type === "provider.invalid-request") return "Request rejected";
    if (status >= 500) return "Provider unavailable";
    return "Provider error";
  }

  // The newest message is the failed idle marker (or, while the app retries or right before the
  // marker lands, an assistant step carrying the error). A newer prompt, model switch or
  // successful turn clears the suggestion.
  function inspect(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return null;
    var latest = messages[0];
    if (!latest || typeof latest !== "object") return null;
    var error = null;
    var model = null;
    if (latest.type === "idle" && latest.outcome === "failed" && latest.error) {
      error = latest.error;
      for (var i = 1; i < messages.length; i++) {
        var previous = messages[i];
        if (previous && previous.type === "assistant" && previous.error) {
          model = previous.model || null;
          break;
        }
      }
    } else if (latest.type === "assistant" && latest.finish === "error" && latest.error) {
      error = latest.error;
      model = latest.model || null;
    } else if (latest.type === "assistant" && latest.retry && latest.retry.error) {
      error = latest.retry.error;
      model = latest.model || null;
    } else {
      return null;
    }
    if (!qualifies(error)) return null;
    return {
      id: typeof latest.id === "string" ? latest.id : "",
      label: failureLabel(error),
      status: typeof error.status === "number" ? error.status : 0,
      message: typeof error.message === "string" ? error.message : "",
      model: modelName(model),
    };
  }

  function setFailure(next) {
    var key = next ? next.id + "|" + next.label + "|" + next.status + "|" + next.message + "|" + next.model : "";
    if (key === lastJSON) return;
    lastJSON = key;
    failure = next;
    lastKey = "";
  }

  function refresh() {
    var sid = urlSessionID();
    if (sid === null) {
      sessionID = null;
      sessionModel = "";
      setFailure(null);
      return;
    }
    if (inflight) return;
    inflight = true;
    if (sid !== sessionID) {
      sessionID = sid;
      sessionModel = "";
      dismissedID = null;
      setFailure(null);
      api("/api/session/" + encodeURIComponent(sid)).then(function (parsed) {
        if (sid !== sessionID) return;
        var data = parsed && parsed.data;
        sessionModel = modelName(data && data.model);
        lastKey = "";
      }).catch(function () {});
    }
    api("/api/session/" + encodeURIComponent(sid) + "/message?limit=4")
      .then(function (parsed) {
        if (sid === sessionID && sid === urlSessionID()) setFailure(inspect(parsed && parsed.data));
      })
      .catch(function () {
        // Transient failures keep the previous state; the next refresh retries.
      })
      .then(function () {
        inflight = false;
        if (urlSessionID() !== sessionID) refresh();
      });
  }

  // The picker's shortcut is mod+' (Ctrl+' on Windows/Linux, Cmd+' on macOS) in the app's keymap.
  // Rune only routes keys while one of its fields holds focus, so focus the prompt textarea first.
  function openModelPicker() {
    try {
      window.focus();
    } catch (e) {}
    var field = document.querySelector('textarea[aria-label="Prompt"], textarea');
    if (field && typeof field.focus === "function") {
      try {
        field.focus();
      } catch (e) {}
    }
    var target = document.activeElement || document.body || document.documentElement;
    if (!target || typeof target.dispatchEvent !== "function") return;
    var init = {
      key: "'",
      code: "Quote",
      keyCode: 222,
      which: 222,
      ctrlKey: !mac,
      metaKey: mac,
      bubbles: true,
      cancelable: true,
    };
    target.dispatchEvent(new KeyboardEvent("keydown", init));
    target.dispatchEvent(new KeyboardEvent("keyup", init));
  }

  function ensureBar() {
    if (bar !== undefined && bar.isConnected) return bar;
    if (bar === undefined && !injectStyle()) return undefined;
    if (bar === undefined) {
      bar = document.createElement("div");
      bar.id = BAR_ID;
      bar.setAttribute("role", "status");
      bar.setAttribute("aria-live", "polite");
      var warn = document.createElement("span");
      warn.className = "ocfc-warn";
      warn.setAttribute("aria-hidden", "true");
      warn.textContent = "!";
      var msg = document.createElement("span");
      msg.className = "ocfc-msg";
      var sw = document.createElement("button");
      sw.type = "button";
      sw.className = "ocfc-switch";
      sw.textContent = "Switch model";
      sw.addEventListener("click", function (event) {
        event.preventDefault();
        event.stopPropagation();
        if (failure) dismissedID = failure.id;
        lastKey = "";
        openModelPicker();
      });
      var dis = document.createElement("button");
      dis.type = "button";
      dis.className = "ocfc-dismiss";
      dis.textContent = "×";
      dis.title = "Dismiss";
      dis.setAttribute("aria-label", "Dismiss suggestion");
      dis.addEventListener("click", function (event) {
        event.preventDefault();
        event.stopPropagation();
        if (failure) dismissedID = failure.id;
        lastKey = "";
      });
      bar.appendChild(warn);
      bar.appendChild(msg);
      bar.appendChild(sw);
      bar.appendChild(dis);
    }
    document.body.appendChild(bar);
    return bar;
  }

  function schemeClass() {
    var scheme = document.documentElement ? document.documentElement.getAttribute("data-scheme") : null;
    return scheme === "light" ? "light" : "dark";
  }

  // The slash-command menu (and any other popup) owns the area above the composer: step aside.
  function popupOpen(rect, top) {
    // Rune renders the UI on a canvas: the real textarea lives at the body level, not under #composer.
    var textarea = document.querySelector('textarea[aria-label="Prompt"], textarea');
    if (textarea && textarea.value && textarea.value.trimLeft().startsWith("/")) return true;
    var pops = document.querySelectorAll("[role=dialog], [role=alertdialog], [role=menu], [role=listbox], .autocomplete, .suggestions, .dropdown-menu");
    for (var i = 0; i < pops.length; i++) {
      var r = pops[i].getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.bottom > top && r.top < rect.bottom) return true;
    }
    return false;
  }

  function tick() {
    var sid = urlSessionID();
    if (sid !== seenSession) {
      seenSession = sid;
      refresh();
    }
    var composer = document.getElementById("composer");
    var el = ensureBar();
    if (el === undefined) return;
    var rect = composer !== null ? composer.getBoundingClientRect() : null;
    var visible = failure !== null && failure.id !== dismissedID && sid !== null && rect !== null;
    var height = 28;
    var top = 0;
    if (visible) {
      // Stack above the MCP strip while that bar is on screen, otherwise hug the composer.
      var strip = document.getElementById("ocfc-mcp-strip");
      var stripActive = strip !== null && strip.isConnected && strip.style.display !== "none";
      var anchor = stripActive ? strip.getBoundingClientRect().top : rect.top;
      top = Math.max(anchor - height - 4, 2);
      if (rect.width < 10 || rect.height < 10 || rect.bottom < 0 || rect.top > window.innerHeight || popupOpen(rect, top)) {
        visible = false;
      }
    }
    if (!visible) {
      if (el.style.display !== "none") el.style.display = "none";
      return;
    }
    var model = failure.model || sessionModel;
    var wide = Math.round(rect.width) >= 340;
    var text = failure.label;
    if (wide && failure.status > 0) text += " (HTTP " + failure.status + ")";
    if (wide && model) text += " · " + model;
    var key = Math.round(rect.left) + ":" + Math.round(top) + ":" + Math.round(rect.width) + ":" + schemeClass() + ":" + text + ":" + failure.message.slice(0, 400);
    if (key !== lastKey) {
      lastKey = key;
      el.className = schemeClass();
      el.style.left = Math.round(rect.left) + "px";
      el.style.top = Math.round(top) + "px";
      el.style.width = Math.round(rect.width) + "px";
      el.querySelector(".ocfc-msg").textContent = text;
      el.querySelector(".ocfc-switch").title = "Open the model picker (" + (mac ? "Cmd+'" : "Ctrl+'") + ")";
      el.title = failure.message ? failure.message.slice(0, 600) : text;
    }
    if (el.style.display !== "flex") el.style.display = "flex";
  }

  function frame() {
    try {
      tick();
    } catch (e) {}
    requestAnimationFrame(frame);
  }

  seenSession = urlSessionID();
  requestAnimationFrame(frame);
  refresh();
  setInterval(refresh, POLL_MS);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) refresh();
  });
  window.addEventListener("focus", refresh);
})();
`

type Server = {
  url: string
  password?: string
  // Identifies the server process, so a restart on the same address is noticed.
  instance?: string
}

type BridgeRequest = { type: "opencode:new-session" } | { type: "opencode:insert-text"; text: string }

// The server cannot start because its port is taken, for example by a frozen OpenCode process.
type BlockedPort = {
  port: number
  reason: string
}

type Registration = {
  url?: string
  password?: string
  instance?: string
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
    if (event.affectsConfiguration("opencode-for-vs-code.serverUrl")) void sidebar.reconnect()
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

  sidebar.keepAlive()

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
//   - `/`            → injects palette-seed.js, sidebar-bridge.js, mcp-strip.js and error-hint.js so new
//                       sessions default to the Claude palette, the session-scoped MCP strip rides above
//                       the composer, and provider errors offer a Switch model action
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
    // Prefer a small fixed range over a random port: a new port is a new origin with empty localStorage.
    const base = vscode.env.remoteName === undefined ? ASSETS_PORT : REMOTE_ASSETS_PORT
    let port: number | undefined
    for (let offset = 0; port === undefined && offset < ASSETS_PORT_ATTEMPTS; offset++) {
      port = await listen(base + offset).catch(() => undefined)
    }
    port ??= await listen(0)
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
      if (pathname === "/error-hint.js") {
        return send(res, method, 200, "text/javascript; charset=utf-8", ERROR_HINT_JS, { "cache-control": "no-store" })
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
      '<script src="palette-seed.js"></script><script src="sidebar-bridge.js"></script><script src="mcp-strip.js"></script><script src="error-hint.js"></script>'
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
  private server: Server | undefined
  private refreshing = 0
  private disposed = false
  private watchTimer: ReturnType<typeof setTimeout> | undefined
  private failedChecks = 0
  private launchDelay = LAUNCH_RETRY_MIN_MS
  private nextLaunchAt = 0
  private bridgeReady = false
  private openedWorkspaceSession = false
  private readonly bridgeWaiters = new Set<() => void>()
  private modelTimer: ReturnType<typeof setInterval> | undefined
  private modelLabel: string | undefined
  private installTried = false
  private installing: Promise<string | undefined> | undefined
  private cliMissing = false
  private blockedPort: BlockedPort | undefined
  private announcedPort: number | undefined
  private movingPort = false
  private offlinePage: string | undefined

  constructor(private readonly context: vscode.ExtensionContext) {
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
    this.status.command = "opencode-for-vs-code.openSidebar"
    this.status.show()
    this.setStatus("connecting")
    context.subscriptions.push(this.status, {
      dispose: () => {
        this.disposed = true
        clearTimeout(this.watchTimer)
        this.stopModelPolling()
        this.assets.dispose()
      },
    })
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
      this.stopModelPolling()
    })
    view.onDidChangeVisibility(() => {
      if (view.visible && this.offline) void this.refresh()
    })
    view.webview.onDidReceiveMessage((message) => this.onMessage(message))
    void this.refresh()
  }

  // Keeps a server up for as long as this window is open, whether or not the sidebar is. The server is
  // shared with terminals and other windows, so it is left running when the window closes.
  keepAlive() {
    this.scheduleWatch(0)
  }

  // Starts over with the current settings, e.g. after the server URL changed.
  async reconnect() {
    this.server = undefined
    this.failedChecks = 0
    this.nextLaunchAt = 0
    if (this.view === undefined) this.scheduleWatch(0)
    else await this.refresh()
  }

  async refresh() {
    this.refreshing++
    try {
      await this.load()
    } finally {
      this.refreshing--
    }
  }

  private async load() {
    const view = this.view
    if (view === undefined) return
    const generation = ++this.generation
    this.bridgeReady = false
    this.offline = false
    this.cliMissing = false
    this.setStatus("connecting")
    let server = await this.connect(true)
    // A start already under way for the background check does not install the CLI; do that now.
    if (server === undefined && this.cliMissing && !this.installTried) server = await this.connect(true)
    if (this.view !== view || generation !== this.generation) return
    if (server === undefined) {
      this.showOffline()
      return
    }
    this.markOnline(server)
    const local = await this.assets.attach(server.url)
    if (this.view !== view || generation !== this.generation) return
    // Only on the first load, so a later refresh does not switch away from the open session.
    const session = this.openedWorkspaceSession ? undefined : await latestWorkspaceSession(server)
    const url = await frameUrl(local, server, session)
    if (this.view !== view || generation !== this.generation) return
    this.openedWorkspaceSession = true
    view.webview.html = webviewHtml(url, local)
  }

  // Finds the running server or starts one. A manually configured server is never started from here.
  private async connect(allowInstall: boolean): Promise<Server | undefined> {
    const server = await discoverServer()
    if (server !== undefined || configuredServerUrl() !== undefined) return server
    this.setStatus("starting")
    this.starting ??= this.startAndDiscover(allowInstall).finally(() => {
      this.starting = undefined
    })
    return this.starting
  }

  private markOnline(server: Server) {
    this.server = server
    this.offline = false
    this.failedChecks = 0
    this.launchDelay = LAUNCH_RETRY_MIN_MS
    this.nextLaunchAt = 0
    this.blockedPort = undefined
    this.announcedPort = undefined
    this.setStatus("online", server.url)
    if (this.view !== undefined) this.startModelPolling(server)
  }

  private showOffline() {
    const shown = this.offline
    const page = this.cliMissing ? "cli-missing" : (this.blockedPort?.reason ?? "no-server")
    this.server = undefined
    this.offline = true
    this.stopModelPolling()
    this.setStatus("offline")
    if (this.view !== undefined && (!shown || this.offlinePage !== page)) {
      this.view.webview.html = offlineHtml(randomNonce(), this.cliMissing, this.blockedPort)
    }
    this.offlinePage = page
    this.announceBlockedPort()
  }

  // The sidebar page explains a blocked port itself; with the sidebar hidden, say it once per port.
  private announceBlockedPort() {
    const blocked = this.blockedPort
    if (blocked === undefined || this.visible || this.movingPort || this.announcedPort === blocked.port) return
    this.announcedPort = blocked.port
    const action = "Use Another Port"
    void vscode.window.showWarningMessage(`OpenCode can't start: ${blocked.reason}`, action).then((choice) => {
      if (choice === action) void this.useAnotherPort()
    })
  }

  // Moves the shared service to a free port. Only runs when the user asks for it, because it changes
  // OpenCode's own service setting for terminals and other windows too.
  async useAnotherPort() {
    if (this.movingPort) return
    this.movingPort = true
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Moving OpenCode to another port…", cancellable: false },
        () => this.moveToFreePort(),
      )
    } catch (error) {
      void vscode.window.showErrorMessage(
        `OpenCode could not change its port: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      this.movingPort = false
    }
  }

  private async moveToFreePort() {
    // A launch already under way still uses the old port, so let it finish first.
    await this.starting?.catch(() => undefined)
    // The old server may have recovered, or another window may have moved it already.
    const running = await discoverServer(WATCH_PROBE_TIMEOUT_MS)
    if (running !== undefined) return this.adopt(running)
    const cli = await resolveCli()
    if (cli === undefined) throw new Error("the opencode CLI was not found")
    const port = await findFreePort()
    if (port === undefined) throw new Error("no free port was found")
    if ((await runCapture(cli, ["service", "set", "port", String(port)])) === undefined) {
      throw new Error("`opencode service set port` failed")
    }
    this.blockedPort = undefined
    this.nextLaunchAt = 0
    this.launchDelay = LAUNCH_RETRY_MIN_MS
    // The background check may have begun another launch on the old port in the meantime.
    const pending = await this.starting?.catch(() => undefined)
    this.blockedPort = undefined
    const server = pending ?? (await this.connect(false))
    if (this.disposed) return
    if (server === undefined) {
      this.showOffline()
      throw new Error(`the server did not start on port ${port}`)
    }
    await this.adopt(server)
    void vscode.window.showInformationMessage(`OpenCode is now running at ${server.url}.`)
  }

  private scheduleWatch(delay = WATCH_INTERVAL_MS) {
    clearTimeout(this.watchTimer)
    if (this.disposed) return
    this.watchTimer = setTimeout(() => {
      void this.watch()
        .catch(() => undefined)
        .finally(() => this.scheduleWatch())
    }, delay)
  }

  private async watch() {
    if (this.refreshing > 0) return
    const known = this.server
    const found = await discoverServer(WATCH_PROBE_TIMEOUT_MS)
    if (this.disposed) return
    if (found !== undefined) return this.adopt(found)
    if (known !== undefined) {
      const alive = configuredServerUrl() === undefined && (await probe(known.url, known.password, WATCH_PROBE_TIMEOUT_MS))
      this.failedChecks = alive ? 0 : this.failedChecks + 1
      if (this.failedChecks < WATCH_FAILURES) return
    }
    if (this.disposed || this.refreshing > 0) return
    if (configuredServerUrl() !== undefined) {
      this.showOffline()
      return
    }
    if (Date.now() < this.nextLaunchAt) return
    const started = await this.connect(false)
    if (this.disposed) return
    if (started !== undefined) return this.adopt(started)
    this.nextLaunchAt = Date.now() + this.launchDelay
    this.launchDelay = Math.min(this.launchDelay * 2, LAUNCH_RETRY_MAX_MS)
    if (this.refreshing === 0) this.showOffline()
  }

  // The page is only reloaded for a different server process, so a brief hiccup never interrupts typing.
  private async adopt(server: Server) {
    this.failedChecks = 0
    if (this.refreshing > 0) return
    if (this.server !== undefined && sameServer(this.server, server)) return
    if (this.view === undefined) this.markOnline(server)
    else await this.refresh()
  }

  // First run on a machine with no OpenCode at all: resolve the CLI (PATH first, then the copy this
  // extension manages), and when nothing exists, download the official standalone build once.
  private async startAndDiscover(allowInstall: boolean): Promise<Server | undefined> {
    let cli = await resolveCli()
    if (cli === undefined && allowInstall && !this.installTried) {
      this.installTried = true
      cli = await this.installWithProgress()
    }
    if (cli === undefined) {
      this.cliMissing = true
      return undefined
    }
    this.cliMissing = false
    const launch = await launchService(cli)
    if (launch === undefined) return undefined
    try {
      const deadline = Date.now() + LAUNCH_TIMEOUT_MS
      while (Date.now() < deadline) {
        const failed = launch.failed()
        const server = await discoverServer()
        if (server !== undefined) return server
        if (failed) break
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
      this.blockedPort = launch.failed() ? await parseBlockedPort(await launch.errors()) : undefined
      return undefined
    } finally {
      await launch.cleanup()
    }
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
    await this.reconnect()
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
    if (type === "change-port") void this.useAnotherPort()
    if (type === "install") void this.installNow()
    if (type === "docs") void vscode.env.openExternal(vscode.Uri.parse("https://opencode.ai/docs"))
    if (type === "terminal") void vscode.commands.executeCommand("opencode-for-vs-code.openTerminal")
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
      this.status.tooltip =
        this.blockedPort === undefined
          ? "OpenCode — no running server found. Click to open the sidebar."
          : `OpenCode — can't start: ${this.blockedPort.reason} Click to open the sidebar.`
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
    const { url, password, id, pid } = parsed as { url?: unknown; password?: unknown; id?: unknown; pid?: unknown }
    if (typeof url !== "string") return undefined
    return { url, instance: `${id}:${pid}`, ...(typeof password === "string" ? { password } : {}) }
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

async function probe(url: string, password?: string, timeoutMs = 1500): Promise<boolean> {
  const headers = password === undefined ? undefined : { authorization: authorization(password) }
  const response = await fetch(new URL("/api/info", url), {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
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
// Its error output goes to a file rather than a pipe, because the server outlives this extension host.
async function launchService(cli: string) {
  const file = path.join(tmpdir(), `opencode-vscode-${randomBytes(8).toString("hex")}.log`)
  const output = openSync(file, "wx", 0o600)
  const cleanup = () => rm(file, { force: true }).catch(() => undefined)
  let failed = false
  const started = await new Promise<boolean>((resolve) => {
    // On Windows this runs through a shell, which would split an unquoted path at its spaces.
    const command = process.platform === "win32" ? `"${cli}"` : cli
    const child = spawn(command, ["serve", "--service"], {
      // A detached shell on Windows loses the error output. Nothing is lost by not detaching there:
      // only the shell ends with this process, while the server it started keeps running.
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "ignore", output],
      shell: process.platform === "win32",
      env: { ...process.env, OPENCODE_CALLER: "vscode" },
    })
    child.once("error", () => resolve(false))
    child.once("exit", (code) => {
      failed = code !== 0
    })
    child.once("spawn", () => {
      child.unref()
      resolve(true)
    })
  }).finally(() => closeSync(output))
  if (!started) {
    await cleanup()
    return undefined
  }
  return { failed: () => failed, errors: () => readFile(file, "utf8").catch(() => ""), cleanup }
}

// Reads the CLI's "Managed service port N on HOST is already in use by PID P (name)" error, or its
// variant for ports that Windows reserves.
async function parseBlockedPort(errors: string): Promise<BlockedPort | undefined> {
  const match = /Managed service port (\d+) on \S+ is (already in use|in a range Windows reserves)(?: by PID (\d+)(?: \(([^\s)]+))?)?/.exec(errors)
  if (match === null) return undefined
  const port = Number(match[1])
  if (match[2] !== "already in use") return { port, reason: `port ${port} is reserved by Windows.` }
  const name = match[4] === undefined ? undefined : path.basename(match[4])
  const holder =
    match[3] === undefined ? "another process" : name === undefined ? `process ${match[3]}` : `${name} (process ${match[3]})`
  const frozen = /^opencode/i.test(name ?? "") && !(await probe(`http://127.0.0.1:${port}`))
  return { port, reason: `port ${port} is held by ${holder}${frozen ? ", which has stopped responding" : ""}.` }
}

async function findFreePort(): Promise<number | undefined> {
  for (let attempt = 0; attempt < FREE_PORT_ATTEMPTS; attempt++) {
    const port = randomInt(FREE_PORT_MIN, FREE_PORT_MAX)
    const free = await new Promise<boolean>((resolve) => {
      const server = net.createServer()
      server.once("error", () => resolve(false))
      server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)))
    })
    if (free) return port
  }
  return undefined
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
    // Quoted for the same reason as in launchService.
    const child = spawn(process.platform === "win32" ? `"${file}"` : file, args, {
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

async function discoverServer(timeoutMs?: number): Promise<Server | undefined> {
  const configured = configuredServerUrl()
  if (configured !== undefined) {
    // A manually configured URL may still match a registered service, whose password we can reuse.
    const registered = (await registrations()).find((entry) => validServerUrl(entry.url) === configured)
    const password = registered?.password
    if (await probe(configured, password, timeoutMs)) return { url: configured, password, instance: registered?.instance }
    return undefined
  }
  for (const registration of await registrations()) {
    const url = validServerUrl(registration.url)
    if (url === undefined) continue
    if (await probe(url, registration.password, timeoutMs)) return { ...registration, url }
  }
  return undefined
}

function sameServer(a: Server, b: Server) {
  return a.url === b.url && a.password === b.password && a.instance === b.instance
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

// The web UI opens in the home folder when it has no stored tabs, which hides the workspace's sessions.
async function latestWorkspaceSession(server: Server): Promise<string | undefined> {
  const folder = vscode.workspace.workspaceFolders?.find((item) => item.uri.scheme === "file")?.uri.fsPath
  if (folder === undefined) return undefined
  const url = new URL("/api/session", server.url)
  // VS Code lowercases Windows drive letters; OpenCode matches the directory case-sensitively.
  url.searchParams.set("directory", folder.replace(/^[a-z](?=:)/, (drive) => drive.toUpperCase()))
  const body = await fetch(url, {
    headers: server.password === undefined ? undefined : { authorization: authorization(server.password) },
    signal: AbortSignal.timeout(3000),
  })
    .then((response): Promise<unknown> => (response.ok ? response.json() : Promise.resolve(undefined)))
    .catch(() => undefined)
  const data = (body as { data?: unknown } | undefined)?.data
  if (!Array.isArray(data)) return undefined
  const sessions = data as { id?: unknown; parentID?: unknown; time?: { updated?: unknown } }[]
  const updated = (item: (typeof sessions)[number]) => (typeof item.time?.updated === "number" ? item.time.updated : 0)
  const latest = sessions
    .filter((item) => typeof item.id === "string" && !item.parentID)
    .sort((a, b) => updated(b) - updated(a))[0]
  return latest?.id as string | undefined
}

// Loads the patched web UI from the extension's loopback origin, pointed at the running server.
async function frameUrl(local: string, server: Server, session?: string): Promise<string> {
  const url = new URL(local)
  url.searchParams.set("server", server.url)
  url.searchParams.set("palette", PALETTE_ID)
  if (session !== undefined) url.searchParams.set("session", session)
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

function offlineHtml(nonce: string, cliMissing: boolean, blocked: BlockedPort | undefined) {
  let heading = "No running OpenCode server"
  let body = `Could not find or start the server. Make sure the <code>opencode</code> CLI is on your PATH, or set <code>opencode-for-vs-code.serverUrl</code> in your settings. Retrying automatically…`
  let buttons: { type: string; label: string }[] = [{ type: "retry", label: "Retry" }]
  if (cliMissing) {
    heading = "OpenCode CLI not found"
    body = `The <code>opencode</code> command line tool isn't installed yet. Installing it takes a moment — the sidebar connects automatically once it's ready.`
    buttons = [{ type: "install", label: "Install now" }]
  } else if (blocked !== undefined) {
    heading = "OpenCode's port is blocked"
    body = `The server can't start: ${escapeHtml(blocked.reason)} You can move OpenCode to a free port. This changes its saved port for your terminals and other windows too; your chats are kept.`
    buttons = [
      { type: "change-port", label: "Use another port" },
      { type: "retry", label: "Retry" },
    ]
  }
  buttons.push({ type: "terminal", label: "Open Terminal" })
  const actions = buttons
    .map(({ type, label }, index) => `<button class="${index === 0 ? "primary" : "secondary"}" data-type="${type}">${label}</button>`)
    .join("\n      ")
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
  .actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; }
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
    for (const button of document.querySelectorAll("button")) {
      button.addEventListener("click", () => vscode.postMessage({ type: button.dataset.type }))
    }
  </script>
</body>
</html>`
}
