/**
 * UI controller: wires the DOM, the local Store and the active transport.
 * The transport (MCP or SSE) can be switched at runtime from the sidebar;
 * both talk to the same server, so users on different protocols can chat.
 *
 * UI features: typing indicator, ✓ / ✓✓ / blue ✓✓ ticks (stored / delivered /
 * read), connection banner, in-app alerts (toast + sound + vibration + unread
 * count in the tab title), last seen, date separators, "new messages" button.
 */
import { Api } from './api.js';
import { Store } from './store.js';
import { McpTransport } from './transports/mcp-transport.js';
import { SseTransport } from './transports/sse-transport.js';
import { el, formatTime, formatDay, formatListTime, formatLastSeen, initials, hueOf, uuid } from './util.js';
import { Alerts } from './alerts.js';

const RESEND_AFTER_MS = 4000; // re-send an un-ACKed message after this long
const TYPING_SEND_EVERY_MS = 2500; // while typing, repeat "typing" at most this often
const TYPING_IDLE_MS = 3000; // no key press for this long => "stopped typing"
const TYPING_SHOW_MS = 6000; // receiver hides the indicator if no update arrives
const GROUP_GAP_MS = 5 * 60 * 1000; // same sender within 5 min => grouped bubbles
const TOKEN_KEY = 'csen503-token';
const PROTOCOL_KEY = 'csen503-protocol';
const TITLE = 'LAN Chat';
const isTouch = matchMedia('(pointer: coarse)').matches;

const $ = (id) => document.getElementById(id);
const api = new Api();
const alerts = new Alerts();

const state = {
  user: null,
  store: null,
  transport: null,
  conversations: new Map(), // id -> conversation (members carry deliveredSeq/readSeq)
  activeConvId: null,
  online: new Set(),
  lastSeen: {}, // username -> timestamp
  typing: new Map(), // convId -> Map(username -> {name, until})
  lastSentAt: new Map(), // message id -> time we last pushed it to the transport
  receiptsSent: new Map(), // "convId:kind" -> highest seq already confirmed
  status: 'offline',
  everOnline: false, // reached "online" at least once since the page loaded
  lostConnection: false, // went offline/connecting after being online
  syncedWhileAway: 0, // new messages that arrived through the reconnect sync
  newBelow: 0, // new messages under the current scroll position
};

// ======================= authentication =======================

let authMode = 'login';
document.querySelectorAll('#auth-form .tab').forEach((tab) =>
  tab.addEventListener('click', () => {
    authMode = tab.dataset.mode;
    document.querySelectorAll('#auth-form .tab').forEach((t) => t.classList.toggle('active', t === tab));
    document.querySelector('.register-only').hidden = authMode !== 'register';
    $('auth-submit').textContent = authMode === 'login' ? 'Log in' : 'Create account';
    $('auth-error').textContent = '';
  }),
);

$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $('auth-error').textContent = '';
  try {
    const res =
      authMode === 'login'
        ? await api.login(f.get('username'), f.get('password'))
        : await api.register(f.get('username'), f.get('displayName'), f.get('password'));
    localStorage.setItem(TOKEN_KEY, res.token);
    api.token = res.token;
    await start(res.user);
  } catch (err) {
    $('auth-error').textContent = err.message;
  }
});

$('logout-btn').addEventListener('click', async () => {
  await api.logout().catch(() => {});
  signOut();
});

function signOut() {
  state.transport?.close();
  state.transport = null;
  localStorage.removeItem(TOKEN_KEY);
  api.token = null;
  state.user = null;
  state.conversations.clear();
  state.activeConvId = null;
  state.everOnline = false;
  document.body.classList.remove('chat-open');
  $('conn-banner').hidden = true;
  $('app-view').hidden = true;
  $('auth-view').hidden = false;
  document.title = TITLE;
}

// ======================= start-up =======================

async function boot() {
  const token = localStorage.getItem(TOKEN_KEY);
  if (token) {
    api.token = token;
    try {
      return await start(await api.me());
    } catch (err) {
      if (err.status !== 401) {
        // server unreachable: still open the app from the local cache
        const cachedUser = JSON.parse(localStorage.getItem('csen503-user') || 'null');
        if (cachedUser) return start(cachedUser, { offline: true });
      }
    }
  }
  signOut();
}

