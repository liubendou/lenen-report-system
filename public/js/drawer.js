// 右侧滑出抽屉（Slide-over Drawer）：不挤动主表格、支持 Esc/遮罩关闭与 ↑/↓ 上下位切换
import { icon } from './icons.js';
import { el, btn } from './ui.js';

let host = null;
let current = null;

function ensureHost() {
  if (host && document.body.contains(host)) return host;
  host = document.getElementById('drawer-host');
  if (!host) {
    host = el('div', { id: 'drawer-host', class: 'drawer-host', 'aria-hidden': 'true' });
    document.body.appendChild(host);
  }
  return host;
}

export function isDrawerOpen() {
  return !!(current && current.open);
}

export function closeDrawer() {
  if (!current || !current.open) return;
  const c = current;
  c.open = false;
  current = null;
  document.removeEventListener('keydown', c.onKey);
  c.backdrop.classList.remove('on');
  c.sheet.classList.remove('on');
  if (c.onClose) { try { c.onClose(); } catch {} }
  const h = ensureHost();
  setTimeout(() => {
    if (!current) {
      h.replaceChildren();
      h.setAttribute('aria-hidden', 'true');
      h.classList.remove('on');
    }
  }, 220);
  if (c.prevFocus && typeof c.prevFocus.focus === 'function' && document.contains(c.prevFocus)) {
    try { c.prevFocus.focus(); } catch {}
  }
}

export function openDrawer(opts = {}) {
  const h = ensureHost();
  if (current && current.open) {
    current.open = false;
    if (current.onClose) {
      try { current.onClose(); } catch {}
    }
    document.removeEventListener('keydown', current.onKey);
  }
  const prevFocus = (current && current.prevFocus) || document.activeElement;

  const titleEl = el('h2', { class: 'drawer-title' }, opts.title || '');
  const subEl = el('div', { class: 'drawer-sub' }, opts.subtitle || '');
  const badgesEl = el('div', { class: 'row', style: 'gap:6px' });
  const actionsEl = el('div', { class: 'row', style: 'gap:6px' });
  const bodyEl = el('div', { class: 'drawer-body' });
  const footEl = el('div', { class: 'drawer-foot', hidden: true });

  const prevBtn = btn('', {
    size: 'icon-sm', variant: 'outline', iconName: 'chevron-up',
    title: '上一位（↑）', ariaLabel: '上一位',
    onClick: () => c.onPrev && c.onPrev(),
  });
  const nextBtn = btn('', {
    size: 'icon-sm', variant: 'outline', iconName: 'chevron-down',
    title: '下一位（↓）', ariaLabel: '下一位',
    onClick: () => c.onNext && c.onNext(),
  });
  const navWrap = el('div', { class: 'row', style: 'gap:4px', hidden: true }, prevBtn, nextBtn);

  const closeBtn = btn('', {
    size: 'icon-sm', variant: 'ghost', iconName: 'x',
    title: '关闭（Esc）', ariaLabel: '关闭抽屉',
    onClick: closeDrawer,
  });

  const head = el('header', { class: 'drawer-head' },
    el('div', { style: 'min-width:0;flex:1' },
      el('div', { class: 'row', style: 'gap:8px;align-items:center' }, titleEl, badgesEl),
      subEl
    ),
    el('div', { class: 'row', style: 'gap:6px;flex-shrink:0' }, actionsEl, navWrap, closeBtn)
  );

  const sheet = el('aside', {
    class: 'drawer-sheet',
    'data-size': opts.size || 'md',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': opts.title || '详情抽屉',
  }, head, bodyEl, footEl);

  const backdrop = el('div', { class: 'drawer-backdrop', onclick: closeDrawer });

  const onKey = (e) => {
    if (document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape') { e.preventDefault(); closeDrawer(); return; }
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key === 'ArrowUp' && c.onPrev && !prevBtn.disabled) { e.preventDefault(); c.onPrev(); }
    else if (e.key === 'ArrowDown' && c.onNext && !nextBtn.disabled) { e.preventDefault(); c.onNext(); }
  };

  const c = {
    open: true,
    backdrop,
    sheet,
    bodyEl,
    footEl,
    prevFocus,
    onClose: opts.onClose || null,
    onPrev: opts.onPrev || null,
    onNext: opts.onNext || null,
    onKey,
    update(patch = {}) {
      if ('title' in patch) {
        titleEl.textContent = patch.title || '';
        sheet.setAttribute('aria-label', patch.title || '详情抽屉');
      }
      if ('subtitle' in patch) {
        if (patch.subtitle && patch.subtitle.nodeType) subEl.replaceChildren(patch.subtitle);
        else subEl.textContent = patch.subtitle || '';
        subEl.hidden = !patch.subtitle;
      }
      if ('badges' in patch) {
        badgesEl.replaceChildren(...(patch.badges || []).filter(Boolean));
      }
      if ('actions' in patch) {
        actionsEl.replaceChildren(...(patch.actions || []).filter(Boolean));
      }
      if ('body' in patch) {
        if (Array.isArray(patch.body)) bodyEl.replaceChildren(...patch.body.filter(Boolean));
        else if (patch.body) bodyEl.replaceChildren(patch.body);
        else bodyEl.replaceChildren();
        if (patch.resetScroll !== false) bodyEl.scrollTop = 0;
      }
      if ('footer' in patch) {
        if (patch.footer) {
          footEl.hidden = false;
          footEl.replaceChildren(...(Array.isArray(patch.footer) ? patch.footer : [patch.footer]).filter(Boolean));
        } else {
          footEl.hidden = true;
          footEl.replaceChildren();
        }
      }
      if ('onPrev' in patch) c.onPrev = patch.onPrev;
      if ('onNext' in patch) c.onNext = patch.onNext;
      if ('hasPrev' in patch) prevBtn.disabled = !patch.hasPrev;
      if ('hasNext' in patch) nextBtn.disabled = !patch.hasNext;
      navWrap.hidden = !(c.onPrev || c.onNext);
    },
    close: closeDrawer,
  };

  c.update(opts);
  current = c;
  h.classList.add('on');
  h.setAttribute('aria-hidden', 'false');
  h.replaceChildren(backdrop, sheet);
  document.addEventListener('keydown', onKey);
  requestAnimationFrame(() => {
    backdrop.classList.add('on');
    sheet.classList.add('on');
  });
  return c;
}
