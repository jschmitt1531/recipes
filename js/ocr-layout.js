// Turns OCR word boxes into clean recipe text. Pure module (no DOM), so it can be
// unit-tested in Node with saved OCR output.
//
// Input: lines = [{ words: [{ text, conf, x0, y0, x1, y1 }] }], page = { width, height }
// Output: { text, title }
//
// What it fixes compared with plain OCR text:
//  - drops gibberish read from food photos, logos and textures (low confidence / no real words)
//  - splits rows that run across columns (ingredient grids, two-column pages) at big gaps
//  - keeps columns together (whole left column, then right) instead of mixing their lines
//  - joins wrapped ingredient lines ("1 tablespoon brown" + "sugar")
//  - finds the title by its size and puts it first
//  - repairs common misreads of fractions and units (Ya -> ½, Yu -> ¼, Ib -> lb, 10z -> 1 oz)
//  - removes meal-kit and phone-screenshot boilerplate

const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const letters = (s) => (s.match(/\p{L}/gu) || []).length;
const realWord = (w) => /\p{L}{3,}/u.test(w) && /[aeiouyAEIOUY]/.test(w);

const QTY_START = /^(?:[\d½¼¾⅓⅔⅛]|(?:a|an|one|two|three|half)\s)/i;
const UNIT_WORD = /\b(cups?|c\.|tbsps?|tablespoons?|tsps?|teaspoons?|oz|ounces?|lbs?|pounds?|grams?|g|kg|ml|cloves?|cans?|sticks?|pinch|dash|slices?|pieces?|large|medium|small)\b/i;

// ---------------------------------------------------------------- junk filter
function keepWord(w, bodyH = 0) {
  const t = w.text.trim();
  if (!t) return false;
  // big text (titles) is often read correctly but with low confidence
  if (bodyH && w.y1 - w.y0 >= bodyH * 1.6 && realWord(t) && w.conf >= 20) return true;
  if (w.conf >= 60) return true;
  // unit words have no vowels and are often read with low confidence ("Tbsp", misread "rbsps")
  if (/^(?:[tTrlI1]b(?:l|s)?sps?|tbsps?|tsps?|oz|lbs?|Tbs|tbs)\.?$/i.test(t)) return true;
  if (/^[\d½¼¾⅓⅔⅛/.,-]+$/.test(t) && w.conf >= 20) return true; // numbers are often read with low confidence
  if (realWord(t) && w.conf >= 30) return true;
  if (/^(&|-|or|of|to|a|an|in|oz|lb|lbs|c\.|t\.)$/i.test(t) && w.conf >= 30) return true;
  return false;
}
function lineIsJunk(text, conf) {
  const t = text.trim();
  if (!t) return true;
  const L = letters(t);
  const real = t.split(/\s+/).filter(realWord).length;
  if (L < 2 && !/\d/.test(t)) return true;
  if (/^[\d\s.,/|:;()+-]+$/.test(t)) return true; // stray numbers / marks only
  if (!/\s/.test(t) && L <= 3 && !/^(ice|oil|egg|ham|jam|gin|rum|tea|nut|soy|fig|yam|rye|oat)s?$/i.test(t)) return true;
  if (QTY_START.test(t) && !/\p{L}{2,}/u.test(t)) return true; // "7 a"
  { const ws = t.split(/\s+/); if (ws.length <= 2 && ws.every((w) => letters(w) <= 3) && !/\d/.test(t) && !/^(ice|oil|egg|ham|jam|gin|rum|tea|nut|salt|soy)$/i.test(t)) return true; } // "y aii"
  if (/^[A-Z]{2,4}$/.test(t) && !/^(OIL|ICE|EGG|EGGS|SALT)$/.test(t)) return true; // "WEN", "NOS"
  if (real === 0 && !(QTY_START.test(t) && L >= 1)) return true;
  if (L / t.replace(/\s/g, '').length < 0.45 && !/\d/.test(t)) return true;
  if (conf < 50 && real < 2) return true;
  return false;
}