async function start(user, { offline = false } = {}) {
  state.user = user;
  localStorage.setItem('csen503-user', JSON.stringify(user));
  state.store = new Store(user.username);
  state.receiptsSent.clear();
  $('me-name').textContent = user.displayName;
  setAvatar($('me-avatar'), user.displayName, user.username);
  $('auth-view').hidden = true;
  $('app-view').hidden = false;
  renderInstallTip();
  renderMuteButton();

  const cachedConvs = JSON.parse(localStorage.getItem(`csen503-convs:${user.username}`) || '[]');
  cachedConvs.forEach((c) => state.conversations.set(c.id, c));
  if (!offline) await refreshConversations().catch(() => {});
  renderAll();

  $('protocol-select').value = localStorage.getItem(PROTOCOL_KEY) || 'mcp';
  useTransport($('protocol-select').value);
}

async function refreshConversations() {
  const list = await api.conversations();
  state.conversations = new Map(list.map((c) => [c.id, c]));
  saveConversations();
  // what the server already knows we received/read => don't send it again
  for (const c of list) {
    const me = c.members.find((m) => m.username === state.user.username);
    if (!me) continue;
    bumpSent(c.id, 'delivered', me.deliveredSeq ?? 0);
    bumpSent(c.id, 'read', me.readSeq ?? 0);
  }
  scheduleRender();
}

function saveConversations() {
  localStorage.setItem(`csen503-convs:${state.user.username}`, JSON.stringify([...state.conversations.values()]));
}

// ======================= transport =======================

const handlers = {
  onStatus(s) {
    if (s !== 'online' && state.everOnline && !state.lostConnection) {
      state.lostConnection = true;
      state.syncedWhileAway = 0;
    }
    state.status = s;
    $('status-dot').className = `dot ${s}`;
    $('status-text').textContent = s;
    renderBanner();
    renderLatency();
  },
  onReady() {
    const reconnected = state.lostConnection;
    const synced = state.syncedWhileAway;
    const queued = state.store.outbox.length;
    state.everOnline = true;
    state.lostConnection = false;
    state.syncedWhileAway = 0;
    if (reconnected) {
      const parts = ['Back online'];
      if (synced) parts.push(`${synced} missed message${synced > 1 ? 's' : ''} synced`);
      if (queued) parts.push(`sending ${queued} queued`);
      showBanner('ok', `✅ ${parts.join(' · ')}`, 3500);
      if (synced && !alerts.muted) alerts.ping();
    } else renderBanner();
    refreshConversations().catch(() => {});
    flushOutbox(true);
    syncReceipts();
  },
  onMessage(m, fromStream) {
    const isNew = state.store.addMessage(m, fromStream);
    if (!state.conversations.has(m.convId)) refreshConversations().catch(() => {});
    const fromOther = m.from !== state.user.username;
    if (isNew && fromOther) {
      clearTyping(m.convId, m.from);
      const visible = m.convId === state.activeConvId && !document.hidden;
      if (!visible) state.store.bumpUnread(m.convId);
      if (state.transport && !state.transport.ready) state.syncedWhileAway++; // part of the reconnect sync
      else if (!visible) notify(m);
      if (m.convId === state.activeConvId && !isNearBottom()) state.newBelow++;
    }
    scheduleRender();
  },
  onAck(id, { seq, serverTs }) {
    const local = state.store.messages.get(id);
    if (local?.pending) state.store.addMessage({ ...local, seq, serverTs, from: state.user.username }, false);
    state.lastSentAt.delete(id);
    scheduleRender();
  },
  onSendError(id, reason) {
    const m = state.store.messages.get(id);
    if (m) {
      m.failed = reason;
      m.pending = false;
      state.store.outbox = state.store.outbox.filter((p) => p.id !== id);
      state.store.save();
      scheduleRender();
    }
  },
  onEvent(type, data) {
    if (type === 'presence') {
      state.online = new Set(data.online);
      state.lastSeen = data.lastSeen ?? state.lastSeen;
      scheduleRender();
    } else if (type === 'conversation') {
      state.conversations.set(data.id, data);
      saveConversations();
      scheduleRender();
    } else if (type === 'typing') {
      if (data.typing) {
        if (!state.typing.has(data.convId)) state.typing.set(data.convId, new Map());
        state.typing.get(data.convId).set(data.username, { name: data.displayName || data.username, until: Date.now() + TYPING_SHOW_MS });
      } else clearTyping(data.convId, data.username);
      scheduleRender();
    } else if (type === 'receipt') {
      const c = state.conversations.get(data.convId);
      const member = c?.members.find((m) => m.username === data.username);
      if (member) {
        member.deliveredSeq = Math.max(member.deliveredSeq ?? 0, data.deliveredSeq);
        member.readSeq = Math.max(member.readSeq ?? 0, data.readSeq);
        saveConversations();
        scheduleRender();
      }
    }
  },
  onRtt(ms) {
    state.rtt = ms;
    $('rtt').textContent = `${ms} ms`;
    renderLatency();
  },
  onAuthError() {
    signOut();
  },
};

