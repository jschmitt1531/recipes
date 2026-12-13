// Reading recipes out of photos (OCR) and Word documents, plus image compression.
// Heavy libraries load only when first used.
import { layoutText, linesFromBlocks } from './ocr-layout.js';

const TESSERACT = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
const MAMMOTH = 'https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js';

const loaded = {};
function loadScript(src) {
  if (!loaded[src]) {
    loaded[src] = new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src; s.async = true; s.crossOrigin = 'anonymous';
      s.onload = res; s.onerror = () => { delete loaded[src]; rej(new Error('Could not load a helper library. Check your internet connection and try again.')); };
      document.head.appendChild(s);
    });
  }
  return loaded[src];
}

function readAsDataURL(file) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(file); });
}
// Open a photo without first turning it into a huge text string (12 MP phone photos would use a
// lot of memory, and iOS reloads pages that use too much).
async function loadPhoto(file) {
  if (typeof file === 'string') return loadImage(file);
  const url = URL.createObjectURL(file);
  try { return await loadImage(url); } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
}
function loadImage(src) {
  return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('That image could not be opened. Try a JPG or PNG.')); i.src = src; });
}

// Resize + JPEG-compress so photos sync quickly and fit the free database plan.
export async function compressImage(fileOrDataUrl, maxSide = 1400, quality = 0.78) {
  const img = await loadPhoto(fileOrDataUrl);
  let { width: w, height: h } = img;
  const k = Math.min(1, maxSide / Math.max(w, h));
  w = Math.round(w * k); h = Math.round(h * k);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  let q = quality, out = c.toDataURL('image/jpeg', q);
  while (out.length > 850000 && q > 0.4) { q -= 0.1; out = c.toDataURL('image/jpeg', q); }
  return out;
}

// ---------------------------------------------------------------- photo reading (OCR)
// Pipeline: load (phone orientation respected) -> scale -> even out shadows -> find which way
// is up -> read with deskew -> rebuild the layout from word positions (ocr-layout.js).

let workerP = null, idleTimer = null, progressCb = null;
async function getWorker() {
  clearTimeout(idleTimer);
  if (!workerP) {
    workerP = (async () => {
      await loadScript(TESSERACT);
      return window.Tesseract.createWorker('eng', 1, {
        logger: (m) => { if (m.status === 'recognizing text' && progressCb) progressCb(m.progress); },
      });
    })().catch((e) => { workerP = null; throw e; });
  }
  return workerP;
}
function releaseWorkerSoon() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => { const w = workerP; workerP = null; if (w) (await w).terminate(); }, 90000);
}

