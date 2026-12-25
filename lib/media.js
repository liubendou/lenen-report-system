'use strict';
// 磁盘媒体引擎（零依赖）：魔数校验 JPEG/PNG/WebP + 落盘 ${DATA_DIR}/uploads/YYYY-MM/<uuid>.<ext> + 防路径穿越
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ApiError, now, intId, campusInScope } = require('./util');

const MAX_BYTES = 600 * 1024;
const ALLOWED_MODULES = new Set(['repair', 'patrol', 'issue', 'other']);

function detectAllowedImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: 'png' };
  }
  // WebP: RIFF....WEBP
  if (
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

function decodeImageInput({ data_url, b64 }) {
  let raw = '';
  if (typeof data_url === 'string' && data_url.trim()) {
    const m = data_url.trim().match(/^data:([^;]+);base64,(.+)$/s);
    if (!m) throw new ApiError(400, '图片 data_url 格式无效');
    const declared = String(m[1] || '').toLowerCase().trim();
    if (declared.includes('svg') || declared.includes('html') || declared.includes('xml')) {
      throw new ApiError(400, '仅支持 JPEG / PNG / WebP 图片，禁止上传 SVG/HTML');
    }
    raw = m[2];
  } else if (typeof b64 === 'string' && b64.trim()) {
    raw = b64.trim();
    if (/^data:/i.test(raw)) {
      const m = raw.match(/^data:([^;]+);base64,(.+)$/s);
      if (!m) throw new ApiError(400, '图片 base64 格式无效');
      const declared = String(m[1] || '').toLowerCase().trim();
      if (declared.includes('svg') || declared.includes('html') || declared.includes('xml')) {
        throw new ApiError(400, '仅支持 JPEG / PNG / WebP 图片，禁止上传 SVG/HTML');
      }
      raw = m[2];
    }
  } else {
    throw new ApiError(400, '请提供图片数据（data_url 或 b64）');
  }
  const maxCleanLen = Math.ceil(MAX_BYTES * 4 / 3) + 64;
  // 先拦截明显超大的原始输入（防止对数 MB 空白填充执行全串正则替换）
  if (raw.length > maxCleanLen * 2 + 4096) {
    throw new ApiError(400, `图片过大，单张请控制在 ${Math.round(MAX_BYTES / 1024)}KB 以内`);
  }
  const clean = raw.replace(/\s+/g, '');
  if (!clean) throw new ApiError(400, '图片数据为空');
  // Quick upper bound check before decoding huge payloads
  if (clean.length > maxCleanLen) {
    throw new ApiError(400, `图片过大，单张请控制在 ${Math.round(MAX_BYTES / 1024)}KB 以内`);
  }
  const buf = Buffer.from(clean, 'base64');
  if (!buf.length) throw new ApiError(400, '图片解码为空');
  if (buf.length > MAX_BYTES) {
    throw new ApiError(400, `图片过大（${Math.round(buf.length / 1024)}KB），单张请控制在 ${Math.round(MAX_BYTES / 1024)}KB 以内`);
  }
  const info = detectAllowedImage(buf);
  if (!info) {
    throw new ApiError(400, '仅支持有效的 JPEG / PNG / WebP 图片文件');
  }
  return { buf, ...info };
}

function getUploadsRoot(dataDir) {
  return path.resolve(dataDir, 'uploads');
}

function readMediaSafe(dataDir, relPath) {
  const rel = String(relPath || '').trim();
  if (!rel || rel.includes('\0')) throw new ApiError(400, '无效的媒体路径');
  const root = getUploadsRoot(dataDir);
  const full = path.resolve(root, rel);
  if (!full.startsWith(root + path.sep)) {
    throw new ApiError(403, '禁止访问越界文件路径');
  }
  if (!fs.existsSync(full)) {
    throw new ApiError(404, '图片文件不存在');
  }
  const rootReal = fs.realpathSync(root);
  const fullReal = fs.realpathSync(full);
  if (!fullReal.startsWith(rootReal + path.sep)) {
    throw new ApiError(403, '禁止访问越界文件路径');
  }
  const st = fs.lstatSync(fullReal);
  if (!st.isFile()) throw new ApiError(404, '图片文件不存在');
  return fs.readFileSync(fullReal);
}

function saveMediaFile(dbOrQ, dataDir, { data_url, b64, module: modName, campus, user } = {}) {
  const q = dbOrQ && typeof dbOrQ.run === 'function' ? dbOrQ : (dbOrQ && dbOrQ.q);
  if (!q) throw new Error('saveMediaFile requires db query handle');
  const { buf, mime, ext } = decodeImageInput({ data_url, b64 });
  const mod = ALLOWED_MODULES.has(String(modName || '').trim()) ? String(modName).trim() : 'other';
  const cp = String(campus || '').trim().slice(0, 40);
  const uuid = crypto.randomUUID();
  const ym = now().slice(0, 7); // YYYY-MM
  const root = getUploadsRoot(dataDir);
  const subDir = path.resolve(root, ym);
  if (!subDir.startsWith(root + path.sep)) {
    throw new ApiError(400, '媒体目录无效');
  }
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.mkdirSync(subDir, { recursive: true, mode: 0o700 });
  const rootReal = fs.realpathSync(root);
  const subReal = fs.realpathSync(subDir);
  if (!subReal.startsWith(rootReal + path.sep)) {
    throw new ApiError(400, '媒体目录无效');
  }
  const relPath = `${ym}/${uuid}.${ext}`;
  const fullPath = path.resolve(subReal, `${uuid}.${ext}`);
  if (!fullPath.startsWith(rootReal + path.sep)) {
    throw new ApiError(400, '媒体路径无效');
  }
  fs.writeFileSync(fullPath, buf, { mode: 0o600 });
  const ts = now();
  const by = user && typeof user === 'object' ? String(user.username || '') : String(user || '');
  let id = null;
  try {
    const r = q.run(
      `INSERT INTO media_files(uuid,campus,module,rel_path,mime,size,uploaded_by,at)
       VALUES(?,?,?,?,?,?,?,?)`,
      uuid, cp, mod, relPath, mime, buf.length, by, ts
    );
    id = Number(r.lastInsertRowid);
  } catch (e) {
    try { fs.unlinkSync(fullPath); } catch {}
    throw e;
  }
  return {
    id,
    uuid,
    url: `/api/media?id=${id}`,
    mime,
    size: buf.length,
    campus: cp,
    module: mod,
  };
}

function assertMediaInScope(dbOrQ, mediaId, user, campus) {
  const q = dbOrQ && typeof dbOrQ.one === 'function' ? dbOrQ : (dbOrQ && dbOrQ.q);
  const id = intId(mediaId);
  if (!id) throw new ApiError(400, '无效的图片 ID');
  const row = q.one('SELECT * FROM media_files WHERE id=?', id);
  if (!row) throw new ApiError(404, '找不到对应的图片记录');
  if (!campusInScope(user, row.campus, q)) {
    throw new ApiError(403, '该图片不在你的数据范围内');
  }
  if (campus !== undefined && campus !== null && String(campus).trim() !== '' && row.campus && String(row.campus) !== String(campus).trim()) {
    throw new ApiError(400, '所选图片与当前工单校区不一致');
  }
  return row;
}

module.exports = {
  MAX_BYTES,
  detectAllowedImage,
  saveMediaFile,
  assertMediaInScope,
  readMediaSafe,
};
