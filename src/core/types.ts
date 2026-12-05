/**
 * 全应用共享的类型定义。没有实现、没有副作用。
 */

export type ModuleId =
  | 'portrait'
  | 'sky'
  | 'foliage'
  | 'dehaze'
  | 'film'
  | 'night';

export type SliderId = 'bright' | 'warm' | 'rich' | 'clean' | 'soft' | 'style';

export type Sliders = Record<SliderId, number>; // -100..100
export type Modules = Record<ModuleId, boolean>;
export type LockedModules = ReadonlySet<ModuleId>;

/** 单个颜色通道的黑场/白场，取值 0..255（预览用编码域刻度） */
export interface ChannelLevels {
  lo: number;
  hi: number;
}

export type BoostId = 'red' | 'yellow' | 'magenta' | 'cyan' | 'blue' | 'green';

/**
 * 直方图去灰（通透）面板的状态。
 *
 * 与"六滑杆"不同，这里是**绝对值**：黑场/白场就是编码域的刻度本身，
 * 不做"相对量"换算。强度只作用于自动方案，手动拖动永远是所见即所得。
 */
export interface Levels {
  /** 总开关：关掉 = 整段色阶旁路（值保留，方便再打开） */
  on: boolean;
  /** 主通道黑/白场 0..255 */
  lo: number;
  hi: number;
  /** 中间调 gamma，1 = 恒等 */
  gamma: number;
  /** 微对比 0..100（S 形，围绕 0.5） */
  micro: number;
  /** 三个颜色通道各自的黑/白场；刻度是"主通道区间内的 0..255" */
  ch: Record<'r' | 'g' | 'b', ChannelLevels>;
  /** 六色加色，-100..100（只动中间调） */
  boost: Record<BoostId, number>;
  /** 饱和度 -100..100 */
  sat: number;
  /** 自动方案强度 0..100 */
  strength: number;
  /** 自动方案的三段开关 */
  auto: { tone: boolean; chan: boolean; color: boolean };
}

export interface LumaStats {
  /** 亮度分位数，0..1 */
  p01: number;
  p50: number;
  p99: number;
  mean: number;
}

export interface ChromaStats {
  /** Oklab a/b 均值 */
  meanA: number;
  meanB: number;
  /** 饱和度（Oklab chroma 归一化）分位数 */
  satP50: number;
  satP95: number;
}

export interface RegionStats {
  sky: number;
  person: number;
  skin: number;
  green: number;
}

/** 256 格直方图：亮度 + 三个通道（0..255 编码域） */
export interface Histograms {
  y: Uint32Array;
  r: Uint32Array;
  g: Uint32Array;
  b: Uint32Array;
}

export interface Stats {
  luma: LumaStats;
  chroma: ChromaStats;
  /** 直方图去灰的输入。统计在 512px 缩略图上，够用且便宜 */
  hist: Histograms;
  noise: { sigma: number };
  regions: RegionStats;
  clip: { hi: number; lo: number };
  /** 皮肤区域平均色相角（弧度）；无人像时为 0 */
  skinHue: number;
  skinSat: number;
  /** FaceMesh 检出的人脸数 */
  face: { count: number };
  /** 分析质量：'model' 表示用了分割模型，'heuristic' 表示纯规则 */
  maskQuality: 'model' | 'heuristic' | 'none';
}

/** 送入 shader 的参数（语义命名，非 uniform 顺序） */
export interface Params {
  ev: number;
  temp: number;
  tint: number;
  s: number;

  knee: number;
  shadowLift: number;
  lcGain: number;
  mipLevel: number;

  sat: number;
  satSkin: number;
  satSky: number;
  satGreen: number;

  satRest: number;
  hueSkin: number;
  hueSky: number;
  hueGreen: number;

  lumaSkin: number;
  lumaSky: number;
  lumaGreen: number;
  sharpenAmt: number;

  sharpenLimit: number;
  grainAmt: number;
  grainSize: number;
  vignetteAmt: number;

  vignetteRadius: number;
  vignetteSoftness: number;
  styleStrength: number;
  skinNormStrength: number;

  skinTargetHue: number;
  /** 预留：当前 shader 只读 u_p[7].x/z/w，y 未使用 */
  skinTargetSat: number;
  skinSoften: number;
  lumaEye: number;

  // ---- 直方图去灰（通透面板） ----
  /** 主通道黑/白场，编码域 0..1 */
  lvLo: number;
  lvHi: number;
  /** 中间调 gamma，1 = 恒等 */
  lvGamma: number;
  /** 微对比 0..1（shader 内再乘 0.5） */
  lvMicro: number;
  /** 通道黑/白场：主通道区间内的归一化位置 0..1 */
  chLoR: number;
  chHiR: number;
  chLoG: number;
  chHiG: number;
  chLoB: number;
  chHiB: number;
  /** 六色加色 -1..1，只动中间调 */
  boostR: number;
  boostY: number;
  boostM: number;
  boostC: number;
  boostB: number;
  boostG: number;
  /** 附加饱和度（乘在 sat 上） -1..1 */
  boostSat: number;
  /** 色阶是否启用（0/1）；避免恒等时 pow 带来的浮点漂移 */
  levelsAmt: number;
}

export interface Preset {
  v: 1;
  name: string;
  auto: boolean;
  modules: Modules;
  locked: ModuleId[];
  sliders: Sliders;
  /** 直方图面板；旧预设没有这个字段，解析时补恒等 */
  levels?: Levels;
  /** IndexedDB 中的 LUT id，或 null */
  lut: string | null;
}

export const SLIDER_IDS: readonly SliderId[] = [
  'bright',
  'warm',
  'rich',
  'clean',
  'soft',
  'style',
] as const;

export const MODULE_IDS: readonly ModuleId[] = [
  'portrait',
  'sky',
  'foliage',
  'dehaze',
  'film',
  'night',
] as const;

export function defaultSliders(): Sliders {
  return { bright: 0, warm: 0, rich: 0, clean: 0, soft: 0, style: 0 };
}

export function defaultModules(): Modules {
  return {
    portrait: false,
    sky: false,
    foliage: false,
    dehaze: false,
    film: false,
    night: false,
  };
}

/** 恒等的直方图面板状态：黑场 0 / 白场 255 / gamma 1 / 不加色 */
export function defaultLevels(): Levels {
  return {
    on: true,
    lo: 0,
    hi: 255,
    gamma: 1,
    micro: 0,
    ch: {
      r: { lo: 0, hi: 255 },
      g: { lo: 0, hi: 255 },
      b: { lo: 0, hi: 255 },
    },
    boost: { red: 0, yellow: 0, magenta: 0, cyan: 0, blue: 0, green: 0 },
    sat: 0,
    strength: 55,
    auto: { tone: true, chan: true, color: true },
  };
}

export function cloneLevels(l: Levels): Levels {
  return {
    ...l,
    on: l.on !== false,
    ch: {
      r: { ...l.ch.r },
      g: { ...l.ch.g },
      b: { ...l.ch.b },
    },
    boost: { ...l.boost },
    auto: { ...l.auto },
  };
}