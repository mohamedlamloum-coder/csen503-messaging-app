/**
 * UI controller: wires the DOM, the local Store and the active transport.
 * The transport (MCP or SSE) can be switched at runtime from the sidebar;
 * both talk to the same server, so users on different protocols can chat.
 */
import { Api } from './api.js';
import { Store } from './store.js';
import { McpTransport } from './transports/mcp-transport.js';
import { SseTransport } from './transports/sse-transport.js';
import { el, formatTime, initials, uuid } from './util.js';

const RESEND_AFTER_MS = 4000; // re-send an un-ACKed message after this long
const TOKEN_KEY = 'csen503-token';
const PROTOCOL_KEY = 'csen503-protocol';

const $ = (id) => document.getElementById(id);
const api = new Api();

const state = {
  user: null,
  store: null,
  transport: null,
  conversations: new Map(), // id -> conversation
  activeConvId: null,
  online: new Set(),
  lastSentAt: new Map(), // message id -> time we last pushed it to the transport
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
  $('app-view').hidden = true;
  $('auth-view').hidden = false;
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
  $('me-name').textContent = user.displayName;
  $('me-avatar').textContent = initials(user.displayName);
  $('auth-view').hidden = true;
  $('app-view').hidden = false;

  const cachedConvs = JSON.parse(localStorage.getItem(`csen503-convs:${user.username}`) || '[]');
  cachedConvs.forEach((c) => state.conversations.set(c.id, c));
  if (!offline) await refreshConversations().catch(() => {});
  renderConversations();
  renderChat();

  $('protocol-select').value = localStorage.getItem(PROTOCOL_KEY) || 'mcp';
  useTransport($('protocol-select').value);
}

async function refreshConversations() {
  const list = await api.conversations();
  state.conversations = new Map(list.map((c) => [c.id, c]));
  localStorage.setItem(`csen503-convs:${state.user.username}`, JSON.stringify(list));
  renderConversations();
}

// ======================= transport =======================

const handlers = {
  onStatus(s) {
    $('status-dot').className = `dot ${s}`;
    $('status-text').textContent = s;
  },
  onReady() {
    refreshConversations().catch(() => {});
    flushOutbox(true);
  },
  onMessage(m, fromStream) {
    const isNew = state.store.addMessage(m, fromStream);
    if (!state.conversations.has(m.convId)) refreshConversations().catch(() => {});
    if (isNew && m.from !== state.user.username && (m.convId !== state.activeConvId || document.hidden)) {
      state.store.bumpUnread(m.convId);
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
      renderConversations();
      renderChatHeader();
    } else if (type === 'conversation') {
      state.conversations.set(data.id, data);
      localStorage.setItem(`csen503-convs:${state.user.username}`, JSON.stringify([...state.conversations.values()]));
      renderConversations();
    }
  },
  onRtt(ms) {
    $('rtt').textContent = `${ms} ms`;
  },
  onAuthError() {
    signOut();
  },
};

function useTransport(name) {
  state.transport?.close();
  state.lastSentAt.clear();
  state.transport = name === 'sse' ? new SseTransport(handlers, api) : new McpTransport(handlers);
  $('rtt').textContent = '';
  state.transport.connect(api.token, () => state.store.lastSeq);
  localStorage.setItem(PROTOCOL_KEY, name);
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

// ======================= sending =======================

$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('composer-input');
  const body = input.value.trim();
  if (!body || state.activeConvId == null) return;
  const pending = { id: uuid(), convId: state.activeConvId, body, clientTs: Date.now(), from: state.user.username };
  state.store.queue(pending); // shown immediately, even when offline
  input.value = '';
  autoGrow();
  renderChat(true);
  renderConversations();
  flushOutbox(true);
});

const input = $('composer-input');
input.addEventListener('keydown', (e) => {
  // Enter sends on desktop; on phones the on-screen "send" key does the same.
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});
input.addEventListener('input', autoGrow);
function autoGrow() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
}

// ======================= rendering =======================

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderConversations();
    renderChat();
  });
}

