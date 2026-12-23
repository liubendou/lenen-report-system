// 通用拍照上传（Canvas 客户端压缩 + 直调后置摄像头）与大图预览灯箱（零依赖，零 innerHTML）
import { api, fmtBytes } from './api.js';
import { el, btn, toast } from './ui.js';
import { icon } from './icons.js';

const MAX_UPLOAD_BYTES = 550 * 1024;
const SAFE_IMG_URL_RE = /^(?:\/api\/media\?|data:image\/(?:jpeg|jpg|png|webp);base64,|blob:|https?:\/\/)/i;

function isSafeImgUrl(url) {
  return typeof url === 'string' && SAFE_IMG_URL_RE.test(url.trim());
}

function estimateDataUrlBytes(dataUrl) {
  const s = String(dataUrl || '');
  const idx = s.indexOf(',');
  if (idx < 0) return 0;
  const b64 = s.slice(idx + 1);
  const pad = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('读取图片文件失败'));
    r.readAsDataURL(file);
  });
}

function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('无法解码图片，请尝试重拍或换用 JPG/PNG'));
    };
    img.src = url;
  });
}

async function compressToDataUrl(file) {
  const origType = String(file.type || '').toLowerCase();
  if (origType.includes('svg') || origType.includes('html')) {
    throw new Error('不支持 SVG 或 HTML 文件，请上传 JPG/PNG/WebP 照片');
  }

  let src = null;
  let natW = 0;
  let natH = 0;
  let cleanupBitmap = null;

  try {
    if (typeof createImageBitmap === 'function') {
      const bm = await createImageBitmap(file);
      src = bm;
      natW = bm.width;
      natH = bm.height;
      cleanupBitmap = () => { try { bm.close && bm.close(); } catch {} };
    } else {
      const img = await loadImageElement(file);
      src = img;
      natW = img.naturalWidth || img.width;
      natH = img.naturalHeight || img.height;
    }
  } catch {
    if (file.size <= MAX_UPLOAD_BYTES && /^image\/(jpeg|jpg|png|webp)$/.test(origType)) {
      return readFileAsDataUrl(file);
    }
    throw new Error('图片解码失败，请重拍或换用常见 JPG/PNG/WebP 格式');
  }

  const attempts = [
    { maxEdge: 1280, quality: 0.75 },
    { maxEdge: 1280, quality: 0.60 },
    { maxEdge: 960, quality: 0.60 },
    { maxEdge: 800, quality: 0.55 },
  ];

  try {
    let lastUrl = '';
    for (const att of attempts) {
      const ratio = Math.min(1, att.maxEdge / Math.max(natW, natH, 1));
      const w = Math.max(1, Math.round(natW * ratio));
      const h = Math.max(1, Math.round(natH * ratio));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) break;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(src, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/jpeg', att.quality);
      lastUrl = dataUrl;
      const bytes = estimateDataUrlBytes(dataUrl);
      if (bytes > 0 && bytes <= MAX_UPLOAD_BYTES) return dataUrl;
    }
    if (lastUrl && estimateDataUrlBytes(lastUrl) <= 600 * 1024) return lastUrl;
    if (file.size <= MAX_UPLOAD_BYTES && /^image\/(jpeg|jpg|png|webp)$/.test(origType)) {
      return readFileAsDataUrl(file);
    }
    throw new Error('图片压缩后仍超过 600KB，请调低分辨率或重新拍摄');
  } finally {
    if (cleanupBitmap) cleanupBitmap();
  }
}

/* ---- 大图预览灯箱 ---- */
export function openImageLightbox(url, caption = '') {
  if (!isSafeImgUrl(url)) {
    toast('无效的图片地址', 'warn');
    return;
  }
  const close = () => {
    document.removeEventListener('keydown', onKey);
    overlay.remove();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };
  const closeBtn = el('button', {
    type: 'button',
    class: 'img-lightbox-close',
    'aria-label': '关闭大图预览',
    onclick: close,
  }, icon('x', 20));
  const imgEl = el('img', {
    class: 'img-lightbox-img',
    src: url,
    alt: caption || '照片预览',
    onclick: (e) => e.stopPropagation(),
  });
  const capEl = caption
    ? el('div', { class: 'muted-sm', style: 'color:#fff;margin-top:8px;text-align:center' }, caption)
    : null;
  const overlay = el('div', {
    class: 'img-lightbox',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': caption || '照片大图预览',
    onclick: close,
  }, closeBtn, imgEl, capEl);

  document.addEventListener('keydown', onKey);
  document.body.appendChild(overlay);
}

