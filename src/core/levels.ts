/**
 * 直方图去灰（"通透"）。
 *
 * 来源：单文件工具《通透感调色台 v2》。它把"灰"拆成两件事——
 * 浪费掉的动态范围（黑/白场）与三通道各自的偏色（通道色阶），
 * 再补一点中间调 S 与六色加色。这里把它并进 sfumato 的着色管线，
 * 关闭（`on=false`）或强度 0 时整段色阶旁路，但万金油/模块仍在；应用默认开启并按画面自动计算。
 *
 * 与六滑杆的分工：
 *   · 六滑杆是"相对量"，跟着统计量自动走；
 *   · 这里是"绝对值"，用户拖到哪就是哪，不参与守门回退。
 */

import type { BoostId, Histograms, Levels, Params, Stats } from './types';
import { isHighKey } from './autoProfile';

export const LEVELS_CLIP = 0.0015;
/** 自动拉伸的裁切比例：与源工具的 0.15% 对齐 */
const MIN_SPAN = 16;

const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);

/** 恒等判断：只要任何一个端点/加色离开恒等，就启用整段色阶 */
export function levelsActive(l: Levels): boolean {
  if (!l.on) return false;
  if (Math.abs(l.lo) > 0.5 || Math.abs(l.hi - 255) > 0.5) return true;
  if (Math.abs(l.gamma - 1) > 0.001) return true;
  if (Math.abs(l.micro) > 0.01) return true;
  for (const k of ['r', 'g', 'b'] as const) {
    if (Math.abs(l.ch[k].lo) > 0.5 || Math.abs(l.ch[k].hi - 255) > 0.5) return true;
  }
  for (const k of Object.keys(l.boost) as BoostId[]) {
    if (Math.abs(l.boost[k]) > 0.01) return true;
  }
  return Math.abs(l.sat) > 0.01;
}

/**
 * 把 Levels 写成 shader 参数。
 *
 * @param scale 回退系数（守门用）。1 = 用户所见即所得；<1 时把端点向恒等收缩，
 *              这样"守门收手"对色阶同样有效，不会出现"提示已收敛但画面没变"。
 */
export function applyLevels(p: Params, l: Levels, scale = 1): Params {
  const out: Params = { ...p };
  const k = clamp(scale, 0, 1);
  if (!l.on || k <= 0.001 || l.strength <= 0) {
    out.levelsAmt = 0;
    return out;
  }
  const n = (v: number): number => clamp(v / 255, 0, 1);
  /** 恒等 → 目标，按 k 插值 */
  const lerp = (identity: number, value: number): number => identity + (value - identity) * k;
  out.lvLo = lerp(0, n(l.lo));
  out.lvHi = lerp(1, n(l.hi));
  out.lvGamma = lerp(1, clamp(l.gamma, 0.3, 3));
  out.lvMicro = lerp(0, clamp(l.micro / 100, 0, 1));
  out.chLoR = lerp(0, n(l.ch.r.lo));
  out.chHiR = lerp(1, n(l.ch.r.hi));
  out.chLoG = lerp(0, n(l.ch.g.lo));
  out.chHiG = lerp(1, n(l.ch.g.hi));
  out.chLoB = lerp(0, n(l.ch.b.lo));
  out.chHiB = lerp(1, n(l.ch.b.hi));
  out.boostR = lerp(0, clamp(l.boost.red / 100, -1, 1));
  out.boostY = lerp(0, clamp(l.boost.yellow / 100, -1, 1));
  out.boostM = lerp(0, clamp(l.boost.magenta / 100, -1, 1));
  out.boostC = lerp(0, clamp(l.boost.cyan / 100, -1, 1));
  out.boostB = lerp(0, clamp(l.boost.blue / 100, -1, 1));
  out.boostG = lerp(0, clamp(l.boost.green / 100, -1, 1));
  out.boostSat = lerp(0, clamp(l.sat / 100, -1, 1));
  out.levelsAmt = levelsActive(l) && k > 0.001 ? 1 : 0;
  return out;
}

/**
 * 主通道色阶对编码域亮度的映射（供曲线锚点折算用）。
 * 与 shader 里的 `(x-lo)/span` + gamma 保持一致；微对比不参与。
 */
export function masterMap(l: Levels, scale = 1): (x: number) => number {
  const k = clamp(scale, 0, 1);
  const lo = (clamp(l.lo, 0, 255) / 255) * k;
  const hi = 1 - (1 - clamp(l.hi, 1, 255) / 255) * k;
  const span = Math.max(hi - lo, 1 / 255);
  const g = 1 + (clamp(l.gamma, 0.3, 3) - 1) * k;
  return (x: number): number => {
    const v = clamp((x - lo) / span, 0, 1);
    return g === 1 ? v : Math.pow(v, 1 / g);
  };
}

/**
 * 自动范围：两端各切掉 clip 比例的像素。
 * 与源工具一致——100% 强度会把边缘的真实细节一起裁掉。
 */
export function autoRange(hist: Uint32Array, clip = LEVELS_CLIP): [number, number] {
  let total = 0;
  for (let i = 0; i < 256; i++) total += hist[i];
  if (!total) return [0, 255];
  const need = Math.max(1, Math.round(total * clip));

  let lo = 0;
  let acc = 0;
  while (lo < 255 && acc + hist[lo] < need) {
    acc += hist[lo];
    lo++;
  }
  let hi = 255;
  let acc2 = 0;
  while (hi > 0 && acc2 + hist[hi] < need) {
    acc2 += hist[hi];
    hi--;
  }
  if (hi - lo < MIN_SPAN) return [0, 255];
  return [lo, hi];
}

export interface LevelPlan {
  y: [number, number];
  r: [number, number];
  g: [number, number];
  b: [number, number];
}

