/**
 * In-app alerts for messages that arrive while you are in another chat or
 * another tab: a pop-up card at the top, a short sound and a vibration.
 *
 * Why not system notifications? Browsers only allow the Notification API and
 * service workers on HTTPS ("secure contexts"); phones reach this server over
 * plain http://<laptop-ip>, so those APIs are blocked. Everything here works
 * over plain HTTP. (Vibration works on Android; iPhones ignore it.)
 */
import { el } from './util.js';

const MUTE_KEY = 'csen503-muted';
const TOAST_MS = 4500;

export class Alerts {
  constructor() {
    this.muted = localStorage.getItem(MUTE_KEY) === '1';
    this.audio = null;
    // Browsers only allow sound after the user has touched the page once.
    const unlock = () => {
      try {
        this.audio ??= new (window.AudioContext || window.webkitAudioContext)();
        this.audio.resume?.();
      } catch {
        /* no Web Audio */
      }
    };
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock);
  }

  setMuted(muted) {
    this.muted = muted;
    localStorage.setItem(MUTE_KEY, muted ? '1' : '0');
    if (!muted) this.ping();
  }

  /** A new message: pop-up + sound + vibration (unless muted). */
  message({ title, body, avatar, onClick }) {
    if (this.muted) return;
    this.ping();
    // browsers refuse vibration until the user has touched the page once
    if (navigator.userActivation?.hasBeenActive ?? true) navigator.vibrate?.([60, 40, 60]);
    this.toast({ title, body, avatar, onClick });
  }

  /** Two short soft tones, generated on the fly (no sound file needed). */
  ping() {
    const ctx = this.audio;
    if (!ctx || ctx.state !== 'running') return;
    const now = ctx.currentTime;
    [880, 1320].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const t = now + i * 0.11;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.18, t + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.18);
    });
  }

  toast({ title, body, avatar, onClick }) {
    const host = document.getElementById('toast');
    clearTimeout(this.toastTimer);
    const av = el('span', { class: 'avatar small', style: `--h:${avatar?.hue ?? 170}` }, avatar?.text ?? '💬');
    const card = el(
      'button',
      {
        class: 'toast-card',
        type: 'button',
        onclick: () => {
          host.hidden = true;
          onClick?.();
        },
      },
      av,
      el('span', { class: 'toast-text' }, el('strong', { class: 'ellipsis' }, title), el('span', { class: 'ellipsis' }, body.replace(/\s+/g, ' '))),
    );
    host.replaceChildren(card);
    host.hidden = false;
    host.classList.remove('show');
    void host.offsetWidth; // restart the slide-in animation
    host.classList.add('show');
    this.toastTimer = setTimeout(() => (host.hidden = true), TOAST_MS);
  }
}