// ------------------------------------------------------------------- segments
// Split each OCR line at big horizontal gaps; each piece becomes a segment.
function toSegments(lines) {
  const segs = [];
  const allH = [];
  for (const ln of lines) for (const w of ln.words) allH.push(w.y1 - w.y0);
  const bodyH = median(allH) || 20;
  for (const ln of lines) {
    const all = [...ln.words].sort((a, b) => a.x0 - b.x0);
    const ws = all.filter((w) => keepWord(w, bodyH));
    if (!ws.length) continue;
    // a dropped (unsure) mark between two kept words is treated as a break: it is usually an
    // icon or picture sitting between two columns
    const brokenBefore = new Set();
    for (let i = 1, j = 0; i < ws.length; i++) {
      const between = all.some((w) => !ws.includes(w) && w.x0 >= ws[i - 1].x1 - 2 && w.x1 <= ws[i].x0 + 2 && w.x1 - w.x0 > 4);
      if (between) brokenBefore.add(ws[i]);
    }
    // a doubtful short word in front of a confident capitalised word is usually an icon misread ("was Small Baguette")
    while (ws.length > 1 && ws[0].conf < 40 && /^\p{Ll}{1,3}$/u.test(ws[0].text) && /^\p{Lu}/u.test(ws[1].text) && ws[1].conf >= 50) ws.shift();
    const lineConf = Math.max(...ws.map((w) => w.conf));
    const h = median(ws.map((w) => w.y1 - w.y0));
    const charW = median(ws.map((w) => (w.x1 - w.x0) / Math.max(1, w.text.length))) || h * 0.5;
    const gapLimit = Math.max(charW * 3.2, h * 1.4);
    let cur = [ws[0]];
    const flush = () => {
      const text = cur.map((w) => w.text).join(' ').replace(/\s+/g, ' ').trim();
      const conf = cur.reduce((s, w) => s + w.conf, 0) / cur.length;
      // doubtful words in the same row as confidently read text get the benefit of the doubt
      if (!lineIsJunk(text, Math.max(conf, lineConf >= 75 && cur.some((w) => realWord(w.text)) ? 55 : 0))) {
        // vertical extent from the typical word, so a tall icon mark doesn't stretch the line
        segs.push({ text, conf, x0: Math.min(...cur.map((w) => w.x0)), x1: Math.max(...cur.map((w) => w.x1)),
          ...(() => { // words of normal height only: ignore broken tiny boxes and tall icon marks
            const ok = cur.filter((w) => w.y1 - w.y0 >= h * 0.5 && w.y1 - w.y0 <= h * 1.6);
            const use = ok.length ? ok : cur;
            return { y0: Math.min(...use.map((w) => w.y0)), y1: Math.max(...use.map((w) => w.y1)) };
          })(), h, charW });
      }
    };
    for (let i = 1; i < ws.length; i++) {
      const gap = ws[i].x0 - ws[i - 1].x1;
      const afterNumber = /^[\d½¼¾⅓⅔⅛/.,-]+$/.test(ws[i - 1].text) && gap < charW * 7; // "2   Tbsps Tomato"
      if (!afterNumber && (gap > gapLimit || (brokenBefore.has(ws[i]) && gap > charW * 1.5))) { flush(); cur = [ws[i]]; } else cur.push(ws[i]);
    }
    flush();
  }
  return { segs, bodyH };
}

// ------------------------------------------------------------------- columns
// Find vertical gutters: x-ranges that (almost) no segment covers, between two busy areas.
function findGutters(segs, width) {
  const N = 200, bucket = width / N;
  const cov = new Array(N).fill(0);
  // lines that legitimately run across both columns (titles, intros) would hide the gap
  for (const s of segs.filter((t) => t.x1 - t.x0 < width * 0.42)) {
    const a = Math.max(0, Math.floor(s.x0 / bucket)), b = Math.min(N - 1, Math.floor(s.x1 / bucket));
    for (let i = a; i <= b; i++) cov[i] += 1;
  }
  const gutters = [];
  let i = Math.floor(N * 0.12);
  while (i < N * 0.88) {
    const peakL = Math.max(...cov.slice(0, i));
    if (cov[i] <= Math.max(1, peakL * 0.3)) {
      let j = i;
      while (j < N && cov[j] <= Math.max(1, peakL * 0.3)) j++;
      const peakR = Math.max(0, ...cov.slice(j));
      const width_ = j - i;
      if (width_ >= 2 && peakR >= 3 && peakL >= 3 && j < N * 0.95) {
        // put the dividing line at the emptiest point of the low stretch, not its middle
        // (a column with pictures beside it tapers off gradually)
        const lo = Math.min(...cov.slice(i, j));
        const at = []; for (let k = i; k < j; k++) if (cov[k] === lo) at.push(k);
        // the longest run of emptiest buckets
        let bestA = at[0], bestB = at[0], a0 = at[0];
        for (let k = 1; k <= at.length; k++) {
          if (k === at.length || at[k] !== at[k - 1] + 1) { if (at[k - 1] - a0 > bestB - bestA) { bestA = a0; bestB = at[k - 1]; } a0 = at[k]; }
        }
        gutters.push(((bestA + bestB + 1) / 2) * bucket);
      }
      i = j + 1;
    } else i++;
  }
  return gutters.slice(0, 3);
}

