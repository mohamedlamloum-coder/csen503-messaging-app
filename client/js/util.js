/** Small helpers shared by the client modules. */

/**
 * RFC 4122 v4 UUID. crypto.randomUUID() only exists on HTTPS/localhost
 * ("secure contexts"); phones open the app over plain http://192.168..., so we
 * build the UUID from crypto.getRandomValues(), which works everywhere.
 */
export function uuid() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // variant 10
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** document.createElement with attributes and children in one call. */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  // textContent (never innerHTML) => user text can't inject HTML/JS
  for (const c of children.flat()) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}

export function formatTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const DAY_MS = 24 * 60 * 60 * 1000;
const startOfDay = (ts) => new Date(new Date(ts).toDateString()).getTime();

/** "Today", "Yesterday", "Monday", or "3 Dec 2026" — for date separators. */
export function formatDay(ts) {
  if (!ts) return '';
  const diff = Math.round((startOfDay(Date.now()) - startOfDay(ts)) / DAY_MS);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return new Date(ts).toLocaleDateString([], { weekday: 'long' });
  return new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
}

/** Time shown in the chat list: "14:05", "Yesterday" or "03/12". */
export function formatListTime(ts) {
  if (!ts) return '';
  const diff = Math.round((startOfDay(Date.now()) - startOfDay(ts)) / DAY_MS);
  if (diff === 0) return formatTime(ts);
  if (diff === 1) return 'Yesterday';
  return new Date(ts).toLocaleDateString([], { day: '2-digit', month: '2-digit' });
}

/** "just now", "5 min ago", "today at 14:05", "yesterday at 09:12", "3 Dec at 18:00". */
export function formatLastSeen(ts) {
  const sec = Math.round((Date.now() - ts) / 1000);
  if (sec < 60) return 'just now';
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
  const day = formatDay(ts);
  if (day === 'Today' || day === 'Yesterday') return `${day.toLowerCase()} at ${formatTime(ts)}`;
  return `${new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short' })} at ${formatTime(ts)}`;
}

export function initials(name) {
  return String(name || '?')
    .split(/\s+/)
    .filter(Boolean)
    .map((p) => [...p][0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
}

/**
 * Stable colour for a name, so each person keeps the same avatar colour.
 * Hues are limited to 0-50 (red -> orange -> gold) to match the German-flag theme.
 */
export function hueOf(key) {
  let h = 0;
  for (const ch of String(key ?? '')) h = (h * 31 + ch.codePointAt(0)) % 997;
  return h % 51;
}
