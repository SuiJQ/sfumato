/**
 * 预设的序列化与校验。
 *
 * 预设只存"意图"（模块开关 + 六滑杆 + LUT 引用），不存参数快照，
 * 因此万金油迭代后旧预设依然成立。
 */

import {
  MODULE_IDS,
  SLIDER_IDS,
  defaultLevels,
  defaultModules,
  defaultSliders,
  type BoostId,
  type Levels,
  type ModuleId,
  type Modules,
  type Preset,
  type Sliders,
} from './types';

const clampSlider = (v: unknown): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : 0;
  return Math.max(-100, Math.min(100, Math.round(n)));
};

const clampNum = (v: unknown, lo: number, hi: number, fallback: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return Math.max(lo, Math.min(hi, n));
};

const BOOST_IDS: readonly BoostId[] = ['red', 'yellow', 'magenta', 'cyan', 'blue', 'green'];

/** 宽松解析色阶：越界值夹回合法区间，字段缺失取恒等 */
export function parseLevels(raw: unknown): Levels {
  const out = defaultLevels();
  if (!raw || typeof raw !== 'object') return out;
  const obj = raw as Record<string, unknown>;
  out.on = typeof obj.on === 'boolean' ? obj.on : true;
  out.lo = Math.round(clampNum(obj.lo, 0, 255, 0));
  out.hi = Math.round(clampNum(obj.hi, 0, 255, 255));
  if (out.hi - out.lo < 2) out.hi = Math.min(255, out.lo + 2);
    out.lo = Math.min(out.lo, out.hi - 2);
  out.gamma = clampNum(obj.gamma, 0.3, 3, 1);
  out.micro = clampNum(obj.micro, 0, 100, 0);
  out.sat = clampNum(obj.sat, -100, 100, 0);
  out.strength = clampNum(obj.strength, 0, 100, 55);

  const ch = obj.ch;
  if (ch && typeof ch === 'object') {
    for (const k of ['r', 'g', 'b'] as const) {
      const c = (ch as Record<string, unknown>)[k];
      if (c && typeof c === 'object') {
        const lo = Math.round(clampNum((c as Record<string, unknown>).lo, 0, 255, 0));
        const hi = Math.round(clampNum((c as Record<string, unknown>).hi, 0, 255, 255));
        out.ch[k] = { lo, hi: Math.max(lo + 2, hi) };
      }
    }
  }

  const boost = obj.boost;
  if (boost && typeof boost === 'object') {
    for (const k of BOOST_IDS) {
      out.boost[k] = clampNum((boost as Record<string, unknown>)[k], -100, 100, 0);
    }
  }

  const auto = obj.auto;
  if (auto && typeof auto === 'object') {
    const a = auto as Record<string, unknown>;
    out.auto = {
      tone: typeof a.tone === 'boolean' ? a.tone : true,
      chan: typeof a.chan === 'boolean' ? a.chan : true,
      color: typeof a.color === 'boolean' ? a.color : true,
    };
  }
  return out;
}

export function makePreset(
  name: string,
  modules: Modules,
  locked: readonly ModuleId[],
  sliders: Sliders,
  lut: string | null,
  levels?: Levels,
): Preset {
  return {
    v: 1,
    name,
    auto: true,
    modules: { ...modules },
    locked: [...locked],
    sliders: { ...sliders },
    levels: levels ? parseLevels(levels) : undefined,
    lut,
  };
}

/** 宽松解析：任何不认识/越界的字段都退回默认值，绝不因预设损坏而崩溃 */
export function parsePreset(raw: unknown): Preset | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1) return null;

  const modules = defaultModules();
  const modulesRaw = obj.modules;
  if (modulesRaw && typeof modulesRaw === 'object') {
    for (const id of MODULE_IDS) {
      const value = (modulesRaw as Record<string, unknown>)[id];
      if (typeof value === 'boolean') modules[id] = value;
    }
  }

  const sliders = defaultSliders();
  const slidersRaw = obj.sliders;
  if (slidersRaw && typeof slidersRaw === 'object') {
    for (const id of SLIDER_IDS) {
      sliders[id] = clampSlider((slidersRaw as Record<string, unknown>)[id]);
    }
  }

  const locked: ModuleId[] = [];
  if (Array.isArray(obj.locked)) {
    for (const id of obj.locked) {
      if (typeof id === 'string' && (MODULE_IDS as readonly string[]).includes(id)) {
        locked.push(id as ModuleId);
      }
    }
  }

  return {
    v: 1,
    name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 40) : '未命名',
    auto: obj.auto !== false,
    modules,
    locked,
    sliders,
    levels: obj.levels === undefined ? undefined : parseLevels(obj.levels),
    lut: typeof obj.lut === 'string' ? obj.lut : null,
  };
}

export function serializePreset(preset: Preset): string {
  return JSON.stringify(preset, null, 2);
}