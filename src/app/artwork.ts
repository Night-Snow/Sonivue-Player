/**
 * 专辑封面取色：把封面降采样后按色相聚类，得到「主色 / 次色 / 柔光色」。
 * 封面全是 blob: URL（同源），canvas 读取不会被污染；取色失败返回 null，由主题色兜底。
 */

export interface ArtworkColors {
  /** 主色：#RRGGBB，用于界面强调色与画面冷色 */
  a: string;
  /** 次色：#RRGGBB，用于环境光晕与 halo */
  b: string;
  /** 主色柔光：rgba(...)，用于舞台左下氛围光 */
  glow: string;
}

const HUE_BUCKETS = 12;
const cache = new Map<string, ArtworkColors | null>();
const CACHE_LIMIT = 48;

type RGB = [number, number, number];
type HSL = [number, number, number];

function rgbToHsl(r: number, g: number, b: number): HSL {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return [h, s, l];
}

function hslToRgb(h: number, s: number, l: number): RGB {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h * 6) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 1 / 6) [r, g, b] = [c, x, 0];
  else if (h < 2 / 6) [r, g, b] = [x, c, 0];
  else if (h < 3 / 6) [r, g, b] = [0, c, x];
  else if (h < 4 / 6) [r, g, b] = [0, x, c];
  else if (h < 5 / 6) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [r + m, g + m, b + m];
}

function toHex(c: RGB): string {
  return '#' + c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('');
}

/** 把取到的颜色收进「深色界面上可用的强调色」区间：保留色相，抬高饱和与亮度 */
function normalize(c: RGB, minS: number, targetL: number): RGB {
  const [h, s, l] = rgbToHsl(c[0], c[1], c[2]);
  return hslToRgb(h, Math.min(0.82, Math.max(minS, s)), Math.min(0.72, Math.max(targetL - 0.05, Math.min(targetL + 0.08, l))));
}

function compute(img: HTMLImageElement): ArtworkColors | null {
  const SIZE = 28;
  const canvas = document.createElement('canvas');
  canvas.width = SIZE;
  canvas.height = SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, SIZE, SIZE);
  let data: Uint8ClampedArray;
  try { data = ctx.getImageData(0, 0, SIZE, SIZE).data; } catch { return null; }

  const buckets = Array.from({ length: HUE_BUCKETS }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
  let colorWeight = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
    if (data[i + 3] < 128) continue;
    const [h, s, l] = rgbToHsl(r, g, b);
    if (l < 0.06 || l > 0.96) continue;
    // 饱和度与中等亮度权重更高：避免被黑边、白底和灰雾主导
    const weight = (0.12 + s * s) * (1 - Math.abs(l - 0.5) * 1.15);
    if (weight <= 0) continue;
    colorWeight += weight;
    const k = Math.min(HUE_BUCKETS - 1, Math.floor(h * HUE_BUCKETS));
    const bk = buckets[k];
    bk.w += weight; bk.r += r * weight; bk.g += g * weight; bk.b += b * weight;
  }
  if (colorWeight <= 0) return null;

  const ranked = buckets
    .map((bk, i) => ({ i, w: bk.w, avg: bk.w > 0 ? [bk.r / bk.w, bk.g / bk.w, bk.b / bk.w] as RGB : null }))
    .filter((x): x is { i: number; w: number; avg: RGB } => x.avg !== null)
    .sort((x, y) => y.w - x.w);
  if (!ranked.length) return null;

  const primary = ranked[0];
  const [ph, ps] = rgbToHsl(primary.avg[0], primary.avg[1], primary.avg[2]);
  // 几乎纯灰的封面：不硬凑色相（灰度的 hue 是 0，会得到一片红），交给主题色兜底
  if (ps < 0.12) return null;

  let second: RGB | null = null;
  for (let k = 1; k < ranked.length; k++) {
    const diff = Math.abs(ranked[k].i - primary.i);
    if (Math.min(diff, HUE_BUCKETS - diff) >= 2) { second = ranked[k].avg; break; }
  }
  if (!second) second = hslToRgb((ph + 0.09) % 1, Math.max(0.45, ps), 0.62);

  const a = normalize(primary.avg, 0.5, 0.62);
  const b = normalize(second, 0.42, 0.66);
  const [ar, ag, ab] = a.map((v) => Math.round(v * 255));
  return { a: toHex(a), b: toHex(b), glow: `rgba(${ar},${ag},${ab},.22)` };
}

export function extractArtworkColors(src: string): Promise<ArtworkColors | null> {
  if (cache.has(src)) return Promise.resolve(cache.get(src) ?? null);
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    if (!src.startsWith('blob:') && !src.startsWith('data:')) img.crossOrigin = 'anonymous';
    img.onload = () => {
      let colors: ArtworkColors | null = null;
      try { colors = compute(img); } catch { colors = null; }
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
      cache.set(src, colors);
      resolve(colors);
    };
    img.onerror = () => {
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
      cache.set(src, null);
      resolve(null);
    };
    img.src = src;
  });
}
