// 报到工作台摄像头取景、3:4 自动裁剪与图片上传控件（从 checkin.js 拆分）
import { icon } from '../icons.js';
import { el, btn, toast } from '../ui.js';
import { sfx } from '../fx.js';

export function captureCropped3x4(source, sw, sh) {
  const tw = 360;
  const th = 480;
  const targetRatio = tw / th;
  const srcRatio = sw / sh;
  let sx = 0;
  let sy = 0;
  let cw = sw;
  let ch = sh;
  if (srcRatio > targetRatio) {
    cw = sh * targetRatio;
    sx = (sw - cw) / 2;
  } else {
    ch = sw / targetRatio;
    sy = (sh - ch) / 2;
  }
  const cv = document.createElement('canvas');
  cv.width = tw;
  cv.height = th;
  cv.getContext('2d').drawImage(source, sx, sy, cw, ch, 0, 0, tw, th);
  return cv.toDataURL('image/jpeg', 0.82);
}

export function createCamController({ onCapture }) {
  let cam = null;
  let currentPreviewFn = null;

  function release() {
    if (cam) {
      try { cam.getTracks().forEach(t => t.stop()); } catch {}
      cam = null;
    }
  }

  function emit(b64) {
    if (typeof onCapture === 'function') onCapture(b64);
  }

  function setPreview(url, caption = '') {
    if (typeof currentPreviewFn === 'function' && url) {
      release();
      currentPreviewFn(url, caption);
    }
  }

  function mount(area, existingPhotoUrl = '') {
    const mountFile = () => {
      const fi = el('input', {
        type: 'file',
        accept: 'image/jpeg,image/png,image/webp',
        class: 'input input-sm',
        onchange: (e) => {
          const f = e.target.files[0];
          if (!f) return;
          const r = new FileReader();
          r.onload = () => {
            const img = new Image();
            img.onload = () => {
              const url = captureCropped3x4(img, img.naturalWidth, img.naturalHeight);
              emit(url.split(',')[1]);
              showPreview(url);
              toast('照片已就绪（自动裁剪 3:4）', 'ok');
            };
            img.onerror = () => toast('无法解析图片', 'err');
            img.src = String(r.result || '');
          };
          r.onerror = () => toast('读取图片失败，请重试', 'err');
          r.readAsDataURL(f);
        },
      });
      area.replaceChildren(el('div', { class: 'stack-sm' },
        existingPhotoUrl ? el('img', { class: 'photo-box', src: existingPhotoUrl, alt: '当前照片' }) : null,
        el('div', { class: 'muted' }, '未检测到摄像头或 HTTP 受限，可直接上传照片'),
        fi
      ));
    };

    const showPreview = (url, caption = '') => {
      area.replaceChildren(el('div', { class: 'row', style: 'align-items:flex-end' },
        el('img', { class: 'photo-box', src: url, alt: caption || '新拍摄照片' }),
        el('div', { class: 'stack-sm' },
          caption ? el('span', { class: 'muted-sm', style: 'color:var(--tone-ok);font-weight:600' }, caption) : null,
          btn('重拍', { size: 'sm', variant: 'outline', iconName: 'camera', onClick: () => { emit(null); startLiveCam(); } }),
          btn('清除', { size: 'sm', variant: 'ghost', onClick: () => { emit(null); showIdle(); } })
        )
      ));
    };
    currentPreviewFn = showPreview;

    const startLiveCam = async () => {
      release();
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        mountFile();
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, facingMode: 'user' } });
        if (!document.contains(area)) {
          stream.getTracks().forEach(t => t.stop());
          return;
        }
        cam = stream;
        const v = el('video', { class: 'cam-view', autoplay: true, playsinline: true, muted: true });
        v.srcObject = stream;
        area.replaceChildren(el('div', { class: 'stack-sm' },
          el('div', { class: 'cam-frame' }, v, el('div', { class: 'cam-guide', 'aria-hidden': 'true' })),
          el('div', { class: 'row' },
            btn('拍照', {
              iconName: 'camera',
              onClick: () => {
                if (!v.videoWidth || !v.videoHeight) { toast('摄像头画面加载中…', 'warn'); return; }
                const url = captureCropped3x4(v, v.videoWidth, v.videoHeight);
                emit(url.split(',')[1]);
                release();
                showPreview(url);
                sfx('ok');
              },
            }),
            btn('选图片', { size: 'sm', variant: 'outline', onClick: () => { release(); mountFile(); } }),
            btn('取消', { size: 'sm', variant: 'ghost', onClick: () => { release(); showIdle(); } })
          )
        ));
      } catch {
        mountFile();
      }
    };

    const showIdle = () => {
      area.replaceChildren(el('div', { class: 'row', style: 'align-items:flex-end' },
        existingPhotoUrl
          ? el('img', { class: 'photo-box', src: existingPhotoUrl, alt: '已有照片' })
          : el('div', { class: 'photo-empty' }, icon('user', 24), el('span', {}, '无照片')),
        el('div', { class: 'stack-sm' },
          btn(existingPhotoUrl ? '重新拍照' : '开启拍照', { size: 'sm', variant: 'outline', iconName: 'camera', onClick: startLiveCam }),
          btn('上传图片', { size: 'sm', variant: 'ghost', iconName: 'upload', onClick: mountFile })
        )
      ));
    };

    showIdle();
  }

  return { mount, release, setPreview };
}
