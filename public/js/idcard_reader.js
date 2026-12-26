// 本地二代身份证读卡助手客户端（连接本机 127.0.0.1:19196，兼容 Windows 单文件安装包与 Linux 免驱版）
// 设计原则：
// 1) 同源代理入口（http://127.0.0.1:19196/）走相对路径 /__reader/*，100% 绕开 Chrome PNA 拦截且解锁摄像头；
// 2) 安全上下文（HTTPS 或 localhost 开发）直连 http://127.0.0.1:19196；
// 3) 非安全公网 HTTP（如 http://39.97.161.39/）下不发起必然被 Chrome PNA 拦截的跨空间请求，零控制台红字报错，提供一键跳转本机读卡入口与安装包下载。
import { api, downloadFile, fmtBytes } from './api.js';
import { icon } from './icons.js';
import { el, btn, openDialog, toast } from './ui.js';
import { captureCropped3x4 } from './pages/checkin_cam.js';

const IS_PROXY_ORIGIN = typeof location !== 'undefined'
  && (location.hostname === '127.0.0.1' || location.hostname === 'localhost')
  && String(location.port) === '19196';
const IS_SECURE_CTX = typeof window !== 'undefined' && Boolean(window.isSecureContext);
const CAN_REACH_BRIDGE = IS_PROXY_ORIGIN || IS_SECURE_CTX;
const BRIDGE_BASE = IS_PROXY_ORIGIN ? '/__reader' : 'http://127.0.0.1:19196';
const PROBE_INTERVAL_MS = 8000;

const cardListeners = new Set();
const statusListeners = new Set();

let status = {
  bridgeUp: false,
  readerConnected: false,
  pnaBlocked: !CAN_REACH_BRIDGE,
  samId: '',
  platform: '',
  photoDecoder: 'none',
  lastChecked: 0,
};

let sse = null;
let probeTimer = null;
let probing = false;
let lastCardKey = '';
let lastCardAt = 0;

function notifyStatus() {
  const snap = { ...status };
  for (const fn of statusListeners) {
    try { fn(snap); } catch {}
  }
}

function setStatus(patch) {
  const prev = `${status.bridgeUp}|${status.readerConnected}|${status.pnaBlocked}|${status.samId}|${status.photoDecoder}`;
  status = { ...status, ...patch, lastChecked: Date.now() };
  const next = `${status.bridgeUp}|${status.readerConnected}|${status.pnaBlocked}|${status.samId}|${status.photoDecoder}`;
  if (prev !== next) notifyStatus();
}

function emitCard(card) {
  if (!card || !card.idcard) return;
  const now = Date.now();
  const key = `${card.idcard}|${card.read_at || ''}`;
  if (key === lastCardKey && now - lastCardAt < 1200) return;
  lastCardKey = key;
  lastCardAt = now;
  for (const fn of cardListeners) {
    try { fn(card); } catch {}
  }
}

function closeSse() {
  if (sse) {
    try { sse.close(); } catch {}
    sse = null;
  }
}

function scheduleProbe() {
  clearTimeout(probeTimer);
  if (!CAN_REACH_BRIDGE) return;
  if (!cardListeners.size && !statusListeners.size) return;
  probeTimer = setTimeout(() => {
    probeTimer = null;
    if (!sse) probeReaderHealth();
  }, PROBE_INTERVAL_MS);
}

function connectSse() {
  if (!CAN_REACH_BRIDGE || sse || typeof EventSource === 'undefined') return;
  if (!cardListeners.size && !statusListeners.size) return;
  try {
    const es = new EventSource(`${BRIDGE_BASE}/events`);
    sse = es;
    es.addEventListener('status', (ev) => {
      try {
        const d = JSON.parse(ev.data || '{}');
        setStatus({
          bridgeUp: true,
          pnaBlocked: false,
          readerConnected: Boolean(d.reader_connected),
          samId: String(d.sam_id || ''),
          platform: String(d.platform || ''),
          photoDecoder: String(d.photo_decoder || 'none'),
        });
      } catch {}
    });
    es.addEventListener('card', (ev) => {
      try {
        const d = JSON.parse(ev.data || '{}');
        if (d && d.idcard) emitCard(d);
      } catch {}
    });
    es.onerror = () => {
      closeSse();
      setStatus({ bridgeUp: false, readerConnected: false, samId: '' });
      scheduleProbe();
    };
  } catch {
    closeSse();
    scheduleProbe();
  }
}

