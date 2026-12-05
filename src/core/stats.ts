/**
 * 图像统计：为"万金油"提供依据。
 *
 * 调用尺寸：载图 512、自动通透 320、守门 256（长边）。
 * 亮度统计在 **sRGB 编码域**（与曲线工作域一致），色度在 Oklab。
 * 噪点用 O(n) 的分位数选择，不做全排序——这是本文件唯一的热点。
 */

import { linearToOklab, luma, srgbToLinear } from './color';
import type { Stats } from './types';

const MAX_LUMA_BINS = 256;

function emptyHist(): Uint32Array {
  return new Uint32Array(MAX_LUMA_BINS);
}

export function emptyStats(): Stats {
  return {
    luma: { p01: 0.02, p50: 0.5, p99: 0.95, mean: 0.5 },
    chroma: { meanA: 0, meanB: 0, satP50: 0, satP95: 0 },
    hist: { y: emptyHist(), r: emptyHist(), g: emptyHist(), b: emptyHist() },
    noise: { sigma: 0 },
    regions: { sky: 0, person: 0, skin: 0, green: 0 },
    clip: { hi: 0, lo: 0 },
    skinHue: 0,
    skinSat: 0,
    face: { count: 0 },
    maskQuality: 'none',
  };
}

function percentile(hist: Uint32Array, total: number, q: number): number {
  const target = total * q;
  let acc = 0;
  for (let i = 0; i < hist.length; i++) {
    acc += hist[i];
    if (acc >= target) return (i + 0.5) / hist.length;
  }
  return 1;
}

/**
 * 稳健噪点估计：4 邻域残差的中位绝对值。
 *
 * 早期版本只取水平右邻、且按 stride 跳采样，高频噪声会被直接跳过，
 * 导致 sigma 系统性偏低、守门的"噪点增加"规则形同虚设。
 * 这里逐像素（步长 1）+ 4 邻域，且不依赖图像尺寸。
 *
 * 实现上用 Float64Array + 快速选择取中位数：结果与"全排序取中位"逐位一致，
 * 但复杂度从 O(n log n) 降到期望 O(n)。曾用 number[] + sort，68k 像素约 120ms，
 * 是全应用最大的一笔主线程开销。
 *
 * @param px     RGBA8
 * @param width  图像宽
 * @param height 图像高
 */

/** 复用的临时缓冲：最大 512²，约 2MB；避免每次统计都分配 */
let noiseScratch = new Float64Array(0);

/** 就地快速选择：返回第 k 小（k 从 0 起） */
function quickselect(a: Float64Array, n: number, k: number): number {
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const pivot = a[(lo + hi) >> 1];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (a[i] < pivot) i++;
      while (a[j] > pivot) j--;
      if (i <= j) {
        const t = a[i];
        a[i] = a[j];
        a[j] = t;
        i++;
        j--;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return a[k];
  }
  return a[lo];
}

export function estimateNoise(px: Uint8ClampedArray, width: number, height: number): number {
  if (width < 3 || height < 3) return 0;
  const cap = (width - 2) * (height - 2);
  if (noiseScratch.length < cap) noiseScratch = new Float64Array(cap);
  const diffs = noiseScratch;
  let n = 0;

  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const i = (y * width + x) * 4;
      if (px[i + 3] < 8) continue;
      const l = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
      const il = i - 4;
      const ir = i + 4;
      const iu = i - width * 4;
      const id = i + width * 4;
      const avg =
        0.25 *
        ((0.2126 * px[il] + 0.7152 * px[il + 1] + 0.0722 * px[il + 2]) +
          (0.2126 * px[ir] + 0.7152 * px[ir + 1] + 0.0722 * px[ir + 2]) +
          (0.2126 * px[iu] + 0.7152 * px[iu + 1] + 0.0722 * px[iu + 2]) +
          (0.2126 * px[id] + 0.7152 * px[id + 1] + 0.0722 * px[id + 2]));
      diffs[n++] = Math.abs(l - avg) / 255;
    }
  }

  if (n === 0) return 0;
  const mad = quickselect(diffs, n, n >> 1);
  // 白噪声下 4 邻域残差的标准差 ≈ σ·1.118，故 σ = 1.4826·MAD/1.118
  return (1.4826 * mad) / 1.118;
}