// Order segments: top to bottom, but a run of column text is emitted column by column.
function orderSegments(segs, gutters) {
  const colOf = (s) => {
    const cx = (s.x0 + s.x1) / 2;
    let c = 0;
    for (const g of gutters) if (cx > g) c++;
    return c;
  };
  const spans = (s) => gutters.some((g) => s.x0 < g - s.charW && s.x1 > g + s.charW);
  const sorted = [...segs].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  const out = [];
  let cols = new Map();
  const flushCols = () => {
    for (const k of [...cols.keys()].sort((a, b) => a - b)) { out.push({ col: k, segs: cols.get(k) }); }
    cols = new Map();
  };
  for (const s of sorted) {
    if (!gutters.length || spans(s)) { flushCols(); out.push({ col: -1, segs: [s] }); continue; }
    const c = colOf(s);
    if (!cols.has(c)) cols.set(c, []);
    cols.get(c).push(s);
  }
  flushCols();
  return out;
}

// Within one column: join wrapped lines to the item directly above them, and insert blank
// lines at paragraph gaps.
function columnText(segs) {
  const out = []; // { text, seg, first }
  // usual spacing between a line and the line above it in the same column (overlapping in x)
  const gaps = [];
  segs.forEach((s, i) => {
    let best = null;
    for (let k = i - 1; k >= 0; k--) {
      const u = segs[k];
      if (u.y1 <= s.y0 + s.h * 0.3 && s.x0 < u.x1 && s.x1 > u.x0) { best = s.y0 - u.y1; break; }
    }
    if (best != null && best > -s.h * 0.5) gaps.push(best);
  });
  const usualGap = median(gaps);
  const isItem = (raw) => { const t = repairLine(raw); return QTY_START.test(t) || UNIT_WORD.test(t.split(' ').slice(0, 2).join(' ')); };
  let prev = null;
  for (const s of segs) {
    // wrapped item text: short, no amount, sits right under an item line it overlaps
    if (!QTY_START.test(s.text) && s.text.split(' ').length <= 4) {
      let host = null;
      for (let k = out.length - 1; k >= 0 && k >= out.length - 4; k--) {
        const e = out[k];
        if (!e.seg) continue;
        const vgap = s.y0 - e.seg.y1;
        const overlaps = s.x0 < e.seg.x1 + e.seg.charW && s.x1 > e.seg.x0;
        const indented = s.x0 > e.seg.x0 + e.seg.charW * 1.2;
        const tight = vgap < s.h * 0.8 && (usualGap > s.h * 0.9 ? vgap < usualGap * 0.55 : indented);
        if (overlaps && vgap > -s.h * 0.6 && tight && isItem(e.first)) { host = e; break; }
      }
      if (host) {
        host.text = host.text + ' ' + s.text;
        host.seg = { ...host.seg, y1: s.y1, x1: Math.max(host.seg.x1, s.x1) };
        prev = s;
        continue;
      }
    }
    // hyphenated word split over two lines
    const last = out[out.length - 1];
    if (last && last.seg && /-$/.test(last.text) && /^\p{Ll}/u.test(s.text) && s.y0 - last.seg.y1 < s.h) {
      last.text = last.text.slice(0, -1) + s.text; last.seg = { ...last.seg, y1: s.y1 }; prev = s; continue;
    }
    if (prev && s.y0 - prev.y1 > Math.max(s.h, prev.h) * 1.15) out.push({ text: '' });
    out.push({ text: s.text, seg: s, first: s.text });
    prev = s;
  }
  return out.map((e) => e.text);
}

