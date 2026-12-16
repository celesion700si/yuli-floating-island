// 人臉遮罩網頁版：不碰 DOM 的純運算（可在 Node 測試）。
// 框一律用正規化座標 {x,y,w,h}（0～1，左上原點）。

export const STYLES = [
  { id: 'blur', title: '高斯模糊' },
  { id: 'pixelate', title: '馬賽克' },
  { id: 'solid', title: '實心色塊' },
];

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export function clampUnit(r) {
  const x0 = clamp(r.x, 0, 1), y0 = clamp(r.y, 0, 1);
  const x1 = clamp(r.x + r.w, 0, 1), y1 = clamp(r.y + r.h, 0, 1);
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

/** 實際要遮的範圍：自動偵測的框往外擴（蓋住頭髮與下巴），手動與示範框照原樣。 */
export function maskRect(box, padding) {
  if (box.source !== 'detected' || !(padding > 0)) return clampUnit(box);
  const dx = (box.w * padding) / 2, dy = (box.h * padding) / 2;
  return clampUnit({ x: box.x - dx, y: box.y - dy * 1.4, w: box.w + dx * 2, h: box.h + dy * 2.4 });
}

/** 正規化 → 像素整數矩形，至少 1px，限制在圖內。 */
export function toPixels(r, W, H) {
  const x0 = Math.floor(r.x * W), y0 = Math.floor(r.y * H);
  const x1 = Math.ceil((r.x + r.w) * W), y1 = Math.ceil((r.y + r.h) * H);
  const x = clamp(x0, 0, W), y = clamp(y0, 0, H);
  return { x, y, w: clamp(x1, 0, W) - x, h: clamp(y1, 0, H) - y };
}

export function iou(a, b) {
  const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  if (!inter) return { iou: 0, overSmall: 0 };
  const ua = a.w * a.h, ub = b.w * b.h;
  return { iou: inter / (ua + ub - inter), overSmall: inter / Math.min(ua, ub) };
}

/**
 * 合併多次偵測（整張＋分塊）：同一張臉（重疊 >0.3，或小框大半落在大框內）只留一個框，
 * 而且取兩者的聯集，寧可遮多一點也不要漏。
 */
export function mergeDetections(dets) {
  const sorted = [...dets].sort((a, b) => b.score - a.score);
  const kept = [];
  for (const d of sorted) {
    const k = kept.find((k) => { const o = iou(k, d); return o.iou >= 0.3 || o.overSmall >= 0.6; });
    if (!k) { kept.push({ ...d }); continue; }
    const x0 = Math.min(k.x, d.x), y0 = Math.min(k.y, d.y);
    const x1 = Math.max(k.x + k.w, d.x + d.w), y1 = Math.max(k.y + k.h, d.y + d.h);
    Object.assign(k, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }
  return kept;
}

/**
 * 分塊：讓團體照裡的小臉在偵測模型（128×128 輸入）裡夠大。
 * 回傳像素矩形清單，每塊彼此重疊約 30%。
 */
export function tilesFor(W, H) {
  const tiles = [];
  const long = Math.max(W, H);
  const levels = long > 2400 ? [2, 3, 4] : long > 1000 ? [2, 3] : long > 500 ? [2] : [];
  for (const n of levels) {
    const tw = Math.ceil(W / (n - (n - 1) * 0.3));
    const th = Math.ceil(H / (n - (n - 1) * 0.3));
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const x = n === 1 ? 0 : Math.round(((W - tw) * i) / (n - 1));
      const y = n === 1 ? 0 : Math.round(((H - th) * j) / (n - 1));
      tiles.push({ x, y, w: Math.min(tw, W - x), h: Math.min(th, H - y) });
    }
  }
  return tiles;
}

/** 遮罩強度（0～1）→ 參數。和 Mac 版同一套比例。 */
export function blurRadius(side, s) { return Math.max(4, side * (0.06 + 0.2 * clamp(s, 0, 1))); }
export function pixelCell(side, s) { return Math.max(6, Math.round(side * (0.06 + 0.14 * clamp(s, 0, 1)))); }
export const SOLID = [41, 41, 46];

/**
 * 只改框內像素。data 是 RGBA Uint8ClampedArray（圖寬 W），r 是像素矩形。
 * 模糊只用框內像素（邊緣夾住），框外原封不動，也不會把框外的臉「借」進來。
 */
export function applyMask(data, W, H, r, style, strength) {
  if (r.w < 1 || r.h < 1) return;
  const side = Math.max(r.w, r.h);
  if (style === 'solid') {
    for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) {
      const i = (y * W + x) * 4; data[i] = SOLID[0]; data[i + 1] = SOLID[1]; data[i + 2] = SOLID[2]; data[i + 3] = 255;
    }
    return;
  }
  if (style === 'pixelate') {
    const c = pixelCell(side, strength);
    for (let by = r.y; by < r.y + r.h; by += c) for (let bx = r.x; bx < r.x + r.w; bx += c) {
      const ex = Math.min(bx + c, r.x + r.w), ey = Math.min(by + c, r.y + r.h);
      let s0 = 0, s1 = 0, s2 = 0, n = 0;
      for (let y = by; y < ey; y++) for (let x = bx; x < ex; x++) {
        const i = (y * W + x) * 4; s0 += data[i]; s1 += data[i + 1]; s2 += data[i + 2]; n++;
      }
      s0 /= n; s1 /= n; s2 /= n;
      for (let y = by; y < ey; y++) for (let x = bx; x < ex; x++) {
        const i = (y * W + x) * 4; data[i] = s0; data[i + 1] = s1; data[i + 2] = s2;
      }
    }
    return;
  }
  // 高斯模糊：三次方框模糊近似，可分離、O(n)。
  const sigma = blurRadius(side, strength);
  const rad = Math.max(1, Math.round(sigma * 0.95));
  const w = r.w, h = r.h;
  const buf = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = ((r.y + y) * W + (r.x + x)) * 4, o = (y * w + x) * 3;
    buf[o] = data[i]; buf[o + 1] = data[i + 1]; buf[o + 2] = data[i + 2];
  }
  const tmp = new Float32Array(buf.length);
  for (let pass = 0; pass < 3; pass++) {
    boxPass(buf, tmp, w, h, rad, true);
    boxPass(tmp, buf, w, h, rad, false);
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = ((r.y + y) * W + (r.x + x)) * 4, o = (y * w + x) * 3;
    data[i] = buf[o]; data[i + 1] = buf[o + 1]; data[i + 2] = buf[o + 2];
  }
}

