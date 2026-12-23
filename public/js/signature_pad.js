// 零依赖 Canvas 电子手写签名板（支持鼠标、触控与触控笔，高分屏清晰绘制，输出紧凑 PNG <= 55KB）
import { el, btn } from './ui.js';

const MAX_BYTES = 55 * 1024;
const SAFE_SIGN_RE = /^data:image\/(png|webp);base64,[A-Za-z0-9+/=]+$/;
const INK_COLOR = '#0f172a';
const BG_COLOR = '#ffffff';

function estimateDataUrlBytes(dataUrl) {
  const idx = String(dataUrl || '').indexOf(',');
  if (idx < 0) return 0;
  const b64 = dataUrl.slice(idx + 1);
  const pad = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

function renderScaledPng(srcCanvas, targetW, targetH) {
  const out = document.createElement('canvas');
  out.width = Math.max(120, Math.round(targetW));
  out.height = Math.max(48, Math.round(targetH));
  const ctx = out.getContext('2d');
  ctx.fillStyle = BG_COLOR;
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(srcCanvas, 0, 0, out.width, out.height);
  return out.toDataURL('image/png');
}

export function createSignaturePad({
  width = 440,
  height = 150,
  initialDataUrl = '',
  label = '请在此区域手写签字',
} = {}) {
  const logicalW = Math.max(180, Number(width) || 440);
  const logicalH = Math.max(90, Number(height) || 150);
  const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 2);

  const canvas = el('canvas', {
    class: 'sig-canvas',
    width: Math.round(logicalW * dpr),
    height: Math.round(logicalH * dpr),
    style: `max-width:${logicalW}px;height:${logicalH}px`,
    tabindex: '0',
    role: 'img',
    'aria-label': label,
  });

  const statusEl = el('span', { class: 'muted' }, label);
  const ctx = canvas.getContext('2d');

  let drawing = false;
  let hasInk = false;
  let lastX = 0;
  let lastY = 0;
  let loadToken = 0;

  function resetSurface() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = BG_COLOR;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.strokeStyle = INK_COLOR;
    ctx.fillStyle = INK_COLOR;
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  }

  function setStatus(signed, text) {
    statusEl.textContent = text || (signed ? '已签字' : label);
    statusEl.style.color = signed ? 'var(--tone-ok, #16a34a)' : '';
    statusEl.style.fontWeight = signed ? '600' : '';
  }

  function getPoint(ev) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? logicalW / rect.width : 1;
    const scaleY = rect.height > 0 ? logicalH / rect.height : 1;
    return {
      x: (ev.clientX - rect.left) * scaleX,
      y: (ev.clientY - rect.top) * scaleY,
    };
  }

  function onPointerDown(ev) {
    if (ev.button !== undefined && ev.pointerType === 'mouse' && ev.button !== 0) return;
    ev.preventDefault();
    loadToken++;
    try { canvas.setPointerCapture(ev.pointerId); } catch (_) {}
    const p = getPoint(ev);
    drawing = true;
    lastX = p.x;
    lastY = p.y;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 1.25, 0, Math.PI * 2);
    ctx.fill();
    if (!hasInk) {
      hasInk = true;
      setStatus(true, '已签字');
    }
  }

  function onPointerMove(ev) {
    if (!drawing) return;
    ev.preventDefault();
    const p = getPoint(ev);
    ctx.beginPath();
    ctx.moveTo(lastX, lastY);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    lastX = p.x;
    lastY = p.y;
  }

  function onPointerUp(ev) {
    if (!drawing) return;
    drawing = false;
    try {
      if (canvas.hasPointerCapture && canvas.hasPointerCapture(ev.pointerId)) {
        canvas.releasePointerCapture(ev.pointerId);
      }
    } catch (_) {}
  }

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);

  function clear() {
    loadToken++;
    drawing = false;
    hasInk = false;
    resetSurface();
    setStatus(false, label);
  }

  function toDataUrl() {
    if (!hasInk) return '';
    // 先按逻辑分辨率导出，避免 DPR=2 导致 PNG 体积过大
    let w = logicalW;
    let h = logicalH;
    let dataUrl = renderScaledPng(canvas, w, h);
    let tries = 0;
    while (estimateDataUrlBytes(dataUrl) > MAX_BYTES && tries < 5) {
      w *= 0.78;
      h *= 0.78;
      dataUrl = renderScaledPng(canvas, w, h);
      tries++;
    }
    return dataUrl;
  }

  resetSurface();
  if (initialDataUrl && SAFE_SIGN_RE.test(initialDataUrl)) {
    const token = ++loadToken;
    const img = new Image();
    img.onload = () => {
      if (token !== loadToken) return;
      resetSurface();
      ctx.drawImage(img, 0, 0, logicalW, logicalH);
      hasInk = true;
      setStatus(true, '已载入签名（可直接重签）');
    };
    img.onerror = () => {
      if (token !== loadToken) return;
      setStatus(false, label);
    };
    img.src = initialDataUrl;
  }

  const clearBtn = btn('清除重签', {
    size: 'sm',
    variant: 'outline',
    iconName: 'rotate-ccw',
    onClick: clear,
  });

  const wrap = el('div', { class: 'sig-pad-wrap' },
    canvas,
    el('div', { class: 'sig-toolbar' }, statusEl, clearBtn)
  );

  return {
    el: wrap,
    isEmpty: () => !hasInk,
    toDataUrl,
    clear,
  };
}