function useTransport(name) {
  state.transport?.close();
  state.lastSentAt.clear();
  state.rtt = null;
  state.everOnline = false; // a protocol switch is not a "reconnect"
  state.lostConnection = false;
  state.transport = name === 'sse' ? new SseTransport(handlers, api) : new McpTransport(handlers);
  $('rtt').textContent = '';
  state.transport.connect(api.token, () => state.store.lastSeq);
  localStorage.setItem(PROTOCOL_KEY, name);
  renderLatency();
}

$('protocol-select').addEventListener('change', (e) => useTransport(e.target.value));

/**
 * Pushes queued messages to the server. A message stays in the outbox until
 * its ACK arrives, and is re-sent if no ACK came within RESEND_AFTER_MS —
 * safe because the server ignores ids it has already stored.
 */
function flushOutbox(force = false) {
  if (!state.transport) return;
  const now = Date.now();
  for (const p of state.store.outbox) {
    const last = state.lastSentAt.get(p.id) ?? 0;
    if (!force && now - last < RESEND_AFTER_MS) continue;
    if (state.transport.send(p)) state.lastSentAt.set(p.id, now);
  }
}
setInterval(() => flushOutbox(), 1000);

// ======================= receipts (✓✓) =======================

function bumpSent(convId, kind, seq) {
  const key = `${convId}:${kind}`;
  if ((state.receiptsSent.get(key) ?? 0) < seq) state.receiptsSent.set(key, seq);
}

/**
 * Tell the server how far we got in every conversation:
 *   delivered = highest seq from others that reached this device
 *   read      = same, but only for the chat that is open on screen right now
 * One number per conversation (seq is ordered), only sent when it grows.
 */
function syncReceipts() {
  if (!state.transport?.ready || !state.user) return;
  for (const c of state.conversations.values()) {
    let maxOther = 0;
    for (const m of state.store.messagesFor(c.id)) {
      if (!m.pending && m.from !== state.user.username && m.seq > maxOther) maxOther = m.seq;
    }
    if (!maxOther) continue;
    const send = (kind) => {
      if ((state.receiptsSent.get(`${c.id}:${kind}`) ?? 0) >= maxOther) return;
      if (state.transport.sendReceipt(c.id, kind, maxOther)) bumpSent(c.id, kind, maxOther);
    };
    send('delivered');
    if (c.id === state.activeConvId && !document.hidden) send('read');
  }
}

/** ✓ stored on the server · ✓✓ on every recipient's device · blue ✓✓ seen by all */
function tickFor(m, c) {
  const others = c.members.filter((x) => x.username !== state.user.username);
  if (!others.length || m.seq == null) return { text: '✓', cls: '' };
  if (others.every((o) => (o.readSeq ?? 0) >= m.seq)) return { text: '✓✓', cls: 'read' };
  if (others.every((o) => (o.deliveredSeq ?? 0) >= m.seq)) return { text: '✓✓', cls: '' };
  return { text: '✓', cls: '' };
}

// ======================= sending & typing =======================

$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const body = input.value.trim();
  if (!body || state.activeConvId == null) return;
  const pending = { id: uuid(), convId: state.activeConvId, body, clientTs: Date.now(), from: state.user.username };
  state.store.queue(pending); // shown immediately, even when offline
  input.value = '';
  autoGrow();
  stopTyping();
  state.newBelow = 0;
  renderChat(true);
  renderConversations();
  flushOutbox(true);
  if (state.status !== 'online') renderBanner(); // "1 message will send when you're back"
  if (isTouch) input.focus(); // keep the keyboard open on phones
});