function boxPass(src, dst, w, h, rad, horizontal) {
  const len = horizontal ? w : h, lines = horizontal ? h : w;
  const k = 1 / (2 * rad + 1);
  for (let l = 0; l < lines; l++) {
    const at = (p) => (horizontal ? (l * w + clamp(p, 0, len - 1)) : (clamp(p, 0, len - 1) * w + l)) * 3;
    let a0 = 0, a1 = 0, a2 = 0;
    for (let p = -rad; p <= rad; p++) { const o = at(p); a0 += src[o]; a1 += src[o + 1]; a2 += src[o + 2]; }
    for (let p = 0; p < len; p++) {
      const o = (horizontal ? l * w + p : p * w + l) * 3;
      dst[o] = a0 * k; dst[o + 1] = a1 * k; dst[o + 2] = a2 * k;
      const add = at(p + rad + 1), sub = at(p - rad);
      a0 += src[add] - src[sub]; a1 += src[add + 1] - src[sub + 1]; a2 += src[add + 2] - src[sub + 2];
    }
  }
}

/**
 * 讀 JPEG 的中繼資料：有沒有 EXIF、有沒有 GPS、相機型號、拍攝時間。
 * 不是 JPEG（PNG、已轉檔的照片）回傳 kind 不同。只讀不改。
 */
export function readJpegMeta(buf) {
  const u = new Uint8Array(buf);
  const out = { isJpeg: false, hasExif: false, hasGPS: false, model: '', date: '' };
  if (u.length < 4 || u[0] !== 0xff || u[1] !== 0xd8) return out;
  out.isJpeg = true;
  let p = 2;
  while (p + 4 <= u.length) {
    if (u[p] !== 0xff) break;
    const marker = u[p + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const size = (u[p + 2] << 8) | u[p + 3];
    if (marker === 0xe1 && size > 8 && u[p + 4] === 0x45 && u[p + 5] === 0x78 && u[p + 6] === 0x69 && u[p + 7] === 0x66) {
      out.hasExif = true;
      try { parseTiff(u, p + 10, p + 2 + size, out); } catch (_) { /* 壞掉的 EXIF：只回報有 EXIF */ }
    }
    p += 2 + size;
  }
  return out;
}

function parseTiff(u, t, end, out) {
  const le = u[t] === 0x49;
  const r16 = (o) => (le ? u[t + o] | (u[t + o + 1] << 8) : (u[t + o] << 8) | u[t + o + 1]);
  const r32 = (o) => (le ? (u[t + o] | (u[t + o + 1] << 8) | (u[t + o + 2] << 16)) + u[t + o + 3] * 16777216
    : u[t + o] * 16777216 + ((u[t + o + 1] << 16) | (u[t + o + 2] << 8) | u[t + o + 3]));
  const str = (o, n) => { let s = ''; for (let i = 0; i < n && t + o + i < end; i++) { const c = u[t + o + i]; if (!c) break; s += String.fromCharCode(c); } return s.trim(); };
  const ifd = (off, fn) => {
    if (!off || t + off + 2 > end) return;
    const n = r16(off);
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      if (t + e + 12 > end) return;
      fn(r16(e), r16(e + 2), r32(e + 4), e + 8);
    }
  };
  let exifOff = 0, gpsOff = 0;
  ifd(r32(4), (tag, type, count, vo) => {
    if (tag === 0x8825) gpsOff = r32(vo);
    if (tag === 0x8769) exifOff = r32(vo);
    if (tag === 0x0110 && type === 2) out.model = count > 4 ? str(r32(vo), count) : str(vo, count);
  });
  ifd(exifOff, (tag, type, count, vo) => { if (tag === 0x9003 && type === 2) out.date = str(r32(vo), count); });
  ifd(gpsOff, (tag) => { if (tag === 0x0002 || tag === 0x0004) out.hasGPS = true; });
}

export function metaLine(m) {
  if (!m) return '';
  if (!m.isJpeg) return '不是 JPEG，讀不到 EXIF（可能已被轉檔或本來就沒有）';
  if (!m.hasExif) return '沒有 EXIF・沒有 GPS';
  const bits = ['有 EXIF', m.hasGPS ? '有 GPS 位置' : '沒有 GPS'];
  if (m.model) bits.push(m.model);
  if (m.date) bits.push(m.date);
  return bits.join('・');
}