/** 直方图分位；返回到 0..1 的编码域位置。 */
export function histQuantile(hist: Uint32Array, q: number): number {
  let total = 0;
  for (let i = 0; i < hist.length; i++) total += hist[i];
  if (!total) return 0;
  const need = Math.max(1, Math.round(total * clamp(q, 0, 1)));
  let acc = 0;
  for (let i = 0; i < hist.length; i++) {
    acc += hist[i];
    if (acc >= need) return Math.min(1, (i + 0.5) / hist.length);
  }
  return 1;
}

/**
 * 自动方案的安全护栏。
 *
 * 1. 自动白点不能低于 p99.5；高调图额外保 245，避免 architecture 的白墙被压灰。
 * 2. 自动黑点最多 2，避免为了“通透”把大面积暗部压死。
 * 3. 通道白点不能比主白点低超过 2 级，否则逐通道拉伸会把天空/肤色带偏。
 */
export function guardPlan(plan: LevelPlan, stats: Stats): LevelPlan {
  const q995 = histQuantile(stats.hist.y, 0.995);
  const highKey = isHighKey(stats);

  const yLo = Math.min(plan.y[0], 2);
  let yHi = Math.max(plan.y[1], Math.ceil(q995 * 255));
  if (highKey) yHi = Math.max(yHi, 245);
  yHi = Math.min(255, Math.max(yLo + 1, yHi));

  const chHi = (v: number): number => Math.min(255, Math.max(v, yHi - 2));
  const chLo = (v: number): number => Math.max(0, Math.min(v, yLo + 2));

  return {
    y: [yLo, yHi],
    r: [chLo(plan.r[0]), chHi(plan.r[1])],
    g: [chLo(plan.g[0]), chHi(plan.g[1])],
    b: [chLo(plan.b[0]), chHi(plan.b[1])],
  };
}

/** 四个直方图各算一套自动范围 */
export function makePlan(hist: Histograms): LevelPlan {
  return {
    y: autoRange(hist.y),
    r: autoRange(hist.r),
    g: autoRange(hist.g),
    b: autoRange(hist.b),
  };
}

/**
 * 按强度把自动方案写进 Levels（只动开着的段）。
 *
 * microBase 是“55 强度下的目标 micro”，实际值随强度缩放；
 * 因此强度 0 时仍然完全旁路，不会留下 1px 的微对比。
 */
export function applyPlan(
  base: Levels,
  plan: LevelPlan,
  strength = base.strength,
  microBase = 17,
): Levels {
  const out = { ...base, ch: { r: { ...base.ch.r }, g: { ...base.ch.g }, b: { ...base.ch.b } } };
  const t = clamp(strength / 100, 0, 1);
  out.strength = strength;
  if (base.auto.tone) {
    out.lo = Math.round(plan.y[0] * t);
    out.hi = Math.round(255 - (255 - plan.y[1]) * t);
    const micro = microBase * (t / 0.55);
    out.micro = Math.round(clamp(micro, 0, 30));
  }
  if (base.auto.chan) {
    (['r', 'g', 'b'] as const).forEach((k) => {
      const r = plan[k];
      out.ch[k] = {
        lo: Math.round(r[0] * t),
        hi: Math.round(255 - (255 - r[1]) * t),
      };
    });
  }
  if (base.auto.color) out.sat = Math.round(8 * t);
  if (t <= 0) {
    out.gamma = 1;
    out.boost = { red: 0, yellow: 0, magenta: 0, cyan: 0, blue: 0, green: 0 };
  }
  return out;
}

/** 结果直方图的预测：把源直方图按色阶映射后累加（不读回像素，滚动时零成本） */
export function predictHist(hist: Uint32Array, map: (x: number) => number): Uint32Array {
  const out = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    const n = hist[i];
    if (!n) continue;
    const bin = clamp(Math.round(map((i + 0.5) / 256) * 255), 0, 255);
    out[bin] += n;
  }
  return out;
}

/**
 * 通道映射：与源工具一致——通道把手是"主通道区间内的位置"，
 * 合成的 lo/hi 直接作用在输入上（不是先主通道再通道，避免重复拉伸）。
 */
export function channelMap(l: Levels, ch: 'r' | 'g' | 'b'): (x: number) => number {
  const mlo = clamp(l.lo, 0, 255);
  const mhi = clamp(l.hi, 1, 255);
  const span0 = Math.max(mhi - mlo, 1);
  const c = l.ch[ch];
  const lo = (mlo + span0 * (clamp(c.lo, 0, 255) / 255)) / 255;
  const hi = (mlo + span0 * (clamp(c.hi, 0, 255) / 255)) / 255;
  const span = Math.max(hi - lo, 1 / 255);
  const g = clamp(l.gamma, 0.3, 3);
  return (x: number): number => {
    const v = clamp((x - lo) / span, 0, 1);
    return g === 1 ? v : Math.pow(v, 1 / g);
  };
}

/** 裁切比例（百分比），用于读数与告警 */
export function clipPercent(hist: Uint32Array, lo: number, hi: number): [number, number] {
  let total = 0;
  let below = 0;
  let above = 0;
  for (let i = 0; i < 256; i++) {
    total += hist[i];
    if (i < lo) below += hist[i];
    else if (i > hi) above += hist[i];
  }
  if (!total) return [0, 0];
  return [(below / total) * 100, (above / total) * 100];
}

/** 从 Stats 里取直方图；老 Stats 没有该字段时给全零（不会崩） */
export function histOf(stats: Stats): Histograms {
  if (stats.hist) return stats.hist;
  const z = (): Uint32Array => new Uint32Array(256);
  return { y: z(), r: z(), g: z(), b: z() };
}