function convTitle(c) {
  if (c.kind === 'group') return c.name;
  const other = c.members.find((m) => m.username !== state.user.username);
  return other?.displayName ?? other?.username ?? 'Chat';
}

function otherMember(c) {
  return c.kind === 'direct' ? c.members.find((m) => m.username !== state.user.username) : null;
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
      const other = otherMember(c);
      const isOnline = other ? state.online.has(other.username) : false;
      const preview = last ? `${c.kind === 'group' && last.from ? `${last.from}: ` : ''}${last.body}` : c.kind === 'group' ? `${c.members.length} members` : 'No messages yet';
      return el(
        'li',
        { class: `conv ${c.id === state.activeConvId ? 'active' : ''}`, onclick: () => openConversation(c.id) },
        el('span', { class: `avatar ${c.kind}` }, c.kind === 'group' ? '#' : initials(convTitle(c)), isOnline ? el('span', { class: 'online-dot' }) : ''),
        el('div', { class: 'conv-text' }, el('strong', {}, convTitle(c)), el('span', { class: 'muted small ellipsis' }, preview)),
        unread ? el('span', { class: 'badge' }, unread) : '',
      );
    }),
  );
}

function openConversation(id) {
  state.activeConvId = id;
  state.store.clearUnread(id);
  document.body.classList.add('chat-open');
  renderConversations();
  renderChat(true);
  $('composer-input').focus({ preventScroll: true });
}

$('back-btn').addEventListener('click', () => {
  document.body.classList.remove('chat-open');
  state.activeConvId = null;
  renderConversations();
  renderChat();
});

function renderChatHeader() {
  const c = state.conversations.get(state.activeConvId);
  $('chat-name').textContent = c ? convTitle(c) : 'Select a chat';
  if (!c) return ($('chat-sub').textContent = '');
  if (c.kind === 'group') {
    const on = c.members.filter((m) => state.online.has(m.username)).length;
    $('chat-sub').textContent = `${c.members.map((m) => m.username).join(', ')} · ${on} online`;
  } else {
    const other = otherMember(c);
    $('chat-sub').textContent = other && state.online.has(other.username) ? 'online' : 'offline';
  }
}

function renderChat(forceScroll = false) {
  renderChatHeader();
  const box = $('messages');
  const c = state.conversations.get(state.activeConvId);
  $('composer').hidden = !c;
  if (!c) return box.replaceChildren(el('li', { class: 'muted center empty' }, 'Choose a chat on the left'));

  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const msgs = state.store.messagesFor(c.id);
  box.replaceChildren(
    ...msgs.map((m) => {
      const mine = m.from === state.user.username;
      const status = m.failed ? `⚠ ${m.failed}` : m.pending ? '🕓' : mine ? '✓' : '';
      return el(
        'li',
        { class: `msg ${mine ? 'mine' : 'theirs'} ${m.pending ? 'pending' : ''} ${m.failed ? 'failed' : ''}` },
        c.kind === 'group' && !mine ? el('span', { class: 'sender' }, m.from) : '',
        el('span', { class: 'body' }, m.body),
        el('span', { class: 'meta' }, formatTime(m.serverTs ?? m.clientTs), status ? ` ${status}` : ''),
      );
    }),
  );
  if (msgs.length === 0) box.append(el('li', { class: 'muted center empty' }, 'Say hi 👋'));
  if (forceScroll || nearBottom) box.scrollTop = box.scrollHeight;
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.activeConvId != null) {
    state.store.clearUnread(state.activeConvId);
    renderConversations();
  }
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
        ? others.map((u) =>
            el(
              'li',
              {},
              el(
                'label',
                { class: 'pick' },
                el('input', { type: 'checkbox', value: u.username }),
                el('span', { class: 'avatar small' }, initials(u.displayName)),
                el('span', {}, u.displayName, el('span', { class: 'muted small' }, ` @${u.username}`)),
                online.includes(u.username) ? el('span', { class: 'online-dot static' }) : '',
              ),
            ),
          )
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