// Draw the photo upright (browsers apply the phone's EXIF rotation), scaled so text is big enough.
function photoCanvas(img, maxSide, minSide = 0) {
  let k = Math.min(1, maxSide / Math.max(img.width, img.height));
  if (Math.max(img.width, img.height) * k < minSide) k = minSide / Math.max(img.width, img.height);
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, c.width, c.height);
  return c;
}
function rotated(src, deg) {
  if (!deg) return src;
  const c = document.createElement('canvas');
  const swap = deg % 180 !== 0;
  c.width = swap ? src.height : src.width; c.height = swap ? src.width : src.height;
  const ctx = c.getContext('2d');
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate((deg * Math.PI) / 180);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
}
// Grayscale, then divide by a heavily blurred copy: removes shadows, glare and uneven light
// (very common on phone photos of cards and books) while keeping the letters' edges.
function evenOutLight(src) {
  // Memory-light (phones reload the page if it uses too much): one full-size pixel buffer,
  // background from a tiny blurred copy, dark boxes found on a small copy.
  const w = src.width, h = src.height;
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0);
  // solid dark boxes (title boxes), looked for on a small copy and scaled back up
  {
    const k = Math.min(1, 1000 / Math.max(w, h));
    const dw = Math.max(1, Math.round(w * k)), dh = Math.max(1, Math.round(h * k));
    const d = document.createElement('canvas'); d.width = dw; d.height = dh;
    const dctx = d.getContext('2d', { willReadFrequently: true });
    dctx.drawImage(src, 0, 0, dw, dh);
    c.darkBoxes = findDarkBoxes(dctx.getImageData(0, 0, dw, dh).data, dw, dh)
      .map((bx) => ({ x: Math.round(bx.x / k), y: Math.round(bx.y / k), w: Math.min(w, Math.round(bx.w / k)), h: Math.min(h, Math.round(bx.h / k)), count: bx.count }));
  }
  // Background estimate: shrink a lot, blur, grow back. Done by hand so it behaves the same on
  // every browser: Safari (all iPhone browsers) ignores canvas blur filters and can sample single
  // pixels when shrinking a lot, which would put letters into the "background" and erase them.
  const sw = Math.max(8, Math.round(w / 28)), sh = Math.max(8, Math.round(h / 28));
  let cur = src, cw = w, chh = h;
  while (cw / 2 >= sw * 1.5 && chh / 2 >= sh * 1.5) { // halve step by step: each step averages 2x2
    const nw = Math.round(cw / 2), nh = Math.round(chh / 2);
    const t = document.createElement('canvas'); t.width = nw; t.height = nh;
    const tctx = t.getContext('2d');
    tctx.imageSmoothingEnabled = true; tctx.imageSmoothingQuality = 'high';
    tctx.drawImage(cur, 0, 0, cw, chh, 0, 0, nw, nh);
    cur = t; cw = nw; chh = nh;
  }
  const small = document.createElement('canvas'); small.width = sw; small.height = sh;
  const sctx = small.getContext('2d', { willReadFrequently: true });
  sctx.imageSmoothingEnabled = true; sctx.imageSmoothingQuality = 'high';
  sctx.drawImage(cur, 0, 0, cw, chh, 0, 0, sw, sh);
  { // two passes of a 3x3 box blur on the tiny copy
    const sdata = sctx.getImageData(0, 0, sw, sh), d = sdata.data;
    let gArr = new Float32Array(sw * sh);
    for (let k = 0, i = 0; k < sw * sh; k++, i += 4) gArr[k] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    for (let pass = 0; pass < 2; pass++) {
      const o = new Float32Array(sw * sh);
      for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
        let sum = 0, cnt = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const yy = y + dy, xx = x + dx;
          if (yy >= 0 && xx >= 0 && yy < sh && xx < sw) { sum += gArr[yy * sw + xx]; cnt++; }
        }
        o[y * sw + x] = sum / cnt;
      }
      gArr = o;
    }
    for (let k = 0, i = 0; k < sw * sh; k++, i += 4) { d[i] = d[i + 1] = d[i + 2] = gArr[k]; d[i + 3] = 255; }
    sctx.putImageData(sdata, 0, 0);
  }
  const img = ctx.getImageData(0, 0, w, h);
  const px = img.data;
  // reuse the output canvas to hold the grown-back background briefly (no extra full-size canvas)
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(small, 0, 0, w, h);
  const bg = ctx.getImageData(0, 0, w, h).data;
  for (let i = 0; i < px.length; i += 4) {
    const g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    const b = 0.299 * bg[i] + 0.587 * bg[i + 1] + 0.114 * bg[i + 2];
    let v = b > 8 ? (g / b) * 255 : g; // paper -> white, ink stays dark
    v = 255 * Math.pow(Math.min(1, Math.max(0, (v - 40) / 205)), 1.4); // gentle curve keeps thin strokes
    px[i] = px[i + 1] = px[i + 2] = v;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}