// --------------------------------------------------------------- text repair
const BOILERPLATE = [
  /nutrition (information|facts)/i, /produced in a facility/i, /food safety/i, /share your photos/i,
  /cook along/i, /app store|google play/i, /blueapron\.com\/wine|serve with .*wine|has this symbol/i,
  /if you chose a customized option/i, /customized ingredients|swapped for/i, /contains: see ingredient/i,
  /ingredients may be replaced/i, /instant-read thermometer should|^\*?an instant-read/i, /alexa, find/i, /^get ingredients$/i, /powered by chicory/i,
  /^\d{1,2}:\d{2}\b.*\d{1,3}%$/, // phone status bar "6:28 … 22%"
  /^(blue apron|hellofresh|home chef|green chef|factor)$/i,
  /^(premium|new|quick|easy|vegetarian|fan favorite|wellness|calorie-smart|carb-conscious|family|chef's choice)$/i,
  /serve a bottle of|wine pairing|rich & decadent|^wine$/i, /your photos with|#blue/i, /^ingredient in focus$|^technique to highlight$/i,
  /swapped for|customized ingredients|ped for$/i,
  /blue apron app|^cook\s?along|^on the app$|manage and track|^serve with blue apron|current tab in the|instructions tailored|quantities may vary|doesn't just help you|^recipes with step-by-step|preferences\. download/i,
  /deliveries|hub for|cooking inspiration|thousands of recipes|how-to videos|tailored to your|meal's preferences|download it from/i,
];
export function repairLine(line) {
  let s = line;
  // leading bullet glyphs misread as letters/symbols
  s = s.replace(/^[e*«©®»+·•°o]\s+(?=[A-Z0-9(])/u, '• ');
  // circled step numbers: "(1) Prepare", "[2] Cook", "@ Prepare" -> "1. Prepare"
  s = s.replace(/^[([{]?\s*(\d)\s*[)\]}]\s+(?=\p{L})/u, '$1. ');
  s = s.replace(/^[@®©]\s+(?=\p{Lu})/u, '');
  // fractions misread as letters
  const frac = { Y2: '½', Ya: '½', V2: '½', '%2': '½', y2: '½', Vz: '½', Yz: '½', Y4: '¼', Yu: '¼', V4: '¼', 'Y%': '¼', y4: '¼', Ys: '¼', '%4': '¾', '¥4': '¾' };
  s = s.replace(/(^|[\s•(])(Y2|Ya|V2|%2|y2|Vz|Yz|Y4|Yu|V4|Y%|y4|Ys|%4|¥4)(?=\s*(?:[a-zA-Z]|$))/g, (m, pre, f) => pre + frac[f] + ' ');
  s = s.replace(/(^|[\s•])Y(?=\s+(?:cups?|tsp|tbsp|teaspoons?|tablespoons?|lb|oz)\b)/g, '$1¼');
  s = s.replace(/^(\d+(?:[.,]\d+)?)\s+(?:0[2z]|o2|0Z)\b/, '$1 oz'); // "10 02 Ground Beef"
  // stray marks from ingredient icons in front of an amount: "J 1 Lemon", "WEN diy a ¾ lb Gnocchi"
  const q = s.search(/(?:^|\s)(?:\d|[½¼¾⅓⅔⅛]|Y[2a4u]|V[24]|v[24])/);
  if (q > 0) {
    const pre = s.slice(0, q).trim().split(/\s+/);
    if (pre.every((t) => t.length <= 4 && !/^(add|use|mix|cut|cook|heat|bake|stir|the|for|and|with|into|then|to|of|in|about)$/i.test(t))) s = s.slice(q).trim();
  }
  s = s.replace(/^(?:\S{1,3}\s+){1,3}(?=\d+\s+\p{Lu}\p{Ll}{2,})/u, (m) => (/^\d+\s+(?:oz|lb|g|cups?|tsp|tbsp)\s+$/i.test(m) ? m : ''));
  s = s.replace(/^(\d)(?=\p{Lu}\p{Ll})/u, '$1 ');
  s = s.replace(/(\p{L})['’¹²³*]+$/u, '$1'); // footnote marks: "Italian Seasoning'"
  s = s.replace(/\s+[©®@e]$/u, '').replace(/\s+[©®]\s+/gu, ' '); // customised-item icons: "Ground Beef ©"
  s = s.replace(/^(?:v4|V4)\s+/, '¼ ').replace(/^(?:v2|V2)\s+/, '½ ');
  // units glued to numbers or misread: "%1b" "1b" "Ib" -> lb, "10z" -> "1 oz"
  s = s.replace(/(\d|[½¼¾⅓⅔%])\s*[1Il]b\b\.?/g, '$1 lb');
  s = s.replace(/\b([1-9])0z\b/g, '$1 oz');
  s = s.replace(/(\d)-0z\b/g, '$1-oz');
  s = s.replace(/^(?:34|3\/4)\s+(?=(?:lb|cups?|tsp|tbsp|oz)\b)/, '¾ ');
  s = s.replace(/(\d)\s*(?:Tbsps?|tbsps?)\b/g, '$1 Tbsp');
  s = s.replace(/(^|\s)[rlI1]bsps?\b/g, '$1Tbsp');
  // ¼ / ½ misread as "14" / "12" right before a small kitchen unit
  s = s.replace(/^14\s+(?=(?:cups?|tsp|tbsp|teaspoons?|tablespoons?)\b)/i, '¼ ').replace(/^12\s+(?=(?:cups?|tsp|tbsp|teaspoons?|tablespoons?)\b)/i, '½ ');
  s = s.replace(/(^|\s)[lI|](?=\s+(?:cups?|tbsp|tsp|tablespoons?|teaspoons?|lb|oz|egg|cloves?|cans?|large|medium|small|stick)\b)/gi, '$11');
  s = s.replace(/(\d)O(?=°|\s*degrees|\b)/g, '$10');
  // card headers: "20-30 MINS" -> time, "2 SERVINGS" -> servings
  s = s.replace(/^(\d+\s*[-–]?\s*\d*)\s*min(?:s|utes)?\.?$/i, (m, n) => 'Total time: ' + n.replace(/\s/g, '') + ' min');
  s = s.replace(/^(\d+)\s*servings?$/i, 'Serves $1');
  // web address bars -> "Source: site"
  const site = s.match(/^[^a-z0-9]*(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+\.(?:com|net|org|co\.uk|ca))(?:\/\S*)?\s*$/i);
  if (site) s = 'Source: ' + site[1].toLowerCase();
  return s.replace(/\s{2,}/g, ' ').trim();
}
const isBoilerplate = (s) => { const t = s.replace(/[’‘]/g, "'"); return BOILERPLATE.some((re) => re.test(t)); };

// ---------------------------------------------------------------------- main
export function layoutText(lines, page) {
  const { segs, bodyH } = toSegments(lines);
  if (!segs.length) return { text: '', title: '' };

  // Title: the biggest text in the top part that is clearly larger than body text and reads
  // like a name (short, no sentence punctuation, not a web address, header or brand).
  const looksLikeName = (s, seed = false) => {
    const t = s.text.replace(/[.,:;]+$/, '');
    const ws = t.split(' ');
    return (!seed || /^[\p{Lu}\d]/u.test(t)) && ws.length <= 10 && ws.filter(realWord).length >= 1 && letters(t) >= 6 && !/[.,;:()|@/]|\.com\b/.test(t)
      && !isBoilerplate(s.text) && !/^(ingredients|directions|instructions|method|steps|difficulty|serves|makes|prep|cook)\b/i.test(s.text)
      && !/^(add|mix|stir|put|place|bake|heat|pour|cut|chop|slice|peel|dice|whisk|beat|combine|bring|boil|simmer|fry|brown|roast|grill|preheat|serve|let|remove|cover|season|fold|melt|fill|top|drain|transfer|wash|halve|quarter|meanwhile|once|then|in a|in the)\b/i.test(s.text);
  };
  const big = segs.filter((s) => s.y0 < page.height * 0.65 && s.h >= bodyH * 1.6 && s.conf >= 70 && looksLikeName(s));
  const score = (s) => s.h * (s.text === s.text.toUpperCase() && s.text.split(' ').length <= 3 ? 0.7 : 1);
  let titleSegs = [];
  if (big.length) {
    const seeds = big.filter((s) => looksLikeName(s, true));
    const first = seeds.length ? seeds.reduce((a, b) => (score(b) > score(a) ? b : a)) : null;
    if (!first) titleSegs = [];
    else {
    titleSegs = [first];
    // grow to neighbouring title-size pieces: same row (split by a gap) or the next/previous line
    let grew = true;
    while (grew) {
      grew = false;
      for (const s of big) {
        if (titleSegs.includes(s) || Math.abs(s.h - first.h) > first.h * 0.45) continue;
        const near = titleSegs.some((t) => (Math.abs(s.y0 - t.y0) < t.h * 0.5 && Math.abs(s.x0 - t.x1) < t.h * 3) || (Math.abs(s.y0 - t.y1) < t.h * 1.1 && s.x0 < t.x1 && s.x1 > t.x0) || (Math.abs(t.y0 - s.y1) < t.h * 1.1 && s.x0 < t.x1 && s.x1 > t.x0));
        if (near) { titleSegs.push(s); grew = true; }
      }
    }
    titleSegs.sort((a, b) => (Math.abs(a.y0 - b.y0) < a.h * 0.5 ? a.x0 - b.x0 : a.y0 - b.y0));
    }
    // A big ALL-CAPS line is usually a book or section header ("GOURMET II SOUPS"); the recipe
    // name is then the short Title Case line just below it, often printed at body size.
    const capsHeader = titleSegs.every((t) => t.text === t.text.toUpperCase());
    if (capsHeader) {
      const bottom = Math.max(...titleSegs.map((t) => t.y1));
      const below = segs.filter((t) => t.y0 > bottom && t.y0 < bottom + page.height * 0.25 && !titleSegs.includes(t)).sort((a, b) => a.y0 - b.y0).slice(0, 4);
      const name = below.find((t) => {
        const ws = t.text.split(' ');
        return ws.length >= 2 && ws.length <= 7 && !/\d|[.,;:]/.test(t.text) && ws.filter((w) => /^\p{Lu}/u.test(w)).length >= ws.length - 1 && t.text !== t.text.toUpperCase() && looksLikeName(t);
      });
      if (name) titleSegs = [name];
    }
  }
  // the same words can come from two reads (title boxes are read twice): keep the first copy
  const seenW = new Set();
  const title = titleSegs.map((s) => s.text).join(' ').split(/\s+/).filter((w) => {
    const k = w.toLowerCase().replace(/[^\p{L}]/gu, '');
    if (k.length >= 4 && (seenW.has(k) || [...seenW].some((e) => e.length > k.length && e.endsWith(k)))) return false;
    if (seenW.size && /^[^\p{L}&]{1,2}$/u.test(w)) return false;
    seenW.add(k); return true;
  }).join(' ').replace(/(&\s*)+&/g, '&').replace(/[.,:;|]+$/, '').trim();
  // Small print at the bottom of meal-kit cards: drop everything from the first footer line down.
  const FOOTER = /nutrition information|full nutrition|view full|see full recipe|in the current tab|instant-read thermometer|produced in a facility|crustacean|food safety|handling information|ingredient packaging|share your photos|blog\.blu|contains: see/i;
  const footerY = Math.min(Infinity, ...segs.filter((s) => s.y0 > page.height * 0.7 && FOOTER.test(s.text)).map((s) => s.y0));
  let rest = segs.filter((s) => !titleSegs.includes(s) && s.y0 < footerY - s.h * 0.5);
  // meal-kit app advert sidebar: everything under a "Cook along" heading in that column
  const ad = rest.find((s) => /^cook\s?along\b/i.test(s.text));
  if (ad) rest = rest.filter((s) => !(s.y0 >= ad.y0 - 2 && s.x1 > ad.x0 - ad.h && s.x0 < ad.x0 + (ad.x1 - ad.x0) * 3));
  const gutters = findGutters(rest, page.width);
  const groups = orderSegments(rest, gutters);

  const out = [];
  for (const g of groups) {
    const ls = columnText(g.segs);
    if (out.length && g.col !== -1) out.push('');
    out.push(...ls);
  }
  const split = out.flatMap((l) => (/\s[|@]\s/.test(l) && /servings?|mins?\b/i.test(l) ? l.split(/\s*[|@]\s*/).filter(Boolean) : [l]));
  const cleaned = split.map((l) => (l ? repairLine(l) : '')).filter((l) => l === '' || (!isBoilerplate(l) && !lineIsJunk(l, 100)));
  const text = [title, ...cleaned].join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text, title };
}

// Flatten tesseract.js "blocks" output into lines of words.
export function linesFromBlocks(blocks) {
  const lines = [];
  for (const b of blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) {
    lines.push({ words: (l.words || []).map((w) => ({ text: w.text, conf: w.confidence, x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 })) });
  }
  return lines;
}

// for tests
export const _internals = { toSegments, findGutters, orderSegments, columnText };