/** 只算直方图：给"色阶输入分布"这种不需要噪点/色度的场景，省掉整条统计链 */
export function histogramsOf(
  px: Uint8ClampedArray,
  width: number,
  height: number,
): { y: Uint32Array; r: Uint32Array; g: Uint32Array; b: Uint32Array } {
  const y = new Uint32Array(MAX_LUMA_BINS);
  const r = new Uint32Array(MAX_LUMA_BINS);
  const g = new Uint32Array(MAX_LUMA_BINS);
  const b = new Uint32Array(MAX_LUMA_BINS);
  const total = width * height;
  for (let i = 0, p = 0; i < total; i++, p += 4) {
    if (px[p + 3] < 8) continue;
    const r8 = px[p];
    const g8 = px[p + 1];
    const b8 = px[p + 2];
    const le = luma(r8 / 255, g8 / 255, b8 / 255);
    y[Math.min(MAX_LUMA_BINS - 1, (le * MAX_LUMA_BINS) | 0)]++;
    r[r8]++;
    g[g8]++;
    b[b8]++;
  }
  return { y, r, g, b };
}

export interface StatsOptions {
  /** false 时跳过噪点估计（只要直方图/色度时用），sigma 返回 0 */
  noise?: boolean;
  /** false 时跳过 Oklab 色度统计（守门只用亮度/裁切/噪点），色度字段返回 0 */
  chroma?: boolean;
}

/**
 * @param data   RGBA8 像素
 * @param width  实际宽度
 * @param height 实际高度
 * @param opts   noise=false 可跳过 O(n) 的噪点估计
 */
export function computeStats(
  data: ImageData,
  width = data.width,
  height = data.height,
  opts: StatsOptions = {},
): Stats {
  const px = data.data;
  const n = width * height;
  const hist = new Uint32Array(MAX_LUMA_BINS);
  const histR = new Uint32Array(MAX_LUMA_BINS);
  const histG = new Uint32Array(MAX_LUMA_BINS);
  const histB = new Uint32Array(MAX_LUMA_BINS);

  let sumL = 0;
  let sumA = 0;
  let sumB = 0;
  let hi = 0;
  let lo = 0;
  let green = 0;
  let valid = 0;

  const satHist = new Uint32Array(MAX_LUMA_BINS);
  const wantChroma = opts.chroma !== false;

  for (let i = 0, p = 0; i < n; i++, p += 4) {
    // 透明像素在 shader 里会被合成到白底，统计里必须跳过，
    // 否则会当成纯黑，把曝光和 knee 全带偏
    if (px[p + 3] < 8) continue;
    const r8 = px[p];
    const g8 = px[p + 1];
    const b8 = px[p + 2];
    valid++;

    // 编码域亮度（与显示一致）
    const le = luma(r8 / 255, g8 / 255, b8 / 255);
    sumL += le;
    hist[Math.min(MAX_LUMA_BINS - 1, (le * MAX_LUMA_BINS) | 0)]++;
    histR[r8]++;
    histG[g8]++;
    histB[b8]++;

    // 两端统一口径：只有"三通道都顶到"才算裁切
    if (r8 >= 250 && g8 >= 250 && b8 >= 250) hi++;
    if (r8 <= 5 && g8 <= 5 && b8 <= 5) lo++;

    if (wantChroma) {
      const rl = srgbToLinear(r8 / 255);
      const gl = srgbToLinear(g8 / 255);
      const bl = srgbToLinear(b8 / 255);
      const [L, A, B] = linearToOklab(rl, gl, bl);
      sumA += A;
      sumB += B;
      void L;

      const chroma = Math.hypot(A, B);
      satHist[Math.min(MAX_LUMA_BINS - 1, (Math.min(chroma, 1) * MAX_LUMA_BINS) | 0)]++;
    }

    if (g8 > r8 * 1.12 && g8 > b8 * 1.12 && g8 > 40) green++;
  }

  const sigma = opts.noise === false ? 0 : estimateNoise(px, width, height);
  const total = Math.max(1, valid);

  return {
    luma: {
      p01: percentile(hist, total, 0.01),
      p50: percentile(hist, total, 0.5),
      p99: percentile(hist, total, 0.99),
      mean: sumL / total,
    },
    chroma: wantChroma
      ? {
          meanA: sumA / total,
          meanB: sumB / total,
          satP50: percentile(satHist, total, 0.5),
          satP95: percentile(satHist, total, 0.95),
        }
      : { meanA: 0, meanB: 0, satP50: 0, satP95: 0 },
    hist: { y: hist, r: histR, g: histG, b: histB },
    noise: { sigma },
    regions: { sky: 0, person: 0, skin: 0, green: green / total },
    clip: { hi: hi / total, lo: lo / total },
    skinHue: 0,
    skinSat: 0,
    face: { count: 0 },
    maskQuality: 'none',
  };
}