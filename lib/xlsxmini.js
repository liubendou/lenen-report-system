'use strict';
// 极简 .xlsx / CSV 解析与生成（零依赖：zlib + 边界/Zip炸弹防护 + UTF-8/GB18030 + CSV 公式注入防护）
const zlib = require('node:zlib');
const { ApiError } = require('./util');

const MAX_ENTRIES = 200;
const MAX_ENTRY_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 30 * 1024 * 1024;
const MAX_ROWS = 50000;
const MAX_COLS = 500;
const MAX_CELLS = 500000;

function readZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new ApiError(400, '不是有效的 zip/xlsx 文件');
  const minEocd = Math.max(0, buf.length - 22 - 65535);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new ApiError(400, '不是有效的 zip/xlsx 文件');
  const count = buf.readUInt16LE(eocd + 10);
  if (count > MAX_ENTRIES) throw new ApiError(400, 'xlsx 压缩包条目过多');
  let off = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  let totalOut = 0;

  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const uncompSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const cmtLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    if (off + 46 + nameLen > buf.length) throw new ApiError(400, 'xlsx 文件结构损坏');
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    off += 46 + nameLen + extraLen + cmtLen;

    if (compSize === 0 || name.endsWith('/')) continue;
    if (method !== 0 && method !== 8) continue;
    if (uncompSize > MAX_ENTRY_BYTES) throw new ApiError(400, 'xlsx 解压内容过大');
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new ApiError(400, 'xlsx 本地条目损坏');
    }
    const nl = buf.readUInt16LE(localOff + 26);
    const el = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + nl + el;
    if (dataStart + compSize > buf.length) throw new ApiError(400, 'xlsx 数据越界');
    const data = buf.subarray(dataStart, dataStart + compSize);
    let out;
    if (method === 8) {
      try { out = zlib.inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES }); }
      catch { throw new ApiError(400, 'xlsx 解压失败或体积超限'); }
    } else {
      out = data;
    }
    totalOut += out.length;
    if (totalOut > MAX_TOTAL_BYTES) throw new ApiError(400, 'xlsx 解压总大小超限');
    files.set(name, out);
  }
  return files;
}

function safeFromCodePoint(cp) {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10FFFF) return '';
  return String.fromCodePoint(cp);
}

function xmlText(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeFromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeFromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');
}

// 线性时间 XML 标签扫描器，避免跨文件惰性正则 [\s\S]*? 回溯阻塞事件循环
function forEachElement(xml, tag, cb) {
  const open = '<' + tag;
  const close = '</' + tag + '>';
  let pos = 0;
  while (pos < xml.length) {
    const start = xml.indexOf(open, pos);
    if (start < 0) break;
    const after = xml[start + open.length];
    if (after !== '>' && after !== '/' && after !== ' ' && after !== '\t' && after !== '\r' && after !== '\n') {
      pos = start + open.length;
      continue;
    }
    const gt = xml.indexOf('>', start + open.length);
    if (gt < 0) break;
    if (xml[gt - 1] === '/') {
      cb(xml.slice(start + open.length, gt - 1), '');
      pos = gt + 1;
      continue;
    }
    const end = xml.indexOf(close, gt + 1);
    if (end < 0) break;
    cb(xml.slice(start + open.length, gt), xml.slice(gt + 1, end));
    pos = end + close.length;
  }
}

function stripTags(s) {
  let out = '';
  let inTag = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '<') inTag = true;
    else if (ch === '>') inTag = false;
    else if (!inTag) out += ch;
  }
  return out;
}

function getTagText(inner, tag) {
  let out = '';
  forEachElement(inner, tag, (_attrs, body) => { out += stripTags(body); });
  return out;
}

function stripElement(xml, tag) {
  const open = '<' + tag;
  const close = '</' + tag + '>';
  let out = '';
  let pos = 0;
  while (pos < xml.length) {
    const start = xml.indexOf(open, pos);
    if (start < 0) { out += xml.slice(pos); break; }
    const after = xml[start + open.length];
    if (after !== '>' && after !== '/' && after !== ' ' && after !== '\t' && after !== '\r' && after !== '\n') {
      out += xml.slice(pos, start + open.length);
      pos = start + open.length;
      continue;
    }
    const gt = xml.indexOf('>', start + open.length);
    if (gt < 0) { out += xml.slice(pos); break; }
    out += xml.slice(pos, start);
    if (xml[gt - 1] === '/') { pos = gt + 1; continue; }
    const end = xml.indexOf(close, gt + 1);
    if (end < 0) break;
    pos = end + close.length;
  }
  return out;
}