const input = $('composer-input');
input.addEventListener('keydown', (e) => {
  // Desktop: Enter sends, Shift+Enter = new line.
  // Phones: Enter always adds a new line (multi-line messages); the ➤ button sends.
  if (e.key === 'Enter' && !e.shiftKey && !isTouch && !e.isComposing) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});
input.addEventListener('input', () => {
  autoGrow();
  if (input.value.trim()) startTyping();
  else stopTyping();
});
input.addEventListener('blur', () => stopTyping());
function autoGrow() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
}

const typingOut = { convId: null, lastSent: 0, idleTimer: null };
function startTyping() {
  const convId = state.activeConvId;
  if (convId == null || !state.transport) return;
  if (typingOut.convId !== convId || Date.now() - typingOut.lastSent > TYPING_SEND_EVERY_MS) {
    if (typingOut.convId != null && typingOut.convId !== convId) state.transport.sendTyping(typingOut.convId, false);
    state.transport.sendTyping(convId, true);
    typingOut.convId = convId;
    typingOut.lastSent = Date.now();
  }
  clearTimeout(typingOut.idleTimer);
  typingOut.idleTimer = setTimeout(stopTyping, TYPING_IDLE_MS);
}
function stopTyping() {
  clearTimeout(typingOut.idleTimer);
  if (typingOut.convId != null) state.transport?.sendTyping(typingOut.convId, false);
  typingOut.convId = null;
  typingOut.lastSent = 0;
}

function clearTyping(convId, username) {
  state.typing.get(convId)?.delete(username);
}
/** Names currently typing in a conversation (expired entries removed). */
function typingNames(convId) {
  const map = state.typing.get(convId);
  if (!map) return [];
  const now = Date.now();
  for (const [u, t] of map) if (t.until < now) map.delete(u);
  return [...map.values()].map((t) => t.name);
}
// expire stale typing indicators and refresh "last seen 3 min ago"
setInterval(() => {
  if (!state.user) return;
  const anyTyping = [...state.typing.values()].some((m) => m.size > 0);
  if (anyTyping) scheduleRender();
  else renderChatHeader();
}, 2000);

// ======================= in-app alerts =======================

function notify(m) {
  const c = state.conversations.get(m.convId);
  const sender = c?.members.find((x) => x.username === m.from);
  const senderName = sender?.displayName ?? m.from;
  const title = c ? (c.kind === 'group' ? `${senderName} · ${c.name}` : senderName) : senderName;
  alerts.message({
    title,
    body: m.body,
    avatar: { text: c?.kind === 'group' ? initials(c.name) : initials(senderName), hue: hueOf(c?.kind === 'group' ? c.name : m.from) },
    onClick: () => c && openConversation(c.id),
  });
}

$('mute-btn').addEventListener('click', () => {
  alerts.setMuted(!alerts.muted);
  renderMuteButton();
});
function renderMuteButton() {
  $('mute-btn').textContent = alerts.muted ? '🔕' : '🔔';
  $('mute-btn').title = alerts.muted ? 'Alerts off (tap to turn on)' : 'Alerts on: sound, vibration, pop-up';
}

// ======================= connection banner =======================

let bannerTimer = null;
function showBanner(kind, text, hideAfterMs) {
  clearTimeout(bannerTimer);
  const b = $('conn-banner');
  b.className = `conn-banner ${kind}`;
  b.textContent = text;
  b.hidden = false;
  if (hideAfterMs) bannerTimer = setTimeout(() => (b.hidden = true), hideAfterMs);
}
function renderBanner() {
  if (!state.user) return;
  const queued = state.store.outbox.length;
  const waiting = queued ? ` — ${queued} message${queued > 1 ? 's' : ''} will send when you're back` : ' — messages will send when you\'re back';
  if (state.status === 'offline' && (state.everOnline || !navigator.onLine)) showBanner('bad', `📴 You're offline${waiting}`);
  else if (state.status === 'connecting' && state.everOnline) showBanner('warn', '🔄 Reconnecting…');
  else if (state.status !== 'online' && !state.everOnline) {
    // first connection: only complain if it takes a while
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => state.status !== 'online' && showBanner('warn', '🔄 Connecting to the server…'), 1500);
  } else if (!$('conn-banner').classList.contains('ok')) $('conn-banner').hidden = true;
}

