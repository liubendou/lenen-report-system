// 动效与微互动层：Anime.js v5.1.0 + @formkit/auto-animate v0.11.0 + canvas-confetti v1.9.4 + 可选 Web Audio 提示音
// 使用非阻塞动态加载：即使极端环境下动效库加载失败，业务功能依然 100% 可用；全部尊重 prefers-reduced-motion。

let animeMod = null;
let autoAnimateFn = null;
let confettiFn = null;

import('/vendor/anime.esm.min.js?v=21').then(m => { animeMod = m; }).catch(() => {});
import('/vendor/auto-animate.esm.min.js?v=21').then(m => { autoAnimateFn = m.default || m.autoAnimate; }).catch(() => {});
import('/vendor/confetti.esm.mjs?v=21').then(m => { confettiFn = m.default || m; }).catch(() => {});

const reduced = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

export function pageEnter(node) {
  if (!node || reduced()) return;
  try {
    if (animeMod) animeMod.animate(node, { opacity: [0, 1], translateY: [8, 0], duration: 200, ease: 'outQuart' });
  } catch {}
}

export function staggerIn(targets, delay = 26) {
  if (!targets || !targets.length || reduced()) return;
  try {
    if (animeMod) {
      animeMod.animate(targets, {
        opacity: [0, 1],
        translateY: [10, 0],
        duration: 220,
        delay: animeMod.stagger(delay, { start: 16 }),
        ease: 'outQuart',
      });
    }
  } catch {}
}

export function popIn(node) {
  if (!node || reduced()) return;
  try {
    if (animeMod) animeMod.animate(node, { opacity: [0, 1], scale: [0.95, 1], duration: 190, ease: 'outBack(1.3)' });
  } catch {}
}

export function shake(node) {
  if (!node || reduced()) return;
  try {
    if (animeMod) animeMod.animate(node, { translateX: [0, -7, 7, -5, 5, -2, 0], duration: 290, ease: 'inOutSine' });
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
      duration: 420,
      ease: 'outQuart',
      onUpdate: () => { node.textContent = format(obj.v); },
      onComplete: () => { node.textContent = format(end); },
    });
  } catch {
    node.textContent = format(end);
  }
}

export function autoList(container, duration = 180) {
  if (!container || reduced()) return;
  try {
    if (autoAnimateFn) autoAnimateFn(container, { duration, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
  } catch {}
}

export function celebrate() {
  if (reduced() || !confettiFn) return;
  try {
    confettiFn({
      particleCount: 42,
      spread: 62,
      startVelocity: 28,
      ticks: 120,
      origin: { y: 0.72 },
      colors: ['#0f5c5c', '#2eb5ad', '#16a34a', '#d97706', '#0284c7'],
      useWorker: false,
      disableForReducedMotion: true,
    });
  } catch {}
}

/* ---- 前台刷卡/操作轻量提示音（Web Audio 合成，零音频文件） ---- */
let audioCtx = null;
let sfxOn = true;
try { sfxOn = localStorage.getItem('lenen-sfx') !== '0'; } catch {}

export function isSfxEnabled() { return sfxOn; }
export function toggleSfx() {
  sfxOn = !sfxOn;
  try { localStorage.setItem('lenen-sfx', sfxOn ? '1' : '0'); } catch {}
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