function colToIdx(ref) {
  let n = 0;
  for (const ch of ref) {
    if (ch >= 'A' && ch <= 'Z') n = n * 26 + (ch.charCodeAt(0) - 64);
  }
  return Math.max(0, n - 1);
}

function parseXlsx(buf) {
  const files = readZip(buf);
  const shared = [];
  const ssBuf = files.get('xl/sharedStrings.xml');
  if (ssBuf) {
    const xml = ssBuf.toString('utf8');
    forEachElement(xml, 'si', (_attrs, siInner) => {
      const cleaned = stripElement(siInner, 'rPh');
      shared.push(xmlText(getTagText(cleaned, 't')));
    });
  }
  const sheetNames = [...files.keys()]
    .filter(k => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
    .sort((a, b) => Number(a.match(/sheet(\d+)/)[1]) - Number(b.match(/sheet(\d+)/)[1]));
  const sheetName = sheetNames[0];
  if (!sheetName) throw new ApiError(400, 'xlsx 里没有工作表');
  const xml = files.get(sheetName).toString('utf8');
  const rows = [];
  let totalAllocated = 0;
  let stop = false;
  forEachElement(xml, 'row', (rowAttrs, rowInner) => {
    if (stop) return;
    const rAttr = Number((rowAttrs.match(/\br="(\d+)"/) || [])[1]);
    if (Number.isInteger(rAttr) && rAttr >= 1 && rAttr <= MAX_ROWS) {
      while (rows.length < rAttr - 1) rows.push([]);
    }
    const cells = [];
    forEachElement(rowInner, 'c', (cAttrs, cInner) => {
      if (stop) return;
      const ref = (cAttrs.match(/\br="([A-Z]+)\d+"/) || [])[1] || '';
      const idx = ref ? Math.min(colToIdx(ref), MAX_COLS) : Math.min(cells.length, MAX_COLS);
      const t = (cAttrs.match(/\bt="([^"]+)"/) || [])[1] || '';
      let v = '';
      if (t === 's') {
        const i = Number(getTagText(cInner, 'v'));
        v = shared[i] ?? '';
      } else if (t === 'inlineStr') {
        v = xmlText(getTagText(cInner, 't'));
      } else {
        v = xmlText(getTagText(cInner, 'v').trim());
      }
      if ((t === '' || t === 'n') && /^-?\d+(\.\d+)?E[+-]?\d+$/i.test(v)) {
        const num = Number(v);
        if (Number.isFinite(num) && Math.abs(num) < 1e20 && Math.abs(num) >= 1e-6) {
          v = String(num);
        }
      }
      if (idx + 1 > cells.length) {
        totalAllocated += (idx + 1 - cells.length);
        if (totalAllocated > MAX_CELLS) {
          throw new ApiError(400, `表格单元格总数超出安全上限（${MAX_CELLS}）`);
        }
        while (cells.length < idx) cells.push('');
      }
      cells[idx] = v;
    });
    rows.push(cells);
    if (rows.length >= MAX_ROWS) stop = true;
  });
  return rows;
}

function decodeText(buf) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try { return new TextDecoder('gb18030').decode(buf); }
    catch { return buf.toString('utf8'); }
  }
}

function parseCsv(text) {
  let s = String(text);
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
  const rows = [];
  let row = [];
  let cell = '';
  let inQ = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; } else inQ = false;
      } else cell += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); cell = ''; rows.push(row); row = [];
      if (rows.length >= MAX_ROWS) break;
    } else cell += ch;
  }
  if ((cell !== '' || row.length) && rows.length < MAX_ROWS) { row.push(cell); rows.push(row); }
  return rows;
}

function parseSpreadsheet(filename, b64) {
  if (typeof b64 !== 'string') throw new ApiError(400, '文件内容无效');
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) throw new ApiError(400, '文件是空的');
  const fn = String(filename || '');
  if (/\.xlsx$/i.test(fn)) return parseXlsx(buf);
  if (/\.(csv|txt)$/i.test(fn)) return parseCsv(decodeText(buf));
  throw new ApiError(400, '仅支持 .xlsx / .csv / .txt 格式（若为旧版 .xls 请另存为 .xlsx）');
}