// ======================= rendering =======================

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderAll();
  });
}
function renderAll() {
  if (!state.user) return;
  renderConversations();
  renderChat();
  renderTitle();
  if (state.status !== 'online') renderBanner();
  syncReceipts();
}

function renderTitle() {
  const total = Object.values(state.store.unread).reduce((s, n) => s + n, 0);
  document.title = total ? `(${total}) ${TITLE}` : TITLE;
}

function convTitle(c) {
  if (c.kind === 'group') return c.name;
  const other = otherMember(c);
  return other?.displayName ?? other?.username ?? 'Chat';
}
function otherMember(c) {
  return c.kind === 'direct' ? c.members.find((m) => m.username !== state.user.username) : null;
}
function displayNameOf(c, username) {
  return c.members.find((m) => m.username === username)?.displayName ?? username;
}

function setAvatar(node, name, key, group = false) {
  node.textContent = group ? initials(name) || '#' : initials(name);
  node.style.setProperty('--h', hueOf(key ?? name));
}
function avatarFor(c, extraClass = '') {
  const other = otherMember(c);
  const node = el('span', { class: `avatar ${c.kind} ${extraClass}` });
  setAvatar(node, convTitle(c), c.kind === 'group' ? c.name : other?.username, c.kind === 'group');
  if (other && state.online.has(other.username)) node.append(el('span', { class: 'online-dot' }));
  return node;
}

function renderConversations() {
  const list = $('conv-list');
  const convs = [...state.conversations.values()].sort((a, b) => {
    const la = state.store.lastMessageOf(a.id);
    const lb = state.store.lastMessageOf(b.id);
    return (lb?.serverTs ?? lb?.clientTs ?? b.id) - (la?.serverTs ?? la?.clientTs ?? a.id);
  });
  $('conv-empty').hidden = convs.length > 0;
  list.replaceChildren(
    ...convs.map((c) => {
      const last = state.store.lastMessageOf(c.id);
      const unread = state.store.unread[c.id];
      const typers = typingNames(c.id);
      let preview;
      if (typers.length) {
        preview = el('span', { class: 'typing-text' }, c.kind === 'group' ? `${typers[0]} is typing…` : 'typing…');
      } else if (last) {
        const mine = last.from === state.user.username;
        const tick = mine ? (last.pending ? '🕓 ' : '') : '';
        const t = mine && !last.pending ? tickFor(last, c) : null;
        preview = el(
          'span',
          {},
          t ? el('span', { class: `tick ${t.cls}` }, `${t.text} `) : tick,
          c.kind === 'group' && !mine ? `${displayNameOf(c, last.from)}: ` : mine && c.kind === 'group' ? 'You: ' : '',
          last.body.replace(/\s+/g, ' '),
        );
      } else preview = c.kind === 'group' ? `${c.members.length} members` : 'Tap to start chatting';
      return el(
        'li',
        { class: `conv ${c.id === state.activeConvId ? 'active' : ''} ${unread ? 'unread' : ''}`, onclick: () => openConversation(c.id) },
        avatarFor(c),
        el(
          'div',
          { class: 'conv-text' },
          el('div', { class: 'conv-top' }, el('strong', { class: 'ellipsis' }, convTitle(c)), el('span', { class: 'conv-time' }, last ? formatListTime(last.serverTs ?? last.clientTs) : '')),
          el('div', { class: 'conv-bottom' }, el('span', { class: 'muted small ellipsis preview' }, preview), unread ? el('span', { class: 'badge' }, unread) : ''),
        ),
      );
    }),
  );
}

function openConversation(id) {
  if (state.activeConvId !== id) stopTyping();
  state.activeConvId = id;
  state.newBelow = 0;
  state.store.clearUnread(id);
  document.body.classList.add('chat-open');
  renderConversations();
  renderChat(true);
  renderTitle();
  syncReceipts();
  if (!isTouch) $('composer-input').focus({ preventScroll: true });
}

$('back-btn').addEventListener('click', () => {
  stopTyping();
  document.body.classList.remove('chat-open');
  state.activeConvId = null;
  renderAll();
});

