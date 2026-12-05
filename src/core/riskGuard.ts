import type { Stats } from './types';

/**
 * 窄门控：只覆盖 24 图复测中 3/3 选择原图的三个题材。
 * 这些规则只用于小幅降低现有处理，不改变全局档位/强度。
 */
export function isNeutralSinglePortrait(stats: Stats): boolean {
  return (
    stats.face.count === 1 &&
    stats.regions.skin > 0.01 &&
    stats.luma.mean >= 0.35 &&
    stats.chroma.satP50 < 0.08
  );
}

export function isSaturatedMacro(stats: Stats): boolean {
  return stats.chroma.satP95 > 0.16;
}

export function isDarkMetal(stats: Stats): boolean {
  return (
    stats.luma.mean >= 0.40 &&
    stats.luma.mean <= 0.52 &&
    stats.luma.p99 > 0.93 &&
    stats.chroma.satP50 < 0.06 &&
    stats.face.count === 0 &&
    stats.regions.green < 0.10
  );
}