/* ---- 通用拍照上传控件 ---- */
export function createPhotoUploader({
  module = 'repair',
  campus = '',
  label = '拍照 / 上传照片',
  required = false,
  initialMediaId = null,
  initialUrl = '',
  onChange = null,
} = {}) {
  let curCampus = String(campus || '');
  let mediaId = initialMediaId ? Number(initialMediaId) : null;
  let mediaUrl = initialUrl || (mediaId ? `/api/media?id=${encodeURIComponent(mediaId)}` : '');
  let mediaSize = 0;
  let uploading = false;

  const fileInp = el('input', {
    type: 'file',
    accept: 'image/jpeg,image/png,image/webp,image/*',
    capture: 'environment',
    style: 'display:none',
  });
  const root = el('div', { class: 'photo-up' });

  function notify() {
    if (typeof onChange === 'function') {
      try { onChange({ mediaId, url: mediaUrl, size: mediaSize, uploading }); } catch {}
    }
  }

  function render() {
    if (uploading) {
      root.replaceChildren(
        fileInp,
        el('div', { class: 'photo-up-drop' },
          icon('camera', 18),
          el('span', {}, '正在压缩并上传照片…')
        )
      );
      return;
    }

    if (mediaId && mediaUrl && isSafeImgUrl(mediaUrl)) {
      const thumbImg = el('img', {
        class: 'photo-up-thumb',
        src: mediaUrl,
        alt: label,
        title: '点击查看大图',
        onclick: () => openImageLightbox(mediaUrl, label),
      });
      root.replaceChildren(
        fileInp,
        el('div', { class: 'row gap-2', style: 'align-items:center;flex-wrap:wrap' },
          thumbImg,
          el('div', { class: 'stack-sm', style: 'gap:4px;min-width:0' },
            el('div', { class: 'photo-up-meta' }, mediaSize ? `已上传 · ${fmtBytes(mediaSize)}` : '已上传照片（点击缩略图放大）'),
            el('div', { class: 'photo-up-actions' },
              btn('重拍/换图', { size: 'sm', variant: 'outline', iconName: 'camera', onClick: () => fileInp.click() }),
              btn('清除', {
                size: 'sm', variant: 'ghost', iconName: 'x',
                onClick: () => {
                  mediaId = null;
                  mediaUrl = '';
                  mediaSize = 0;
                  fileInp.value = '';
                  render();
                  notify();
                },
              })
            )
          )
        )
      );
      return;
    }

    root.replaceChildren(
      fileInp,
      el('button', {
        type: 'button',
        class: 'photo-up-drop',
        onclick: () => fileInp.click(),
      },
        icon('camera', 18),
        el('span', {}, label, required ? el('span', { class: 'text-danger', style: 'margin-left:4px' }, '*') : el('span', { class: 'muted-sm', style: 'margin-left:4px' }, '(可选)'))
      )
    );
  }

  fileInp.addEventListener('change', async () => {
    const file = fileInp.files && fileInp.files[0];
    if (!file) return;
    uploading = true;
    render();
    notify();
    try {
      const dataUrl = await compressToDataUrl(file);
      const res = await api('/api/media/upload', {
        data_url: dataUrl,
        module,
        campus: curCampus,
      });
      mediaId = Number(res.id) || null;
      mediaUrl = res.url || (mediaId ? `/api/media?id=${encodeURIComponent(mediaId)}` : '');
      mediaSize = Number(res.size) || estimateDataUrlBytes(dataUrl);
      toast('照片上传成功', 'ok');
    } catch (e) {
      toast((e && e.message) || '照片上传失败', 'err');
    } finally {
      uploading = false;
      fileInp.value = '';
      render();
      notify();
    }
  });

  render();

  return {
    el: root,
    getMediaId: () => mediaId,
    getUrl: () => mediaUrl,
    isUploading: () => uploading,
    setCampus: (cp) => { curCampus = String(cp || ''); },
    reset: () => {
      mediaId = null;
      mediaUrl = '';
      mediaSize = 0;
      uploading = false;
      fileInp.value = '';
      render();
      notify();
    },
  };
}
