/* Drop AI - After Effects CEP panel WebSocket client.
 * Copyright by Dork Industry.
 *
 * This script runs in the CEP panel's Chromium instance inside Adobe After Effects.
 * It cannot execute ExtendScript directly; instead it relays JSON messages over
 * WebSocket to the Drop AI relay server (127.0.0.1:3040) and runs the ExtendScript
 * payloads with csInterface.evalScript(), which executes them inside
 * After Effects's ExtendScript engine and returns a string.
 *
 * Wire identity: this panel answers ONLY for hostId 'aftereffects'. Any exec
 * whose msg.hostId is not 'aftereffects' is ignored (defense in depth; the relay
 * routes by hostId, the panel double-checks).
 */

var RELAY_URL = 'ws://127.0.0.1:3040';
var RELAY_PORT = '3040';
var HOST_ID = 'aftereffects';

// Reconnect backoff: 1s, 2s, 4s, ... capped at 30s, plus small jitter.
var BACKOFF_MIN_MS = 1000;
var BACKOFF_MAX_MS = 30000;

var csInterface = new CSInterface();
var socket = null;
var retryCount = 0;
var busyFlag = false;
var cachedVersion = '';
var connectTimer = null;
var heartbeatTimer = null;

// Stable client id for this panel page-load, sent with every pong so the
// relay can recognize a reconnecting panel and drop its old half-open
// socket entry instead of tracking stale duplicates. Fresh on every
// reload; never reused across page-loads.
var clientId = 'panel-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);

function $(id) { return document.getElementById(id); }

function nowTime() {
  var d = new Date();
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

function log(msg, cls) {
  var el = $('log');
  if (!el) return;
  var line = document.createElement('div');
  var t = document.createElement('span');
  t.className = 't';
  t.textContent = '[' + nowTime() + '] ';
  line.appendChild(t);
  var body = document.createElement('span');
  if (cls) body.className = cls;
  body.textContent = msg;
  line.appendChild(body);
  el.appendChild(line);
  while (el.children.length > 200) el.removeChild(el.firstChild);
  el.scrollTop = el.scrollHeight;
}

function setStatus(state, text) {
  var dot = $('statusDot');
  if (dot) {
    dot.className = 'status-dot' + (state === 'connected' ? ' connected' : state === 'disconnected' ? ' disconnected' : '');
  }
  var st = $('statusText');
  if (st) st.textContent = text;
  var pt = $('portText');
  if (pt) pt.textContent = ':' + RELAY_PORT;
}

function setBusy(b) {
  busyFlag = b;
  var el = $('busy');
  if (el) el.className = 'busy' + (b ? ' on' : '');
}

function backoffMs() {
  var base = BACKOFF_MIN_MS * Math.pow(2, retryCount);
  if (base > BACKOFF_MAX_MS) base = BACKOFF_MAX_MS;
  var jitter = base * (0.75 + Math.random() * 0.5);
  return Math.round(jitter);
}

function scheduleReconnect() {
  retryCount++;
  var wait = backoffMs();
  setStatus('disconnected', 'Disconnected - retrying in ' + Math.round(wait / 1000) + 's');
  log('Reconnecting in ' + Math.round(wait / 1000) + 's (attempt ' + retryCount + ')', 'info');
  if (connectTimer) clearTimeout(connectTimer);
  connectTimer = setTimeout(connect, wait);
}

function send(obj) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    log('Cannot send: socket not open.', 'err');
    return;
  }
  try {
    socket.send(JSON.stringify(obj));
  } catch (e) {
    log('Send failed: ' + e, 'err');
  }
}

// Proactive 5s heartbeat pong with hostId 'aftereffects' so the relay never marks
// this panel stale, even if its ping doesn't reach us.
function startHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(function () {
    if (socket && socket.readyState === 1) { // 1 = OPEN
      send({ id: 'hb-' + Date.now(), type: 'pong', hostId: HOST_ID, aftereffects: true, busy: busyFlag, version: cachedVersion, clientId: clientId });
    }
  }, 5000);
}