// Solid dark boxes (e.g. the white-on-blue title box on meal-kit cards). Text there is light
// on dark, which the reader can't see after evening out the light, so those boxes are read
// again separately with the colours reversed. Busy dark areas (food photos) are skipped.
function findDarkBoxes(px, w, h) {
  // A tile is part of a solid dark box when most of its pixels are dark and those dark pixels
  // are nearly the same shade (the light lettering is the minority and is ignored). Tiles only
  // join a box if their colour matches, so a blue title box isn't merged with a dark food photo.
  const T = Math.max(16, Math.round(Math.max(w, h) / 60));
  const tw = Math.ceil(w / T), th = Math.ceil(h / T);
  const ok = new Uint8Array(tw * th), col = new Float32Array(tw * th * 3);
  for (let ty = 0; ty < th; ty++) for (let tx = 0; tx < tw; tx++) {
    let s1 = 0, s2 = 0, nd = 0, c = 0, R = 0, Gs = 0, Bs = 0;
    for (let y = ty * T; y < Math.min(h, ty * T + T); y += 2) for (let x = tx * T; x < Math.min(w, tx * T + T); x += 2) {
      const i = (y * w + x) * 4, v = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]; c++;
      if (v < 110) { nd++; s1 += v; s2 += v * v; R += px[i]; Gs += px[i + 1]; Bs += px[i + 2]; }
    }
    const t = ty * tw + tx;
    if (nd > 1) {
      const m = s1 / nd, sd = Math.sqrt(Math.max(0, s2 / nd - m * m));
      ok[t] = nd >= c * 0.55 && sd < 14 ? 1 : 0;
      col[t * 3] = R / nd; col[t * 3 + 1] = Gs / nd; col[t * 3 + 2] = Bs / nd;
    }
  }
  const same = (a, b) => Math.abs(col[a * 3] - col[b * 3]) < 14 && Math.abs(col[a * 3 + 1] - col[b * 3 + 1]) < 14 && Math.abs(col[a * 3 + 2] - col[b * 3 + 2]) < 14;
  const seen = new Uint8Array(tw * th), boxes = [];
  for (let i = 0; i < tw * th; i++) {
    if (seen[i] || !ok[i]) continue;
    const stack = [i]; seen[i] = 1;
    let x0 = tw, y0 = th, x1 = 0, y1 = 0, count = 0;
    while (stack.length) {
      const k = stack.pop(), x = k % tw, y = (k / tw) | 0;
      count++;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const xx = x + dx, yy = y + dy, kk = yy * tw + xx;
        if (xx >= 0 && yy >= 0 && xx < tw && yy < th && !seen[kk] && ok[kk] && same(k, kk)) { seen[kk] = 1; stack.push(kk); }
      }
    }
    const fill = count / ((x1 - x0 + 1) * (y1 - y0 + 1));
    if (count >= tw * th * 0.012 && count <= tw * th * 0.8 && fill > 0.4) {
      boxes.push({ x: x0 * T, y: y0 * T, w: Math.min(w, (x1 + 1) * T) - x0 * T, h: Math.min(h, (y1 + 1) * T) - y0 * T, count });
    }
  }
  return boxes.sort((a, b) => b.count - a.count).slice(0, 2);
}
// Read a light-on-dark box from the original photo with colours reversed; return its words
// in page coordinates.
async function readDarkBox(worker, photo, box) {
  const c = document.createElement('canvas');
  c.width = box.w; c.height = box.h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(photo, box.x, box.y, box.w, box.h, 0, 0, box.w, box.h);
  const img = ctx.getImageData(0, 0, box.w, box.h), px = img.data;
  let lo = 255, hi = 0;
  for (let i = 0; i < px.length; i += 4) { const g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]; px[i] = g; lo = Math.min(lo, g); hi = Math.max(hi, g); }
  for (let i = 0; i < px.length; i += 4) { const v = 255 - ((px[i] - lo) / Math.max(1, hi - lo)) * 255; px[i] = px[i + 1] = px[i + 2] = v; }
  ctx.putImageData(img, 0, 0);
  const { data } = await worker.recognize(c, {}, { text: false, blocks: true });
  return linesFromBlocks(data.blocks).map((l) => ({ words: l.words.map((wd) => ({ ...wd, x0: wd.x0 + box.x, x1: wd.x1 + box.x, y0: wd.y0 + box.y, y1: wd.y1 + box.y })) }));
}

// How "readable" a quick OCR pass is: confident words that look like real words.
function readability(data) {
  const ws = (data.words || []).filter((w) => w.confidence >= 60 && /\p{L}{3,}/u.test(w.text) && /[aeiouy]/i.test(w.text));
  return ws.reduce((s, w) => s + w.text.length, 0);
}