export async function probeReaderHealth() {
  if (!CAN_REACH_BRIDGE) {
    setStatus({ bridgeUp: false, readerConnected: false, pnaBlocked: true, samId: '' });
    return { ...status };
  }
  if (probing) return { ...status };
  probing = true;
  clearTimeout(probeTimer);
  probeTimer = null;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const tid = ctrl ? setTimeout(() => ctrl.abort(), 1400) : null;
  try {
    const res = await fetch(`${BRIDGE_BASE}/health`, {
      method: 'GET',
      mode: IS_PROXY_ORIGIN ? 'same-origin' : 'cors',
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined,
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    if (d && d.ok) {
      setStatus({
        bridgeUp: true,
        pnaBlocked: false,
        readerConnected: Boolean(d.reader_connected),
        samId: String(d.sam_id || ''),
        platform: String(d.platform || ''),
        photoDecoder: String(d.photo_decoder || 'none'),
      });
      connectSse();
      return { ...status };
    }
    throw new Error('Invalid health');
  } catch {
    closeSse();
    setStatus({ bridgeUp: false, readerConnected: false, samId: '' });
    scheduleProbe();
    return { ...status };
  } finally {
    if (tid) clearTimeout(tid);
    probing = false;
  }
}

function ensureRunning() {
  if (!CAN_REACH_BRIDGE) return;
  if (!sse && !probing) probeReaderHealth();
}

function maybeStop() {
  if (!cardListeners.size && !statusListeners.size) {
    clearTimeout(probeTimer);
    probeTimer = null;
    closeSse();
  }
}

export function getReaderStatus() {
  return { ...status };
}

export function subscribeIdCardReader(onCard) {
  if (typeof onCard !== 'function') return () => {};
  cardListeners.add(onCard);
  ensureRunning();
  return () => {
    cardListeners.delete(onCard);
    maybeStop();
  };
}

export function subscribeReaderStatus(onStatus) {
  if (typeof onStatus !== 'function') return () => {};
  statusListeners.add(onStatus);
  try { onStatus({ ...status }); } catch {}
  ensureRunning();
  return () => {
    statusListeners.delete(onStatus);
    maybeStop();
  };
}

export async function readIdCardNow() {
  if (!CAN_REACH_BRIDGE) {
    return {
      ok: false,
      code: 'PNA_BLOCKED',
      error: '当前为 HTTP 明文地址，现代浏览器安全策略禁止直连本机读卡器；请从「本机读卡入口」打开系统即可刷卡',
    };
  }
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const tid = ctrl ? setTimeout(() => ctrl.abort(), 4500) : null;
  try {
    const res = await fetch(`${BRIDGE_BASE}/read`, {
      method: 'GET',
      mode: IS_PROXY_ORIGIN ? 'same-origin' : 'cors',
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined,
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    if (d && d.ok && d.card) {
      setStatus({ bridgeUp: true, readerConnected: true });
      lastCardKey = `${d.card.idcard}|${d.card.read_at || ''}`;
      lastCardAt = Date.now();
      return { ok: true, card: d.card };
    }
    if (d && d.code === 'NO_READER') {
      setStatus({ bridgeUp: true, readerConnected: false });
    }
    return { ok: false, code: (d && d.code) || 'ERR', error: (d && d.error) || '未读取到身份证，请放卡后重试' };
  } catch {
    setStatus({ bridgeUp: false, readerConnected: false });
    return {
      ok: false,
      code: 'BRIDGE_OFFLINE',
      error: '未检测到本地「乐恩身份证读卡助手」，请先安装并启动读卡助手',
    };
  } finally {
    if (tid) clearTimeout(tid);
  }
}

/* 将读卡器返回的 BMP/PNG/JPEG DataURL 统一压缩裁剪为 3:4 JPEG（后端 /api/checkin/confirm 仅接收 JPG/PNG/WebP） */
export function cardPhotoToJpegB64(photoDataUrl) {
  return new Promise((resolve) => {
    const src = String(photoDataUrl || '').trim();
    if (!src) { resolve(null); return; }
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) { resolve(null); return; }
        const dataUrl = captureCropped3x4(img, w, h);
        const b64 = dataUrl.split(',')[1] || '';
        resolve(b64 ? { b64, dataUrl } : null);
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

export function openReaderHelpDialog() {
  const st = getReaderStatus();
  const proxyHref = `http://127.0.0.1:19196/${location.hash || '#checkin'}`;
  const statusLine = el('div', { class: 'notice', 'data-tone': st.bridgeUp && st.readerConnected ? 'ok' : (st.pnaBlocked || st.bridgeUp ? 'warn' : 'info') },
    st.pnaBlocked
      ? '当前通过公网 HTTP 明文访问，现代 Chrome/Edge 会拦截网页直连本机 USB 读卡器。安装读卡助手后，点击下方「从本机读卡入口打开」即可直接刷身份证并解锁摄像头（配置 HTTPS 域名后也可直接互通）。'
      : (st.bridgeUp && st.readerConnected
          ? `读卡助手已就绪（${st.platform === 'android' ? 'Android OTG 版' : (st.platform === 'win32' ? 'Windows 托盘版' : 'Linux 免驱版')}${st.photoDecoder === 'wlt.dll' ? ' · 支持自动读取证件照' : ''}）`
          : (st.bridgeUp
              ? '读卡助手正在运行，但未检测到 USB 读卡器。请确认 KT8003(M) 已插牢（Windows 需装官方 USB 驱动，安卓手机请确认 OTG 连接已开启）。'
              : '当前浏览器未连接到本地读卡助手（127.0.0.1:19196）。现场老师电脑或安卓手机首次使用请先下载对应安装包：'))
  );

  const dlMeta = el('span', { class: 'muted-sm' }, '单文件安装包 · 自动装好官方 USB 驱动、右下角托盘静默运行与开机自启');
  let dlFilename = '乐恩身份证读卡助手-安装包.exe';
  const dlBtn = btn('下载 Windows 版 (.exe)', {
    variant: 'primary',
    size: 'sm',
    iconName: 'download',
    onClick: async () => {
      dlBtn.disabled = true;
      try {
        await downloadFile('/api/tools/idcard-reader-win', dlFilename);
        toast(`开始下载「${dlFilename}」，下载完双击一路下一步安装即可`, 'ok');
      } catch (e) {
        toast(e.message || '下载失败，请稍后重试', 'err');
      } finally {
        dlBtn.disabled = false;
      }
    },
  });
  const dlCard = el('div', { class: 'reader-bar-inline' },
    el('div', { class: 'stack-sm', style: 'gap:2px' },
      el('strong', {}, 'Windows 现场电脑读卡助手（KT8003(M) 一键安装包）'),
      dlMeta
    ),
    el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' },
      st.pnaBlocked ? btn('从本机读卡入口打开', {
        variant: 'outline',
        size: 'sm',
        iconName: 'scan-line',
        onClick: () => window.open(proxyHref, '_blank', 'noopener'),
      }) : null,
      dlBtn
    )
  );
  api('/api/tools/idcard-reader-win?check=1', undefined, 'GET', { silent: true }).then((info) => {
    if (!document.contains(dlCard)) return;
    if (info && info.available) {
      if (info.filename) dlFilename = info.filename;
      dlMeta.textContent = `单文件 EXE · 仅 ${fmtBytes(info.size)} · 自动装官方 USB 驱动、托盘静默运行、内置本机读卡入口与开机自启`;
    } else if (info && info.available === false) {
      dlBtn.disabled = true;
      dlMeta.textContent = '当前服务器尚未放置 Windows 读卡助手安装包，请联系管理员上传';
    }
  }).catch(() => {});

  const apkMeta = el('span', { class: 'muted-sm' }, '免驱直连 KT8003(M)（Type-C OTG）· 内置全屏乐恩工作台、前台保活与刷卡震动提示音');
  let apkFilename = '乐恩身份证读卡助手-安卓版.apk';
  const apkBtn = btn('下载安卓版 (.apk)', {
    variant: 'primary',
    size: 'sm',
    iconName: 'download',
    onClick: () => {
      // 手机端直接走同源链接触发系统原生 APK 下载与安装，兼容安卓浏览器与微信跳转
      const a = document.createElement('a');
      a.href = '/api/tools/idcard-reader-android';
      a.download = apkFilename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast(`开始下载「${apkFilename}」，下载后点击安装即可使用 OTG 刷身份证`, 'ok');
    },
  });
  const apkCard = el('div', { class: 'reader-bar-inline' },
    el('div', { class: 'stack-sm', style: 'gap:2px' },
      el('strong', {}, 'Android 安卓手机读卡助手（教室考勤 / 移动报到）'),
      apkMeta
    ),
    el('div', { class: 'row gap-1', style: 'flex-wrap:wrap' }, apkBtn)
  );
  api('/api/tools/idcard-reader-android?check=1', undefined, 'GET', { silent: true }).then((info) => {
    if (!document.contains(apkCard)) return;
    if (info && info.available) {
      if (info.filename) apkFilename = info.filename;
      apkMeta.textContent = `安卓安装包 APK · 仅 ${fmtBytes(info.size)} · OTG 免驱直连 KT8003(M)，内置乐恩工作台与 127.0.0.1:19196 读卡桥梁`;
    } else if (info && info.available === false) {
      apkBtn.disabled = true;
      apkMeta.textContent = '当前服务器尚未上传 Android 读卡助手安装包，请联系管理员上传';
    }
  }).catch(() => {});

  const actions = [{ label: '关闭', variant: 'outline' }];
  if (st.pnaBlocked) {
    actions.push({
      label: '打开本机读卡入口 (127.0.0.1:19196)',
      variant: 'primary',
      iconName: 'scan-line',
      onClick: () => {
        window.open(proxyHref, '_blank', 'noopener');
        return true;
      },
    });
  } else {
    actions.push({
      label: '重新检测连接',
      variant: 'primary',
      onClick: async () => {
        const next = await probeReaderHealth();
        if (next.bridgeUp && next.readerConnected) {
          toast('身份证读卡器已连接就绪', 'ok');
          return true;
        }
        if (next.bridgeUp) {
          toast('读卡助手已运行，但尚未检测到 USB 读卡器', 'warn');
          return false;
        }
        toast('仍未检测到本地读卡助手，请确认已安装并启动「乐恩身份证读卡助手」', 'warn');
        return false;
      },
    });
  }

  openDialog({
    title: '二代身份证读卡器连接指引',
    description: '支持山东卡尔 KT8003(M) 及标准公安部 USB-SAM 二代证读卡器',
    content: el('div', { class: 'stack-sm' },
      statusLine,
      dlCard,
      apkCard,
      el('div', { class: 'stack-sm', style: 'font-size:var(--text-sm);line-height:1.7' },
        el('strong', {}, '现场 2 步即用：'),
        el('div', {}, '• Windows 电脑：下载「乐恩身份证读卡助手-安装包.exe」，双击一路下一步安装；完成后点桌面图标或上方「从本机读卡入口打开」即可刷卡。'),
        el('div', {}, '• Android 手机：在手机浏览器登录本系统下载「乐恩身份证读卡助手-安卓版.apk」安装；通过 OTG 线连接 KT8003(M)，首次弹窗勾选「默认允许」即可直接在 App 内刷身份证考勤/报到（OPPO/vivo 需在系统设置开启「OTG 连接」）。'),
        el('div', { class: 'muted-sm', style: 'margin-top:6px' }, '提示：若临时设备未接读卡器，系统仍完全支持手动输入姓名/手机号查询。')
      )
    ),
    actions,
  });
}

/* 顶部/工具栏紧凑型读卡器状态胶囊 + 主动读卡按钮 */
export function createReaderStatusPill({ onCard, showReadBtn = true } = {}) {
  const dot = el('span', { class: 'reader-dot', 'aria-hidden': 'true' });
  const lbl = el('span', {}, CAN_REACH_BRIDGE ? '检测读卡器…' : '本机读卡入口');
  const pillBtn = el('button', {
    type: 'button',
    class: CAN_REACH_BRIDGE ? 'reader-pill is-off' : 'reader-pill is-warn',
    title: CAN_REACH_BRIDGE ? '点击查看二代身份证读卡器连接状态与指引' : '公网 HTTP 受浏览器安全限制，点击通过本机读卡入口打开或下载安装包',
    onclick: () => openReaderHelpDialog(),
  }, dot, lbl);

  let reading = false;
  const readBtn = showReadBtn ? btn('读身份证', {
    size: 'sm',
    variant: 'outline',
    iconName: 'scan-line',
    onClick: async () => {
      if (reading) return;
      reading = true;
      readBtn.disabled = true;
      try {
        const r = await readIdCardNow();
        if (r.ok && r.card) {
          if (typeof onCard === 'function') onCard(r.card);
        } else if (r.code === 'BRIDGE_OFFLINE' || r.code === 'PNA_BLOCKED') {
          toast(r.error, 'warn', { duration: 4000 });
          openReaderHelpDialog();
        } else {
          toast(r.error || '未检测到身份证', 'warn');
        }
      } finally {
        reading = false;
        readBtn.disabled = false;
      }
    },
  }) : null;
  if (readBtn) readBtn.hidden = true;

  const wrap = el('div', { class: 'row gap-1', style: 'align-items:center' }, pillBtn, readBtn);

  const unsub = subscribeReaderStatus((st) => {
    if (st.pnaBlocked) {
      pillBtn.className = 'reader-pill is-warn';
      lbl.textContent = '本机读卡入口';
      if (readBtn) readBtn.hidden = true;
    } else if (st.bridgeUp && st.readerConnected) {
      pillBtn.className = 'reader-pill is-ready';
      lbl.textContent = st.photoDecoder === 'wlt.dll' ? '读卡器就绪(含照)' : '读卡器就绪';
      if (readBtn) readBtn.hidden = false;
    } else if (st.bridgeUp) {
      pillBtn.className = 'reader-pill is-warn';
      lbl.textContent = '读卡器未插USB';
      if (readBtn) readBtn.hidden = true;
    } else {
      pillBtn.className = 'reader-pill is-off';
      lbl.textContent = '读卡助手未启动';
      if (readBtn) readBtn.hidden = true;
    }
  });

  return {
    el: wrap,
    destroy: () => unsub(),
  };
}