// Fetch After Effects's version once per connection for the pong payload, and
// confirm the __dropai ExtendScript contract is loaded (manifest ScriptPath).
function fetchAfterEffectsVersion() {
  try {
    csInterface.evalScript('__dropai.ping()', function (res) {
      try {
        var parsed = JSON.parse(res);
        if (parsed && parsed.ok) {
          cachedVersion = String(parsed.version || '');
          log('After Effects ' + (cachedVersion || '?') + ' detected; __dropai contract live.', 'ok');
          return;
        }
        if (parsed && parsed.error) {
          log('__dropai.ping failed: ' + parsed.error, 'err');
          return;
        }
      } catch (e) { /* fall through */ }
      log('Could not read After Effects version (__dropai contract missing?).', 'err');
    });
  } catch (e) {
    log('Version probe failed: ' + e, 'err');
  }
}

function connect() {
  setStatus('connecting', 'Connecting\u2026');
  log('Connecting to relay at ' + RELAY_URL + ' \u2026');
  try {
    socket = new WebSocket(RELAY_URL);
  } catch (e) {
    log('WebSocket constructor failed: ' + e, 'err');
    scheduleReconnect();
    return;
  }

  socket.onopen = function () {
    retryCount = 0;
    setStatus('connected', 'Connected');
    log('Connected to relay.', 'ok');
    fetchAfterEffectsVersion();
    startHeartbeat();
  };

  socket.onclose = function () {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    log('Relay connection closed.', 'err');
    scheduleReconnect();
  };

  socket.onerror = function () {
    log('Relay connection error.', 'err');
  };

  socket.onmessage = function (evt) {
    handleMessage(evt.data);
  };
}

function handleMessage(data) {
  var msg;
  try {
    msg = JSON.parse(data);
  } catch (e) {
    log('Ignoring non-JSON message.', 'err');
    return;
  }
  if (!msg || typeof msg.id !== 'string' || typeof msg.type !== 'string') {
    log('Ignoring malformed message (missing id/type).', 'err');
    return;
  }

  if (msg.type === 'exec') {
    handleExec(msg);
  } else if (msg.type === 'ping') {
    send({ id: msg.id, type: 'pong', hostId: HOST_ID, aftereffects: true, busy: busyFlag, version: cachedVersion, clientId: clientId });
  } else {
    log('Unknown message type: ' + msg.type, 'err');
  }
}

function handleExec(msg) {
  // Defense in depth: this panel only executes code addressed to 'aftereffects'.
  if (msg.hostId !== HOST_ID) {
    log('Ignoring exec for hostId ' + JSON.stringify(msg.hostId) + ' (not aftereffects).');
    return;
  }
  // For the extendscript engine the wire field is `code`; accept legacy `jsx` too.
  var code = (typeof msg.code === 'string') ? msg.code : msg.jsx;
  if (typeof code !== 'string' || !code) {
    send({ id: msg.id, type: 'execResult', status: 'error', error: 'exec missing ExtendScript payload' });
    return;
  }
  setBusy(true);
  log('exec: ' + code.slice(0, 80) + (code.length > 80 ? '\u2026' : ''));
  try {
    csInterface.evalScript(code, function (res) {
      try {
        var parsed = null;
        try { parsed = JSON.parse(res); } catch (e) { /* non-JSON result */ }
        if (parsed && typeof parsed === 'object' && parsed.error !== undefined && parsed.error !== null) {
          log('exec error: ' + String(parsed.error), 'err');
          send({ id: msg.id, type: 'execResult', status: 'error', error: String(parsed.error) });
        } else {
          log('exec ok (' + String(res).length + ' chars).', 'ok');
          send({ id: msg.id, type: 'execResult', status: 'ok', result: String(res) });
        }
      } catch (e) {
        log('exec result handling failed: ' + e, 'err');
        send({ id: msg.id, type: 'execResult', status: 'error', error: 'result handling failed: ' + e });
      } finally {
        setBusy(false);
      }
    });
  } catch (e) {
    log('evalScript threw: ' + e, 'err');
    send({ id: msg.id, type: 'execResult', status: 'error', error: String(e) });
    setBusy(false);
  }
}

// Boot.
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', connect);
} else {
  connect();
}

// Manual reconnect via panel button.
document.addEventListener('DOMContentLoaded', function () {
  var btn = document.getElementById('btn-reconnect');
  if (btn) {
    btn.addEventListener('click', function () {
      log('Manual reconnect triggered…', 'info');
      var label = document.getElementById('reconnect-label');
      if (label) label.textContent = 'Connecting…';
      if (typeof socket !== 'undefined' && socket) {
        try { socket.close(); } catch (e) {}
      }
      retryCount = 0;
      connect();
      setTimeout(function () {
        var l = document.getElementById('reconnect-label');
        if (l) l.textContent = 'Reconnect';
      }, 5000);
    });
  }
});