// Returns { text, title, confidence (0-100), rotation (degrees turned) }.
export async function ocrImage(file, onProgress, opts = {}) {
  const say = (p, msg) => onProgress && onProgress(p, msg);
  say(0, 'Loading the text reader…');
  const img = await loadPhoto(file);
  const worker = await getWorker();
  try {
    // 1) Which way is up? Quick low-resolution reads at each angle; upright photos stop early.
    say(0, 'Checking which way up the photo is…');
    const quick = evenOutLight(photoCanvas(img, 1100));
    let best = { deg: 0, score: -1 };
    if (opts.rotation != null) best = { deg: opts.rotation, score: 0, textH: 0 };
    else for (const deg of [0, 90, 270, 180]) {
      const { data } = await worker.recognize(rotated(quick, deg), {}, { text: false, blocks: true });
      const ws = linesFromBlocks(data.blocks).flatMap((l) => l.words);
      const score = readability({ words: ws.map((w) => ({ text: w.text, confidence: w.conf })) });
      // typical height of confidently read words at this small size, used to pick the enlargement
      const hs = ws.filter((w) => w.conf >= 60 && /\p{L}{2,}/u.test(w.text)).map((w) => w.y1 - w.y0).sort((a, b) => a - b);
      // the smaller text on the page (ingredient lists, small print) decides how much to enlarge
      if (score > best.score) best = { deg, score, textH: hs.length >= 8 ? hs[Math.floor(hs.length * 0.2)] : 0, textH50: hs.length >= 8 ? hs[hs.length >> 1] : 0 };
      if (deg === 0 && score > 400) break; // clearly upright and readable
      if (deg === 270 && best.score > 150) break; // found a good sideways reading; skip upside-down
    }
    // 2) Full-quality read, straightened.
    say(0, 'Reading the recipe…');
    // enlarge so the text reaches a letter size the reader handles well (small print on meal-kit
    // cards needs more, big cookbook print needs none); based on the text size seen above
    // Small print (meal-kit cards photographed from a distance) is enlarged a lot; normal print
    // is read near the photo's own size, which measured best on real family photos.
    const ownLong = Math.max(img.width, img.height);
    const longSide = opts.longSide || (!best.textH ? Math.max(1800, Math.min(2400, ownLong)) : best.textH <= 8 ? 3000 : best.textH <= 10 ? Math.max(2400, Math.min(3000, ownLong)) : Math.max(1800, Math.min(2400, ownLong)));
    const photo = rotated(photoCanvas(img, longSide, longSide), best.deg);
    const prepared = evenOutLight(photo);
    progressCb = (p) => say(p, 'Reading the recipe…');
    const { data } = await worker.recognize(prepared, { rotateAuto: true }, { text: true, blocks: true });
    progressCb = null;
    let lines = linesFromBlocks(data.blocks);
    // 3) Light-on-dark boxes (title boxes) read separately and slotted in.
    for (const box of prepared.darkBoxes || []) {
      const inside = (l) => { const ws = l.words; if (!ws.length) return false; const cx = (ws[0].x0 + ws[ws.length - 1].x1) / 2, cy = (ws[0].y0 + ws[0].y1) / 2; return cx > box.x && cx < box.x + box.w && cy > box.y && cy < box.y + box.h; };
      const extra = await readDarkBox(worker, photo, box);
      // Use the reversed reading only if it reads better than the normal one for that area
      // (in a dim photo white paper looks grey and can be mistaken for a dark box).
      const score = (ls) => ls.reduce((n, l) => n + l.words.filter((wd) => wd.conf >= 70 && /\p{L}{3,}/u.test(wd.text)).reduce((m, wd) => m + wd.text.length, 0), 0);
      const mainScore = score(lines.filter(inside)), extraScore = score(extra);
      if (extraScore > 0 && extraScore > mainScore * 1.2) lines = lines.filter((l) => !inside(l)).concat(extra);
    }
    const { text, title } = layoutText(lines, { width: prepared.width, height: prepared.height });
    return { text, title, confidence: Math.round(data.confidence || 0), rotation: best.deg, sizing: { textH20: best.textH, textH50: best.textH50, longSide }, lines, page: { width: prepared.width, height: prepared.height } };
  } finally {
    progressCb = null;
    releaseWorkerSoon();
  }
}

// Word (.docx) -> { blocks: [{ level, text }], text }. level is 1-6 for headings, 0 otherwise.
// Headings matter: a cookbook usually has one heading per recipe.
export async function readWordDocument(file) {
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.doc') && !name.endsWith('.docx')) {
    throw new Error('This is an older Word file (.doc). Open it in Word or Google Docs and "Save as" .docx, then try again.');
  }
  await loadScript(MAMMOTH);
  const buf = await file.arrayBuffer();
  const res = await window.mammoth.convertToHtml({ arrayBuffer: buf }, {
    // skip pictures (page backgrounds, decorations) - they'd only bloat the import
    convertImage: window.mammoth.images.imgElement(() => Promise.resolve({ src: '' })),
  });
  const doc = new DOMParser().parseFromString('<body>' + res.value + '</body>', 'text/html');
  const blocks = [];
  const walk = (el) => {
    for (const n of el.children) {
      const tag = n.tagName.toLowerCase();
      if (/^h[1-6]$/.test(tag)) blocks.push({ level: +tag[1], text: n.textContent });
      else if (tag === 'p') blocks.push({ level: 0, text: n.textContent });
      else if (tag === 'ul' || tag === 'ol') { for (const li of n.querySelectorAll(':scope > li')) blocks.push({ level: 0, text: li.textContent }); blocks.push({ level: 0, text: '' }); }
      else if (tag === 'table') { for (const td of n.querySelectorAll('td, th')) blocks.push({ level: 0, text: td.textContent.replace(/\s+/g, ' ') }); }
      else walk(n);
    }
  };
  walk(doc.body);
  const text = blocks.map((x) => x.text.trim()).join('\n').replace(/\n{3,}/g, '\n\n');
  return { blocks, text };
}

export async function readWordFile(file) { return (await readWordDocument(file)).text; }

export async function readTextFile(file) { return file.text(); }

// for tests
export const _internals = { photoCanvas, evenOutLight, findDarkBoxes, rotated };
