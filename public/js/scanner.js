// 二代证键盘仿真读卡器解析与全局非阻塞监听
// 兼容：纯 18 位、"姓名 18位"、"18位,姓名"、带引号/全角空格/制表符等常见格式

const ID_FIND_RE = /(\d{17}[\dXx])/;

export function parseScanInput(raw) {
  const s = String(raw || '')
    .replace(/[\u3000\t\r\n]+/g, ' ')
    .replace(/["""''`]/g, '')
    .trim();
  if (!s) return null;
  const m = s.match(ID_FIND_RE);
  if (!m) return null;
  const idcard = m[1].toUpperCase();
  const rest = s
    .replace(m[1], ' ')
    .replace(/[,，;；|/\\:：]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // 过滤掉明显像性别/数字噪音的 token，提取姓名
  let name = '';
  if (rest) {
    const tokens = rest.split(' ').filter(t => t && t !== '男' && t !== '女' && !/^\d+$/.test(t));
    if (tokens.length && /^[\u4e00-\u9fa5·A-Za-z]{2,20}$/.test(tokens[0])) {
      name = tokens[0];
    }
  }
  return { idcard, name };
}

function isEditable(el) {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  return false;
}

/* 监听全局键盘输入：不在输入框内且出现快速连击 + 18 位身份证号时自动触发 onScan */
export function attachGlobalScanner(onScan, opts = {}) {
  let buf = '';
  let lastTs = 0;
  let clearTimer = null;
  const maxGap = opts.maxGap || 85;

  const reset = () => { buf = ''; clearTimeout(clearTimer); };

  const handler = (e) => {
    if (opts.isEnabled && !opts.isEnabled()) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isEditable(document.activeElement)) return;
    if (document.querySelector('dialog[open]')) return;

    const now = Date.now();
    if (now - lastTs > 260) buf = '';
    lastTs = now;

    if (e.key === 'Enter') {
      const parsed = parseScanInput(buf);
      reset();
      if (parsed) {
        e.preventDefault();
        onScan(parsed);
      }
      return;
    }
    if (e.key.length === 1) {
      if (buf.length > 60) buf = buf.slice(-40);
      buf += e.key;
      clearTimeout(clearTimer);
      clearTimer = setTimeout(reset, Math.max(240, maxGap * 3));
      // 若读卡器不带回车且连续高速输入正好凑齐纯 18 位，延迟 120ms 触发
      if (/^\d{17}[\dXx]$/.test(buf.trim())) {
        clearTimeout(clearTimer);
        clearTimer = setTimeout(() => {
          const parsed = parseScanInput(buf);
          reset();
          if (parsed) onScan(parsed);
        }, 140);
      }
    }
  };

  window.addEventListener('keydown', handler, true);
  return () => {
    reset();
    window.removeEventListener('keydown', handler, true);
  };
}
