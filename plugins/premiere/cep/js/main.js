/* Drop AI - CEP panel WebSocket client.
 *
 * This script runs in the CEP panel's Chromium instance inside Premiere Pro.
 * It cannot execute ExtendScript directly; instead it relays JSON messages
 * over WebSocket to the Drop AI relay server (127.0.0.1:3040) and runs the
 * JSX payloads with csInterface.evalScript(), which executes them inside
 * Premiere's ExtendScript engine and returns a string.
 */

// The relay server listens on 127.0.0.1:3040 by default.
// The relay port is configurable server-side via the DORK_PREMIERE_RELAY_PORT
// environment variable; this panel URL only has a default baked in.
var RELAY_URL = 'ws://127.0.0.1:3040';
var RELAY_PORT = '3040';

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
  // state: 'connecting' | 'connected' | 'disconnected'
  var dot = $('statusDot');
  if (dot) {
    // Dark-theme panel uses .status-dot; legacy light panel used .dot
    var base = dot.className.indexOf('status-dot') >= 0 ? 'status-dot' : 'dot';
    dot.className = base + (state === 'connected' ? ' connected' : state === 'disconnected' ? ' disconnected' : '');
  }
  var st = $('statusText');
  if (st) st.textContent = text;
  var pt = $('portText');
  if (pt) pt.textContent = ':' + RELAY_PORT;
}

function setBusy(b) {
  busyFlag = b;
  // The EffectsFlow panel HTML has no #busy element — guard the DOM touch:
  // an unguarded access here throws BEFORE evalScript runs, which killed
  // every relay exec (30s timeouts) and wedged busyFlag=true forever.
  var el = $('busy');
  if (el) el.className = 'busy' + (b ? ' on' : '');
}

function backoffMs() {
  var base = BACKOFF_MIN_MS * Math.pow(2, retryCount);
  if (base > BACKOFF_MAX_MS) base = BACKOFF_MAX_MS;
  // small jitter: +/- 25%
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

function connect() {
  setStatus('connecting', 'Connecting\u2026');
  log('Connecting to relay at ' + RELAY_URL + ' \u2026');
  // Never leave a previous socket half-open: it would pong with the same
  // clientId and the relay would kill one of the two in a reconnect loop.
  try { if (socket) socket.close(); } catch (e) {}
  socket = null;
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  try {
    // REAL browser/Chromium WebSocket - not the node "ws" package.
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
    fetchPremiereVersion();
    // Proactive heartbeat: send a pong every 5s so the relay never marks us
    // stale, even if its ping doesn't reach us. This fixes the connect/
    // disconnect flapping seen when pings are lost or delayed.
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(function () {
      if (socket && socket.readyState === 1) { // 1 = OPEN
        send({ id: 'hb-' + Date.now(), type: 'pong', premiere: true, busy: busyFlag, version: cachedVersion, clientId: clientId });
      }
    }, 5000);
  };

  socket.onclose = function () {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    log('Relay connection closed.', 'err');
    scheduleReconnect();
  };

  socket.onerror = function () {
    log('Relay connection error.', 'err');
    // onclose will follow; backoff is driven from there.
  };

  socket.onmessage = function (evt) {
    handleMessage(evt.data);
  };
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

// ---- Panel AI Chat transport ---------------------------------------------
// The panel has no backend token, so chat is relayed through the launcher:
//   panel -> relay : { id, type:'panel-chat', requestId, message, history }
//   relay -> panel : { id, type:'panel-chat-reply', requestId, reply|error }
// Replies are matched by requestId with a 60s timeout. NOTE: the relay's
// protocol validator (packages/common/protocol.js) must allowlist the
// 'panel-chat' / 'panel-chat-reply' types, otherwise the relay drops them
// before they reach the launcher-side chat handler.
var panelChatSeq = 0;
var panelChatPending = {}; // requestId -> { cb, timer }

window.__dropaiChatSend = function (message, history, cb) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    cb({ error: 'not-connected' });
    return;
  }
  var requestId = 'pc-' + Date.now().toString(36) + '-' + (panelChatSeq++);
  var timer = setTimeout(function () {
    delete panelChatPending[requestId];
    cb({ error: 'timeout' });
  }, 60000);
  panelChatPending[requestId] = { cb: cb, timer: timer };
  send({
    id: requestId,
    type: 'panel-chat',
    requestId: requestId,
    message: message,
    history: history || [],
  });
};

window.__dropaiChatReply = function (msg) {
  var requestId = msg && msg.requestId;
  var entry = (typeof requestId === 'string' && requestId) ? panelChatPending[requestId] : null;
  if (!entry) return; // stale or unknown reply (e.g. after a timeout)
  delete panelChatPending[requestId];
  clearTimeout(entry.timer);
  if (msg.error) entry.cb({ error: String(msg.error) });
  else entry.cb({ reply: String(msg.reply || '') });
};

// Fetch app.version once per connection for the pong payload.
function fetchPremiereVersion() {
  try {
    csInterface.evalScript('__dropai.ping()', function (res) {
      try {
        var parsed = JSON.parse(res);
        if (parsed && parsed.version) {
          cachedVersion = String(parsed.version);
          try { window.__dropaiPremiereVersion = cachedVersion; } catch (e) {}
          log('Premiere ' + cachedVersion + ' detected.', 'ok');
          return;
        }
      } catch (e) { /* fall through */ }
      log('Could not read Premiere version.', 'err');
    });
  } catch (e) {
    log('Version probe failed: ' + e, 'err');
  }
}

function handleMessage(data) {
  var msg;
  try {
    msg = JSON.parse(data);
  } catch (e) {
    log('Ignoring non-JSON message.', 'err');
    return;
  }
  // Minimal shape validation: must have string id and string type.
  if (!msg || typeof msg.id !== 'string' || typeof msg.type !== 'string') {
    log('Ignoring malformed message (missing id/type).', 'err');
    return;
  }

  if (msg.type === 'exec') {
    handleExec(msg);
  } else if (msg.type === 'panel-chat-reply') {
    // AI Chat reply from the launcher (see the panel-chat transport above).
    if (typeof window.__dropaiChatReply === 'function') window.__dropaiChatReply(msg);
  } else if (msg.type === 'ping') {
    send({ id: msg.id, type: 'pong', premiere: true, busy: busyFlag, version: cachedVersion, clientId: clientId });
  } else {
    log('Unknown message type: ' + msg.type, 'err');
  }
}

function handleExec(msg) {
  setBusy(true);
  log('exec: ' + String(msg.jsx).slice(0, 80) + (String(msg.jsx).length > 80 ? '\u2026' : ''));
  try {
    csInterface.evalScript(msg.jsx, function (res) {
      // The callback receives a string.
      try {
        var parsed;
        try {
          parsed = JSON.parse(res);
        } catch (e) {
          parsed = null;
        }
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
    // evalScript itself threw.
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

// Expose the panel logger for panel-actions.js
window.__dropaiLog = log;

// Manual reconnect via header button (added for disconnect recovery)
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