function toCsv(rows) {
  const esc = c => {
    let s = String(c ?? '');
    // 防 CSV 公式注入（保留纯负数数字如 -5；兼容前导空白/换行变体）
    if (/^[\s\t\r]*[=+\-@\t\r]/.test(s) && !/^-\d+(\.\d+)?$/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return '\uFEFF' + rows.map(r => r.map(esc).join(',')).join('\r\n');
}

/* ---- 生成最小 .xlsx（inlineStr 单元格，全部按文本写入，身份证不被 Excel 转成科学计数） ---- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function xmlEsc(s) {
  return String(s ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function colRef(n) {
  let s = '';
  n += 1;
  while (n > 0) {
    s = String.fromCharCode(65 + (n - 1) % 26) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function buildZip(entries) {
  const chunks = [];
  const central = [];
  let off = 0;
  for (const [name, data] of entries) {
    const nb = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nb.length, 26);
    chunks.push(lh, nb, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    central.push(Buffer.concat([ch, nb]));
    off += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...chunks, cd, eocd]);
}

function safeSheetText(v) {
  const s = String(v ?? '');
  if (/^[\s\t\r]*[=+\-@\t\r]/.test(s) && !/^-\d+(\.\d+)?$/.test(s)) return "'" + s;
  return s;
}

function makeXlsxMulti(sheets) {
  const list = (Array.isArray(sheets) && sheets.length ? sheets : [{ name: 'Sheet1', rows: [] }]).map((sh, idx) => {
    const rawName = String(sh.name || `Sheet${idx + 1}`).replace(/[\\/*?:[\]]/g, '_').slice(0, 31) || `Sheet${idx + 1}`;
    return { name: rawName, rows: Array.isArray(sh.rows) ? sh.rows : [] };
  });
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const entries = [];
  const overrides = ['<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'];
  const rels = [];
  const sheetTags = [];

  list.forEach((sh, i) => {
    const id = i + 1;
    const sheetXml = head + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      sh.rows.map((r, ri) => {
        const cells = (Array.isArray(r) ? r : []).map((v, ci) => (v === '' || v == null) ? null :
          `<c r="${colRef(ci)}${ri + 1}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(safeSheetText(v))}</t></is></c>`).filter(Boolean).join('');
        return `<row r="${ri + 1}">${cells}</row>`;
      }).join('') + '</sheetData></worksheet>';
    entries.push([`xl/worksheets/sheet${id}.xml`, Buffer.from(sheetXml)]);
    overrides.push(`<Override PartName="/xl/worksheets/sheet${id}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);
    rels.push(`<Relationship Id="rId${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${id}.xml"/>`);
    sheetTags.push(`<sheet name="${xmlEsc(sh.name)}" sheetId="${id}" r:id="rId${id}"/>`);
  });

  const wb = head + `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetTags.join('')}</sheets></workbook>`;
  return buildZip([
    ['[Content_Types].xml', Buffer.from(head + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`)],
    ['_rels/.rels', Buffer.from(head + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')],
    ['xl/workbook.xml', Buffer.from(wb)],
    ['xl/_rels/workbook.xml.rels', Buffer.from(head + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`)],
    ...entries,
  ]);
}

function makeXlsx(rows, sheetName = 'Sheet1') {
  return makeXlsxMulti([{ name: sheetName, rows }]);
}

function normalizeTableRows(rawRows) {
  const rows = Array.isArray(rawRows) ? rawRows : [];
  if (!rows.length) {
    return { headers: [], dataRows: [], headerRowIdx: 0, mergedSubHeader: false, skippedBannerRows: 0 };
  }
  const cleanHdr = (v) => String(v ?? '').replace(/[\r\n\t\s]+/g, '').trim();
  const nonEmptyCount = (r) => (Array.isArray(r) ? r.filter(c => cleanHdr(c) !== '').length : 0);

  let headerRowIdx = 0;
  let skippedBannerRows = 0;
  const scanMax = Math.min(5, rows.length);
  for (let i = 0; i < scanMax; i++) {
    const cnt = nonEmptyCount(rows[i]);
    if (cnt === 0) {
      skippedBannerRows += 1;
      continue;
    }
    if (cnt <= 2) {
      let hasHeaderAhead = false;
      for (let j = i + 1; j < Math.min(rows.length, i + 5); j++) {
        if (nonEmptyCount(rows[j]) >= 3) { hasHeaderAhead = true; break; }
      }
      if (hasHeaderAhead) {
        skippedBannerRows += 1;
        continue;
      }
    }
    headerRowIdx = i;
    break;
  }

  const parentRaw = Array.isArray(rows[headerRowIdx]) ? rows[headerRowIdx] : [];
  let headers = parentRaw.map(cleanHdr);
  let mergedSubHeader = false;
  let dataStart = headerRowIdx + 1;

  if (headerRowIdx + 1 < rows.length) {
    const subRaw = Array.isArray(rows[headerRowIdx + 1]) ? rows[headerRowIdx + 1] : [];
    const subClean = subRaw.map(cleanHdr);
    const subNonEmpty = subClean.filter(Boolean);
    const keyIdxes = [];
    for (let i = 0; i < headers.length; i++) {
      if (['姓名', '学生姓名', '报到号', '报道号', '身份证号', '身份证'].includes(headers[i])) keyIdxes.push(i);
    }
    const keysEmptyInSub = keyIdxes.length ? keyIdxes.every(i => !subClean[i]) : (!subClean[0] && !subClean[1]);
    const hasSubKeyword = subNonEmpty.some(t => /定金收据|住宿收据|学生本人电话|本人电话|家长电话|父母电话|紧急电话|联系方式|收据|签到|已缴|未缴|余款|欠费|手机号|手机|紧急联系人|学校|院校|专业|报到号|课型|年级|民族|房型|户型|金额|费用|住宿费/.test(t));
    const hasPhoneOrId = subNonEmpty.some(t => {
      const compact = t.replace(/[\s-]+/g, '');
      return /^1\d{10}$/.test(compact) || /^\d{17}[\dXx]$/.test(compact);
    });
    if (subNonEmpty.length > 0 && keysEmptyInSub && hasSubKeyword && !hasPhoneOrId) {
      const maxLen = Math.max(headers.length, subClean.length);
      const merged = [];
      let activeGroup = '';
      for (let i = 0; i < maxLen; i++) {
        const p = headers[i] || '';
        const sub = subClean[i] || '';
        if (p && sub) {
          activeGroup = p;
        } else if (p && !sub) {
          activeGroup = '';
        } else if (!p && !sub) {
          activeGroup = '';
        }
        const effGroup = p || activeGroup || ((!p && sub && /住宿费/.test(headers[i + 1] || '')) ? (headers[i + 1] || '') : '');
        if (sub && /住宿费/.test(effGroup)) {
          if (/房型|户型|间/.test(sub)) merged.push('住宿费-房型');
          else if (/金额|费用|元|数额/.test(sub)) merged.push('住宿费-金额');
          else merged.push(`住宿费-${sub}`);
        } else {
          merged.push(sub || p || '');
        }
      }
      headers = merged;
      mergedSubHeader = true;
      dataStart = headerRowIdx + 2;
    }
  }

  const keyDataCols = [];
  for (let i = 0; i < headers.length; i++) {
    if (['姓名', '名字', '学生姓名', '学生本人电话', '本人电话', '手机号', '电话', '联系电话', '手机', '身份证号', '身份证', '证件号', '身份证号码'].includes(headers[i])) {
      keyDataCols.push(i);
    }
  }
  const rawDataRows = rows.slice(dataStart);
  const dataRows = rawDataRows.filter((r) => {
    if (!Array.isArray(r)) return false;
    const nonEmpty = r.map(cleanHdr).filter(Boolean);
    if (!nonEmpty.length) return false;
    if (keyDataCols.length > 0) {
      const hasAnyKey = keyDataCols.some(idx => cleanHdr(r[idx]) !== '');
      if (!hasAnyKey) return false;
      if (nonEmpty.length === 1 && /^(注|备注|说明|提示|填写说明|填表说明|注意事项)[：:]/.test(nonEmpty[0])) {
        return false;
      }
    }
    return true;
  });

  return {
    headers,
    dataRows,
    headerRowIdx,
    mergedSubHeader,
    skippedBannerRows,
  };
}

module.exports = { parseSpreadsheet, normalizeTableRows, toCsv, parseCsv, makeXlsx, makeXlsxMulti };