function renderChatHeader() {
  const c = state.conversations.get(state.activeConvId);
  const avatar = $('chat-avatar');
  avatar.hidden = !c;
  if (c) avatar.replaceWith(Object.assign(avatarFor(c), { id: 'chat-avatar' }));
  $('chat-name').textContent = c ? convTitle(c) : 'Select a chat';
  const sub = $('chat-sub');
  sub.className = 'muted small';
  if (!c) return (sub.textContent = '');
  const typers = typingNames(c.id);
  if (typers.length) {
    sub.className = 'small typing-text';
    sub.textContent =
      c.kind === 'direct' ? 'typing…' : typers.length === 1 ? `${typers[0]} is typing…` : `${typers.slice(0, 2).join(' and ')} are typing…`;
  } else if (c.kind === 'group') {
    const on = c.members.filter((m) => state.online.has(m.username)).length;
    sub.textContent = `${c.members.map((m) => m.displayName || m.username).join(', ')} · ${on} online`;
  } else {
    const other = otherMember(c);
    if (other && state.online.has(other.username)) {
      sub.className = 'small online-text';
      sub.textContent = 'online';
    } else sub.textContent = other && state.lastSeen[other.username] ? `last seen ${formatLastSeen(state.lastSeen[other.username])}` : 'offline';
  }
}

function renderLatency() {
  const badge = $('latency');
  const proto = state.transport?.name === 'sse' ? 'SSE' : 'MCP';
  if (state.status !== 'online') {
    badge.className = 'latency bad';
    badge.textContent = `${proto} · ${state.status}`;
  } else {
    const rtt = state.rtt;
    badge.className = `latency ${rtt == null ? '' : rtt < 60 ? 'good' : rtt < 250 ? 'ok' : 'bad'}`;
    badge.textContent = rtt == null ? `${proto} · …` : `${proto} · ${rtt} ms`;
  }
  badge.title = `${state.transport?.label ?? ''} — round-trip time to the server`;
}

const box = $('messages');
const animated = new Set(); // message ids already drawn once
function isNearBottom() {
  return box.scrollHeight - box.scrollTop - box.clientHeight < 80;
}
box.addEventListener('scroll', () => {
  if (isNearBottom() && state.newBelow) {
    state.newBelow = 0;
    renderJumpButton();
  }
});
$('jump-btn').addEventListener('click', () => {
  state.newBelow = 0;
  box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
  renderJumpButton();
});
function renderJumpButton() {
  const btn = $('jump-btn');
  btn.hidden = !state.newBelow;
  btn.textContent = `↓ ${state.newBelow} new message${state.newBelow > 1 ? 's' : ''}`;
}

function renderChat(forceScroll = false) {
  renderChatHeader();
  const c = state.conversations.get(state.activeConvId);
  $('composer').hidden = !c;
  if (!c) {
    renderJumpButton();
    return box.replaceChildren(el('li', { class: 'muted center empty' }, el('div', { class: 'empty-icon' }, '💬'), 'Choose a chat to start messaging'));
  }

  const nearBottom = isNearBottom();
  const msgs = state.store.messagesFor(c.id);
  const items = [];
  let prev = null;
  for (const m of msgs) {
    const ts = m.serverTs ?? m.clientTs;
    const day = formatDay(ts);
    if (!prev || formatDay(prev.serverTs ?? prev.clientTs) !== day) {
      items.push(el('li', { class: 'day-sep' }, el('span', {}, day)));
      prev = null;
    }
    const mine = m.from === state.user.username;
    const cont = prev && prev.from === m.from && ts - (prev.serverTs ?? prev.clientTs) < GROUP_GAP_MS;
    let status = '';
    if (m.failed) status = el('span', { class: 'tick' }, ` ⚠ ${m.failed}`);
    else if (m.pending) status = el('span', { class: 'tick', title: 'Waiting to be sent' }, ' 🕓');
    else if (mine) {
      const t = tickFor(m, c);
      status = el('span', { class: `tick ${t.cls}`, title: t.cls ? 'Read' : t.text === '✓✓' ? 'Delivered' : 'Sent to server' }, ` ${t.text}`);
    }
    const fresh = !animated.has(m.id); // slide-in animation only the first time a bubble is drawn
    animated.add(m.id);
    items.push(
      el(
        'li',
        { class: `msg ${mine ? 'mine' : 'theirs'} ${cont ? 'cont' : ''} ${fresh ? 'fresh' : ''} ${m.pending ? 'pending' : ''} ${m.failed ? 'failed' : ''}` },
        c.kind === 'group' && !mine && !cont ? el('span', { class: 'sender', style: `--h:${hueOf(m.from)}` }, displayNameOf(c, m.from)) : '',
        el('span', { class: 'body' }, m.body),
        el('span', { class: 'meta' }, formatTime(ts), status),
      ),
    );
    prev = m;
  }
  const typers = typingNames(c.id);
  if (typers.length) {
    items.push(el('li', { class: 'msg theirs typing-bubble', title: `${typers.join(', ')} typing` }, el('span', { class: 'dots' }, el('i'), el('i'), el('i'))));
  }
  if (msgs.length === 0) items.push(el('li', { class: 'muted center empty' }, el('div', { class: 'empty-icon' }, '👋'), `Say hi to ${convTitle(c)}`));
  box.replaceChildren(...items);
  if (forceScroll || nearBottom) {
    box.scrollTop = box.scrollHeight;
    state.newBelow = 0;
  }
  renderJumpButton();
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.activeConvId != null) {
    state.store.clearUnread(state.activeConvId);
    renderAll();
  }
});

