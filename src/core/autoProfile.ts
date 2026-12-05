import type { Stats } from './types';
import { isSaturatedMacro } from './riskGuard';

/**
 * 自动通透的场景档位。
 *
 * 只使用现有统计量，不引入新的模型或异步流程：
 *   · highKey  —— 大面积白墙/天空/雪景；白点必须保守，否则会压灰
 *   · portrait —— 人脸优先；肤色和暗部需要更小的强度
 *   · night    —— 低照度且无人脸；保留夜景黑位
 *   · saturated—— 已经高饱和；不再叠加通透
 *   · flat     —— 灰雾/低对比；可以给足强度
 *   · general  —— 其他
 */
export type AutoProfile =
  | 'flat'
  | 'general'
  | 'portrait'
  | 'highKey'
  | 'night'
  | 'saturated';

/**
 * 高调图的判定不能只看“极端高光”：beach 的 p99 只有 0.917、interior 的
 * mean 只有 0.616，但它们同样需要保留白场。这里用更宽的保护阈值，
 * 具体强度仍由 exposure guard 控制，不会因为是 highKey 就无限提亮。
 */
export function isHighKey(stats: Stats): boolean {
  return stats.luma.mean > 0.60 && stats.luma.p99 > 0.85;
}

export function autoProfileOf(stats: Stats): AutoProfile {
  const { luma, chroma, face } = stats;

  // 人脸优先：即使是高调人像，也不要用建筑档位把肤色推亮。
  if (face.count > 0) return 'portrait';

  // 高调图：均值高且高光分位已经接近白场。architecture 这类图必须先保白。
  if (isHighKey(stats)) return 'highKey';

  // 夜景：低中间调，且没有人脸/大面积绿植。森林的 p50 也会很低，
  // 但它不是夜景；用 green 占比排除 foliage 场景。
  if (luma.p50 < 0.30 && luma.mean < 0.32 && stats.regions.green < 0.15) return 'night';

  // 已经高饱和：再加通透只会增加截断，不会再提升观感。
  if (chroma.satP95 > 0.15) return 'saturated';

  // 灰雾/低对比：这是通透最擅长的场景。
  if (luma.p99 - luma.p01 < 0.55 && chroma.satP50 < 0.06) return 'flat';

  return 'general';
}

/** 用户选定 C：载图后按场景显示 55 / 45 / 35 / 30。 */
export function autoStrengthFor(profile: AutoProfile): number {
  switch (profile) {
    case 'flat':
      return 55;
    case 'general':
      return 45;
    case 'portrait':
      return 35;
    case 'highKey':
    case 'night':
      return 30;
    case 'saturated':
      return 35;
  }
}

/**
 * micro 的“55 强度下目标值”。
 *
 * 实际写入 Levels 时再按当前强度缩放，保证强度 0 时完全旁路。
 * 人像/夜景/高噪声优先保护纹理，风景可以略高。
 */
export function autoMicroFor(stats: Stats, profile: AutoProfile): number {
  // 24 图评审显示固定 8–12 仍偏锐；先按保守值给，具体由强度缩放。
  if (profile === 'portrait' || profile === 'night' || profile === 'highKey') return 8;
  if (profile === 'saturated') return isSaturatedMacro(stats) ? 5 : 6;

  const sigma = stats.noise.sigma;
  if (sigma >= 0.015) return 8;
  if (sigma >= 0.008) return 10;
  return 12;
}