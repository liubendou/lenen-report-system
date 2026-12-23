// 动效与微互动层：Anime.js + AutoAnimate + canvas-confetti + Web Audio + 可选原生语音播报
// 全部非阻塞动态加载（server.js 自动注入 ?v= 版本戳）；极端异常时静默降级；尊重 prefers-reduced-motion。

import { safeGet, safeSet } from './api.js';

let animeMod = null;
let autoAnimateFn = null;
let confettiFn = null;

import('/vendor/anime.esm.min.js').then(m => { animeMod = m; }).catch(() => {});
import('/vendor/auto-animate.esm.min.js').then(m => { autoAnimateFn = m.default || m.autoAnimate; }).catch(() => {});
import('/vendor/confetti.esm.mjs').then(m => {
  const raw = m.default || m;
  // 绕开 confetti 默认实例的 useWorker:true（避免 CSP 拦截 Blob Worker 报错）
  confettiFn = (raw && typeof raw.create === 'function')
    ? raw.create(null, { resize: true, useWorker: false })
    : raw;
}).catch(() => {});

const reduced = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

export function pageEnter(node) {
  if (!node || reduced()) return;
  try {
    if (animeMod) animeMod.animate(node, { opacity: [0, 1], translateY: [8, 0], duration: 190, ease: 'outQuart' });
  } catch {}
}

export function staggerIn(targets, delay = 24) {
  if (!targets || !targets.length || reduced()) return;
  try {
    if (animeMod) {
      animeMod.animate(targets, {
        opacity: [0, 1],
        translateY: [8, 0],
        duration: 210,
        delay: animeMod.stagger(delay, { start: 12 }),
        ease: 'outQuart',
      });
    }
  } catch {}
}

export function popIn(node) {
  if (!node || reduced()) return;
  try {
    if (animeMod) animeMod.animate(node, { opacity: [0, 1], scale: [0.96, 1], duration: 180, ease: 'outBack(1.25)' });
  } catch {}
}

export function shake(node) {
  if (!node || reduced()) return;
  try {
    if (animeMod) animeMod.animate(node, { translateX: [0, -7, 7, -5, 5, -2, 0], duration: 280, ease: 'inOutSine' });
  } catch {}
}

export function flashEl(node) {
  if (!node || reduced()) return;
  try {
    node.classList.remove('flash-ok');
    void node.offsetWidth;
    node.classList.add('flash-ok');
    setTimeout(() => node.classList.remove('flash-ok'), 650);
  } catch {}
}

export function countUp(node, target, format = (v) => String(Math.round(v))) {
  if (!node) return;
  const end = Number(target) || 0;
  if (reduced() || end === 0 || !animeMod) {
    node.textContent = format(end);
    return;
  }
  const obj = { v: 0 };
  try {
    animeMod.animate(obj, {
      v: end,
      duration: 380,
      ease: 'outQuart',
      onUpdate: () => { node.textContent = format(obj.v); },
      onComplete: () => { node.textContent = format(end); },
    });
  } catch {
    node.textContent = format(end);
  }
}

export function autoList(container, duration = 170) {
  if (!container || reduced()) return;
  try {
    if (autoAnimateFn) autoAnimateFn(container, { duration, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
  } catch {}
}

export function celebrate() {
  if (reduced() || !confettiFn) return;
  try {
    confettiFn({
      particleCount: 40,
      spread: 60,
      startVelocity: 26,
      ticks: 110,
      origin: { y: 0.72 },
      colors: ['#0f5c5c', '#2eb5ad', '#16a34a', '#d97706', '#0284c7'],
      useWorker: false,
      disableForReducedMotion: true,
    });
  } catch {}
}

/* ---- Web Audio 提示音 ---- */
let audioCtx = null;
let sfxOn = safeGet('lenen-sfx', '1') !== '0';

export function isSfxEnabled() { return sfxOn; }
export function toggleSfx() {
  sfxOn = !sfxOn;
  safeSet('lenen-sfx', sfxOn ? '1' : '0');
  if (sfxOn) sfx('ok');
  return sfxOn;
}

function tone(freq, startOffset, dur, gainVal = 0.05, type = 'sine') {
  if (!audioCtx) return;
  const t = audioCtx.currentTime + startOffset;
  const osc = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gainVal, t + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(g).connect(audioCtx.destination);
  osc.start(t);
  osc.stop(t + dur + 0.02);
}

export function sfx(kind) {
  if (!sfxOn) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    if (kind === 'ok') { tone(660, 0, 0.09); tone(880, 0.075, 0.13); }
    else if (kind === 'warn') { tone(480, 0, 0.09, 0.045); tone(480, 0.12, 0.09, 0.045); }
    else if (kind === 'err') { tone(240, 0, 0.18, 0.055, 'triangle'); }
  } catch {}
}

/* ---- 可选原生中文语音播报（默认关闭，门禁模式可一键开启） ---- */
let ttsOn = safeGet('lenen-tts', '0') === '1';
export function isTtsEnabled() { return ttsOn; }
export function toggleTts() {
  ttsOn = !ttsOn;
  safeSet('lenen-tts', ttsOn ? '1' : '0');
  if (ttsOn) speak('语音播报已开启');
  else { try { window.speechSynthesis && window.speechSynthesis.cancel(); } catch {} }
  return ttsOn;
}
export function speak(text) {
  if (!ttsOn || !text) return;
  try {
    if (!window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(String(text));
    u.lang = 'zh-CN';
    u.rate = 1.08;
    window.speechSynthesis.speak(u);
  } catch {}
}