// ======================= "add to home screen" tip =======================

function renderInstallTip() {
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const dismissed = localStorage.getItem('csen503-install-tip') === 'hidden';
  const tip = $('install-tip');
  tip.hidden = standalone || dismissed || !isTouch;
  if (tip.hidden) return;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  $('install-how').textContent = ios ? 'Tap Share ⬆️ then "Add to Home Screen".' : 'Open the browser menu ⋮ then "Add to Home screen".';
}
$('install-close').addEventListener('click', () => {
  localStorage.setItem('csen503-install-tip', 'hidden');
  $('install-tip').hidden = true;
});

// ======================= new chat dialog =======================

let dialogKind = 'direct';
const dialog = $('new-chat-dialog');

$('new-chat-btn').addEventListener('click', async () => {
  $('dialog-error').textContent = '';
  $('group-name').value = '';
  setDialogKind('direct');
  $('user-pick').replaceChildren(el('li', { class: 'muted' }, 'Loading…'));
  dialog.showModal();
  try {
    const { users, online } = await api.users();
    const others = users.filter((u) => u.username.toLowerCase() !== state.user.username.toLowerCase());
    $('user-pick').replaceChildren(
      ...(others.length
        ? others.map((u) => {
            const av = el('span', { class: 'avatar small' });
            setAvatar(av, u.displayName, u.username);
            return el(
              'li',
              {},
              el(
                'label',
                { class: 'pick' },
                el('input', { type: 'checkbox', value: u.username }),
                av,
                el('span', {}, u.displayName, el('span', { class: 'muted small' }, ` @${u.username}`)),
                online.includes(u.username) ? el('span', { class: 'online-dot static', title: 'online' }) : '',
              ),
            );
          })
        : [el('li', { class: 'muted' }, 'No other users yet — register another account on a second phone.')]),
    );
  } catch (err) {
    $('dialog-error').textContent = err.message;
  }
});

function setDialogKind(kind) {
  dialogKind = kind;
  dialog.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.kind === kind));
  dialog.querySelectorAll('.group-only').forEach((n) => (n.hidden = kind !== 'group'));
  dialog.classList.toggle('direct-mode', kind === 'direct');
  $('pick-hint').textContent = kind === 'direct' ? 'Pick a person:' : 'Pick members:';
}
dialog.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => setDialogKind(t.dataset.kind)));
$('dialog-cancel').addEventListener('click', () => dialog.close());

// Direct mode: tapping a person immediately opens the chat.
$('user-pick').addEventListener('change', async (e) => {
  if (dialogKind !== 'direct' || !e.target.checked) return;
  try {
    const conv = await api.createDirect(e.target.value);
    state.conversations.set(conv.id, conv);
    dialog.close();
    openConversation(conv.id);
  } catch (err) {
    e.target.checked = false;
    $('dialog-error').textContent = err.message;
  }
});

$('new-chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (dialogKind !== 'group') return;
  const members = [...$('user-pick').querySelectorAll('input:checked')].map((i) => i.value);
  try {
    const conv = await api.createGroup($('group-name').value, members);
    state.conversations.set(conv.id, conv);
    dialog.close();
    openConversation(conv.id);
  } catch (err) {
    $('dialog-error').textContent = err.message;
  }
});

boot();
