/**
 * Editor：把「图片 + 一组调整」变成一个可渲染的状态机。
 *
 * 职责边界：
 *   · 只负责"状态 → 像素"，UI 通过 onChange 订阅，不做双向绑定
 *   · 重活（分析、导出、守门）全部在 Worker；自动通透/直方图仍会在主线程对 256–320px 小样做离屏读回
 *   · 守门只拿 Worker 返回的指标做判断，保证与渲染路径完全一致
 */

import { emptyStats, computeStats, estimateNoise, histogramsOf } from '../core/stats';
import {
  SLIDER_IDS,
  cloneLevels,
  defaultLevels,
  defaultModules,
  defaultSliders,
  type Histograms,
  type Levels,
  type LockedModules,
  type ModuleId,
  type Modules,
  type Params,
  type SliderId,
  type Sliders,
  type Stats,
  type Preset,
} from '../core/types';
import { IDENTITY, toUniforms } from '../core/constants';
import { buildCurve, identityCurve } from '../core/curve';
import { decideModules, resolveParams } from '../core/mapping';
import {
  applyPlan,
  guardPlan,
  histOf,
  makePlan,
  masterMap,
  predictHist,
  clipPercent,
  type LevelPlan,
} from '../core/levels';
import {
  autoMicroFor,
  autoProfileOf,
  autoStrengthFor,
  isHighKey,
  type AutoProfile,
} from '../core/autoProfile';
import { decodeFile, thumbnail, type DecodedImage } from '../core/decode';
import { createGLView, type GLView } from '../gl/context';
import { Renderer } from '../gl/renderer';
import { exportJpeg } from '../core/export';
import { Analyzer } from '../core/analyze';
import { makePreset } from '../core/presets';
import { judge } from '../core/guard';
import { GuardWorkerClient, type GuardAssets } from '../core/guardWorker';
import { detectFaces, preloadFace, type FaceOptions, type FaceShape } from '../core/face';
import type { ExportResult, FacePolygons, GuardMetrics } from '../shared/protocol';

const ANALYSIS_SIZE = 512;
const GUARD_SIZE = 256;
const GUARD_DELAY_MS = 400;
const GUARD_MAX_RETRIES = 1;
const HISTORY_LIMIT = 30;
const NOISE_CROP = 512;
const GUARD_SOURCE = 1024;
/** 与导出 Worker 保持同一预算，避免先把 48MP 位图复制一遍。 */
const MAX_EXPORT_PIXELS = 20_000_000;

/** 局部对比的模糊半径按**原图尺寸**取 mip，保证预览与导出的物理半径一致 */
export function mipLevelFor(maxDim: number): number {
  return Math.min(8, Math.max(3, Math.round(Math.log2(Math.max(maxDim, 1) / 1000)) + 4));
}

export interface PerfSample {
  loadMs: number;
  analysisMs: number;
  exportMs: number;
}

interface Snapshot {
  sliders: Sliders;
  modules: Modules;
  locked: ModuleId[];
  levels: Levels;
}

export class Editor {
  readonly view: GLView;
  readonly renderer: Renderer;

  private image: DecodedImage | null = null;
  private statsValue: Stats = emptyStats();
  private curveValue: Float32Array = identityCurve();
  private curveKey = '';
  private modulesValue: Modules = defaultModules();
  private lockedValue = new Set<ModuleId>();
  private slidersValue: Sliders = defaultSliders();
  private levelsValue: Levels = defaultLevels();
  /** 最近一次"自动通透"算出的目标；强度滑杆复用它，不重复读像素 */
  private levelPlanValue: LevelPlan | null = null;
  /** 色阶真正看到的直方图（已过曲线、未过色阶）；UI 用它绘制"当前分布" */
  private levelHistValue: Histograms | null = null;
  private histTimer = 0;
  private paramsValue: Params = { ...IDENTITY };
  private uniformsValue = toUniforms(IDENTITY);
  private raf = 0;
  private needsRender = false;

  /** 低分辨率区域权重（P3） */
  private maskRef: { data: Uint8Array; width: number; height: number } | null = null;
  /** 眼睛权重（FaceMesh 产出） */
  private eyeRef: { data: Uint8Array; width: number; height: number } | null = null;
  /** 最近一次送入 Worker 的人脸多边形（调试/验收用） */
  private facesValue: FacePolygons[] = [];

  private analyzer: Analyzer | null = null;
  private analysisToken = 0;
  /** 换图令牌：连续 load 时旧 setImage 不得回写状态 */
  private imageToken = 0;
  private analysisPromise: Promise<void> = Promise.resolve();
  /** 载图阶段先冻结渲染，等分析 + 自动方案都完成后再一次性出图（用户选择 B）。 */
  private renderFrozen = false;
  private analysisState: 'idle' | 'running' | 'ready' | 'failed' = 'idle';
  private autoProfileValue: AutoProfile = 'general';
  private autoStrengthValue = 45;
  private autoMicroBase = 12;
  private faceOptions: FaceOptions;

  /** 33³ 风格 LUT（P4） */
  private lutRef: { data: Uint8Array; size: number; id: string } | null = null;

  /** 守门（Worker） */
  private guardClient: GuardWorkerClient | null = null;
  private guardBaseline: GuardMetrics | null = null;
  private guardFactor = 1;
  private guardRetries = 0;
  private guardTimer = 0;
  /** 源图切换令牌（只被换图/清空打断） */
  private guardSourceToken = 0;
  /** 单次自检令牌（只被新的自检打断） */
  private guardCheckToken = 0;
  private guardReady: Promise<void> = Promise.resolve();
  /** 守门串行化：并发跑会把彼此的结果当过期丢掉，导致 note 时有时无 */
  private guardInFlight: Promise<void> | null = null;
  private guardNoteValue = '';

  /** 撤销栈 */
  private history: Snapshot[] = [];

  private perfValue: PerfSample = { loadMs: 0, analysisMs: 0, exportMs: 0 };

  private readonly onResize = (): void => this.handleResize();

  onChange: (() => void) | null = null;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.view = createGLView(canvas);
    this.renderer = new Renderer(this.view.gl);
    this.faceOptions = {
      wasmDir: new URL(`${import.meta.env.BASE_URL}vision/`, document.baseURI).href,
      modelUrl: new URL(
        `${import.meta.env.BASE_URL}models/face_landmarker.task`,
        document.baseURI,
      ).href,
    };
    globalThis.addEventListener('resize', this.onResize);
  }

  /** 预热 FaceMesh：首帧之后空闲时调用，避免第一次载图多等 300ms */
  preloadFaceModel(): void {
    const idle = (globalThis as { requestIdleCallback?: (cb: () => void) => void })
      .requestIdleCallback;
    if (idle) idle(() => preloadFace(this.faceOptions));
    else setTimeout(() => preloadFace(this.faceOptions), 800);
  }

  // ---------- 只读状态 ----------

  get loaded(): boolean {
    return this.image !== null;
  }
  get name(): string {
    return this.image?.name ?? '';
  }
  get size(): { width: number; height: number } | null {
    return this.renderer.size;
  }
  get stats(): Stats {
    return this.statsValue;
  }
  get modules(): Modules {
    return this.modulesValue;
  }
  get sliders(): Sliders {
    return this.slidersValue;
  }
  get levels(): Levels {
    return this.levelsValue;
  }
  get levelPlan(): LevelPlan | null {
    return this.levelPlanValue;
  }
  /** 色阶的输入分布（过曲线、不过色阶）；未算出时退回源图分布 */
  get levelsHist(): Histograms {
    return this.levelHistValue ?? histOf(this.statsValue);
  }
  /** 载图分析状态：用于 UI/验收区分“自动已生效”和“还在等 mask”。 */
  get analysisStatus(): 'idle' | 'running' | 'ready' | 'failed' {
    return this.analysisState;
  }
  /** 当前自动档位（flat/general/portrait/highKey/night/saturated）。 */
  get autoProfile(): AutoProfile {
    return this.autoProfileValue;
  }
  get params(): Params {
    return this.paramsValue;
  }
  get curve(): Float32Array {
    return this.curveValue;
  }
  get uniforms(): Float32Array {
    return this.uniformsValue;
  }
  get locked(): LockedModules {
    return this.lockedValue;
  }
  get maskQuality(): 'model' | 'heuristic' | 'none' {
    return this.statsValue.maskQuality;
  }
  get analysisMs(): number {
    return this.perfValue.analysisMs;
  }
  get guardNote(): string {
    return this.guardNoteValue;
  }
  get perf(): PerfSample {
    return this.perfValue;
  }
  get lutId(): string | null {
    return this.lutRef?.id ?? null;
  }
  get lutData(): Uint8Array | null {
    return this.lutRef?.data ?? null;
  }
  get maskInfo(): { data: Uint8Array; width: number; height: number } | null {
    return this.maskRef;
  }
  get eyeInfo(): { data: Uint8Array; width: number; height: number } | null {
    return this.eyeRef;
  }
  get faceInfo(): FacePolygons[] {
    return this.facesValue;
  }
  /** 仅供验收脚本检查位图是否被正确释放 */
  get currentBitmap(): ImageBitmap | null {
    return this.image?.bitmap ?? null;
  }
  get canUndo(): boolean {
    return this.history.length > 0;
  }

  // ---------- 载入 ----------

  async load(file: File): Promise<void> {
    const started = performance.now();
    const decoded = await decodeFile(file);
    await this.setImage(decoded);
    this.perfValue = { ...this.perfValue, loadMs: Math.round(performance.now() - started) };
  }

  async setImage(decoded: DecodedImage): Promise<void> {
    const token = ++this.imageToken;
    // 换图必须释放上一张位图，否则连续切图会稳定涨内存
    if (this.image) this.image.bitmap.close();
    this.analysisToken++;
    this.setMask(null);
    this.setEyes(null);
    this.history = [];
    // 换图时丢掉上一张的分析队列，避免旧 MODNet 推理排在前面
    this.analyzer?.dispose();
    this.analyzer = null;

    // 预览纹理必须服从 MAX_TEXTURE_SIZE；超大图的导出仍走原图（导出 Worker 会再按上限缩放）
    const maxTex = this.renderer.maxTextureSize;
    const maxDim = Math.max(decoded.width, decoded.height);
    let preview: ImageBitmap | null = null;
    if (maxTex > 0 && maxDim > maxTex) {
      const scale = maxTex / maxDim;
      preview = await createImageBitmap(decoded.bitmap, {
        resizeWidth: Math.max(1, Math.round(decoded.width * scale)),
        resizeHeight: Math.max(1, Math.round(decoded.height * scale)),
        resizeQuality: 'high',
      });
    }
    if (token !== this.imageToken) {
      preview?.close();
      decoded.bitmap.close();
      return;
    }
    try {
      this.renderer.setSource(preview ?? decoded.bitmap);
    } finally {
      preview?.close();
    }
    this.image = decoded;

    const thumb = await thumbnail(decoded.bitmap, ANALYSIS_SIZE);
    if (token !== this.imageToken) return;
    const stats = computeStats(thumb, thumb.width, thumb.height, { noise: false });

    // 噪点必须在原始分辨率上估：缩略图的插值会把高频噪声抹平
    stats.noise = { sigma: await this.estimateNoiseNative(decoded.bitmap) };
    if (token !== this.imageToken) return;
    this.statsValue = stats;

    this.curveKey = '';

    this.lockedValue = new Set();
    this.slidersValue = defaultSliders();
    this.levelsValue = defaultLevels();
    this.levelPlanValue = null;
    // 先保持无模块，等分析完成后再由 decideModules 写入；避免把人像/夜景模块
    // 建在 regions 全 0 的中间态上。
    this.modulesValue = defaultModules();
    this.updateCurve();

    this.guardFactor = 1;
    this.guardRetries = 0;
    this.guardNoteValue = '';
    this.guardBaseline = null;

    // 用户选择 B：等分析完成再出图。renderFrozen 会吞掉 runAnalysis/autoLevels
    // 过程中的 rAF，最后只渲染一次，避免先闪一帧无 mask 的结果。
    this.renderFrozen = true;
    this.analysisState = 'running';
    this.analysisPromise = this.runAnalysis();
    try {
      await this.analysisPromise;
    } finally {
      this.renderFrozen = false;
    }
    if (token !== this.imageToken) return;

    this.analysisState = this.statsValue.maskQuality === 'none' ? 'failed' : 'ready';

    // 分析已完成，此时 autoProfile / strength / micro 都能看到真实的人脸和区域。
    await this.autoLevels();
    if (token !== this.imageToken) return;

    this.applyStatsToParams();
    this.fitCanvas();
    this.renderNow();
    this.onChange?.();

    // 守门源图与基线（后台，不阻塞已经完成的首次出图）
    this.guardReady = this.initGuard().catch(() => undefined);
  }

  clear(): void {
    this.imageToken++;
    this.analysisToken++;
    this.guardSourceToken++;
    this.guardCheckToken++;
    this.setMask(null);
    this.setEyes(null);
    this.renderer.clearSource();
    this.image?.bitmap.close();
    this.image = null;
    this.statsValue = emptyStats();
    this.paramsValue = { ...IDENTITY };
    this.levelsValue = defaultLevels();
    this.levelPlanValue = null;
    this.levelHistValue = null;
    this.facesValue = [];
    this.curveValue = identityCurve();
    this.curveKey = '';
    this.renderer.setCurve(this.curveValue);
    this.modulesValue = defaultModules();
    this.slidersValue = defaultSliders();
    this.uniformsValue = toUniforms(IDENTITY);
    this.guardBaseline = null;
    this.history = [];
    if (this.guardTimer) window.clearTimeout(this.guardTimer);
    this.guardTimer = 0;
    this.onChange?.();
  }

  /** 批量导出用：等待当前这张图的分析（含 mask）完成 */
  async waitForAnalysis(): Promise<void> {
    try {
      await this.analysisPromise;
    } catch {
      /* 分析失败不影响导出 */
    }
  }

  dispose(): void {
    this.imageToken++;
    this.analysisToken++;
    this.guardSourceToken++;
    this.guardCheckToken++;
    if (this.guardTimer) window.clearTimeout(this.guardTimer);
    globalThis.removeEventListener('resize', this.onResize);
    this.analyzer?.dispose();
    this.guardClient?.dispose();
    this.guardClient = null;
    this.renderer.dispose();
    this.image?.bitmap.close();
    this.image = null;
  }

  // ---------- 调整 ----------

  /** 在用户动作开始前调用，用于撤销 */
  pushHistory(): void {
    this.history.push({
      sliders: { ...this.slidersValue },
      modules: { ...this.modulesValue },
      locked: [...this.lockedValue],
      levels: cloneLevels(this.levelsValue),
    });
    if (this.history.length > HISTORY_LIMIT) this.history.shift();
  }

  undo(): boolean {
    const prev = this.history.pop();
    if (!prev) return false;
    this.slidersValue = { ...prev.sliders };
    this.modulesValue = { ...prev.modules };
    this.lockedValue = new Set(prev.locked);
    this.levelsValue = cloneLevels(prev.levels);
    this.recompute();
    this.requestRender();
    this.onChange?.();
    return true;
  }

  setSlider(id: SliderId, value: number): void {
    if (!SLIDER_IDS.includes(id)) return;
    this.slidersValue = { ...this.slidersValue, [id]: value };
    this.recompute();
    this.requestRender();
    this.onChange?.();
  }

  setModule(id: ModuleId, enabled: boolean): void {
    this.modulesValue = { ...this.modulesValue, [id]: enabled };
    this.lockedValue.add(id); // 用户动过即锁定，规则表不再改写
    this.recompute();
    this.requestRender();
    this.onChange?.();
  }

  /** 解除某个模块的手动锁定，交还给规则表 */
  unlockModule(id: ModuleId): void {
    this.lockedValue.delete(id);
    this.modulesValue = decideModules(this.statsValue, this.lockedValue, this.modulesValue);
    this.recompute();
    this.requestRender();
    this.onChange?.();
  }

  reset(): void {
    this.slidersValue = defaultSliders();
    this.lockedValue = new Set();
    // 默认状态 = 通透开着、回到当前图片的场景档位，而不是固定 55。
    const strength = this.autoStrengthValue;
    const base = { ...defaultLevels(), strength };
    this.levelsValue = this.levelPlanValue
      ? applyPlan(base, this.levelPlanValue, strength, this.autoMicroBase)
      : base;
    this.modulesValue = decideModules(this.statsValue, this.lockedValue, defaultModules());
    this.recompute();
    this.requestRender();
    this.onChange?.();
  }

  // ---------- 直方图去灰 ----------

  /** 手动改动（拖把手 / 滑杆）。不自动重算方案，所见即所得 */
  setLevels(next: Levels): void {
    this.levelsValue = cloneLevels(next);
    this.recompute();
    this.requestRender();
    this.onChange?.();
  }

  /**
   * 自动通透：先按"色阶的输入"渲一次（旁路色阶），再算黑/白场与偏色。
   *
   * 不能按原图算（万金油已经拉过一次，会重复拉伸），也不能按最终输出算
   * （会把自己的结果再算一遍，形成自激）；取两者之间的那一帧最稳。
   */
  async autoLevels(): Promise<boolean> {
    const stats = this.preLevelStats();
    if (!stats) return false;

    // 场景档位只看分析完成后的 stats；此时 face/regions 才是可信的。
    const profile = autoProfileOf(this.statsValue);
    const strength = autoStrengthFor(profile);
    const microBase = autoMicroFor(this.statsValue, profile);
    this.autoProfileValue = profile;
    this.autoStrengthValue = strength;
    this.autoMicroBase = microBase;

    // makePlan 用“过曲线、不过色阶”的 hist；高调判断必须用原图 stats，
    // 否则曲线把 p50 拉到 0.5 后会把 architecture 误判成普通图。
    const rawPlan = makePlan(stats.hist);
    const plan = guardPlan(rawPlan, this.statsValue);
    this.levelPlanValue = plan;

    // 自动化：只有真的偏色才动通道；只有画面确实发灰才补饱和。
    // cast 必须基于原始 plan 判断，不能基于已被 guardPlan 收紧后的端点；
    // 否则通道差会被抹平，导致 auto.chan 永远关闭。
    const mid = (r: [number, number]): number => (r[0] + r[1]) / 2;
    const yMid = mid(rawPlan.y);
    const channelMids = (['r', 'g', 'b'] as const).map((k) => mid(rawPlan[k]));
    const cast = channelMids.some((v) => Math.abs(v - yMid) > 4);
    const chans = ['r', 'g', 'b'] as const;
    const loValues = [rawPlan.y[0], ...chans.map((k) => rawPlan[k][0])];
    const hiValues = [rawPlan.y[1], ...chans.map((k) => rawPlan[k][1])];
    const loSpread = Math.max(...loValues) - Math.min(...loValues);
    const hiSpread = Math.max(...hiValues) - Math.min(...hiValues);
    // 通道校正不能 16/16 全关；但也不能让白点差过大。用“宽安全窗”保留
    // 原来有效的通道色阶，同时拒绝极端三通道拉伸。
    const chan = cast && loSpread <= 4 && hiSpread <= 10;
    const lowChroma = this.statsValue.chroma.satP50 < 0.055;
    const color = lowChroma && profile !== 'highKey';

    const auto = { tone: true, chan, color };
    let base: Levels = { ...this.levelsValue, strength, auto };
    const hist = stats.hist.y;
    const originalMean = this.statsValue.luma.mean;
    const meanBudget = 0.04;

    const predicted = (lv: Levels): { mean: number; p99: number; clipHi: number } => {
      const pred = predictHist(hist, masterMap(lv));
      let total = 0;
      let sum = 0;
      for (let i = 0; i < pred.length; i++) {
        total += pred[i];
        sum += pred[i] * ((i + 0.5) / 256);
      }
      let p99 = 1;
      if (total > 0) {
        let acc = 0;
        for (let i = 0; i < pred.length; i++) {
          acc += pred[i];
          if (acc >= total * 0.99) {
            p99 = (i + 0.5) / 256;
            break;
          }
        }
      }
      return {
        mean: total > 0 ? sum / total : originalMean,
        p99,
        clipHi: clipPercent(pred, 0, 252)[1],
      };
    };

    // 两道上限同时收：曝光偏移 + 高光溢出。每轮降 30%，最多 4 轮。
    // 这比单纯调 strength 更直接：先保证原片曝光意图，再保留局部效果。
    let effective = strength;
    for (let i = 0; i < 4; i++) {
      const candidateCheck = applyPlan(base, plan, effective, microBase);
      const p = predicted(candidateCheck);
      const exposureBad = Math.abs(p.mean - originalMean) > meanBudget;
      // 普通图 p99 不应贴到 1.0；高调图允许更高，但也不能全部挤成纯白。
      const p99Limit = profile === 'highKey' ? 0.985 : 0.975;
      const highlightBad = p.clipHi > 2 || p.p99 > p99Limit;
      if (!exposureBad && !highlightBad) break;
      const next = Math.max(0, Math.round(effective * 0.7));
      if (next === effective) break;
      effective = next;
      base = { ...base, strength: effective };
    }

    let candidate = applyPlan(base, plan, effective, microBase);
    const finalPred = predicted(candidate);
    if (
      Math.abs(finalPred.mean - originalMean) > meanBudget ||
      finalPred.clipHi > 2 ||
      finalPred.p99 > (profile === 'highKey' ? 0.985 : 0.975)
    ) {
      // 极端情况：自动 tone 无法在不改变曝光的前提下收敛，宁可回到原片。
      base = {
        ...defaultLevels(),
        strength: effective,
        auto: { tone: false, chan: false, color: false },
      };
      candidate = base;
    }

    this.autoStrengthValue = effective;
    this.levelsValue = candidate;
    this.recompute();
    this.requestRender();
    this.onChange?.();
    return true;
  }

  /** 强度滑杆：复用上一次的方案，不重复读像素 */
  setLevelsStrength(value: number): void {
    const v = Math.max(0, Math.min(100, Math.round(value)));
    this.levelsValue = { ...this.levelsValue, strength: v };
    if (!this.levelPlanValue) {
      // 还没算过方案（例如刚归零）：先算一次，保证滑杆立刻有反应
      void this.autoLevels();
      return;
    }
    this.levelsValue = applyPlan(this.levelsValue, this.levelPlanValue, v, this.autoMicroBase);
    this.recompute();
    this.requestRender();
    this.onChange?.();
  }

  private outputPixels(
    width: number,
    override?: Partial<Params>,
  ): { data: Uint8ClampedArray; width: number; height: number } | null {
    const dims = this.renderer.size;
    if (!dims) return null;
    const w = Math.max(16, Math.round(width));
    const h = Math.max(16, Math.round((width * dims.height) / dims.width));
    const params = override ? { ...this.paramsValue, ...override } : this.paramsValue;
    const data = new Uint8ClampedArray(this.renderPixels(w, h, params, this.curveValue));
    return { data, width: w, height: h };
  }

  /** 色阶阶段的输入统计：旁路色阶渲一次（320px，只在计算方案时发生） */
  private preLevelStats(): Stats | null {
    const px = this.outputPixels(320, { levelsAmt: 0 });
    if (!px) return null;
    const img = new ImageData(px.width, px.height);
    img.data.set(px.data);
    const stats = computeStats(img, px.width, px.height, { noise: false });
    this.levelHistValue = stats.hist;
    return stats;
  }

  /** 滑杆/模块变化后，延迟刷新直方图底图（不参与渲染，纯 UI） */
  private scheduleLevelHist(): void {
    if (!this.image) return;
    if (this.histTimer) window.clearTimeout(this.histTimer);
    this.histTimer = window.setTimeout(() => {
      this.histTimer = 0;
      if (!this.image) return;
      const px = this.outputPixels(256, { levelsAmt: 0 });
      if (!px) return;
      this.levelHistValue = histogramsOf(px.data, px.width, px.height);
      this.onChange?.();
    }, 260);
  }

  toPreset(name: string): Preset {
    return makePreset(
      name,
      this.modulesValue,
      [...this.lockedValue],
      this.slidersValue,
      this.lutRef?.id ?? null,
      this.levelsValue,
    );
  }

  applyPreset(preset: Preset): void {
    this.slidersValue = { ...preset.sliders };
    this.modulesValue = { ...preset.modules };
    this.lockedValue = new Set(preset.locked);
    this.levelsValue = preset.levels ? cloneLevels(preset.levels) : defaultLevels();
    this.levelPlanValue = null;
    this.recompute();
    this.requestRender();
    this.onChange?.();
  }

  setLut(data: Uint8Array | null, size = 33, id = 'inline'): void {
    this.lutRef = data ? { data, size, id } : null;
    this.renderer.setLut(data, size);
    // 选中风格即生效：把强度推到 100；移除风格才归零
    if (data && this.slidersValue.style === 0) {
      this.slidersValue = { ...this.slidersValue, style: 100 };
    }
    if (!data && this.slidersValue.style !== 0) {
      this.slidersValue = { ...this.slidersValue, style: 0 };
    }
    this.recompute();
    this.requestRender();
    this.syncGuardAssets();
    this.onChange?.();
  }

  setMask(data: Uint8Array | null, width = 1, height = 1): void {
    this.maskRef = data ? { data, width, height } : null;
    this.renderer.setMask(data, width, height);
    this.requestRender();
  }

  setEyes(data: Uint8Array | null, width = 1, height = 1): void {
    this.eyeRef = data ? { data, width, height } : null;
    this.renderer.setEyes(data, width, height);
    this.requestRender();
  }

  /** 测试与高级入口：直接给定参数与曲线（不参与守门/预设） */
  setRaw(params: Params, curve?: Float32Array): void {
    this.paramsValue = { ...params };
    this.uniformsValue = toUniforms(this.paramsValue);
    if (curve) {
      this.curveValue = curve;
      this.renderer.setCurve(curve);
    }
    this.requestRender();
  }

  // ---------- 守门 ----------

  /**
   * 立即执行一次守门检查（异步）。
   * 定时器版本用于日常输入；这里是给验收脚本与将来的"批量前自检"用的入口。
   */
  async checkGuardNow(): Promise<{ ok: boolean; note: string }> {
    // 等基线就绪：否则刚换图时调用会静默返回，看起来像"守门没生效"
    await this.guardReady;
    await this.runGuard();
    return { ok: this.guardNoteValue === '', note: this.guardNoteValue };
  }

  private async initGuard(): Promise<void> {
    const image = this.image;
    if (!image) return;
    if (!this.guardClient) this.guardClient = new GuardWorkerClient();

    const scale = Math.min(1, GUARD_SOURCE / Math.max(image.width, image.height));
    const w = Math.max(64, Math.round(image.width * scale));
    const h = Math.max(64, Math.round(image.height * scale));

    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(image.bitmap, {
        resizeWidth: w,
        resizeHeight: h,
        resizeQuality: 'high',
      });
    } catch {
      return;
    }

    const token = ++this.guardSourceToken;
    const baseline = await this.guardClient.setSource(bitmap, w, h, this.guardAssets());
    if (token !== this.guardSourceToken) return;
    this.guardBaseline = baseline;
    this.scheduleGuard();
  }

  private guardAssets(): GuardAssets {
    return {
      mask: this.maskRef ? this.maskRef.data.slice() : null,
      maskWidth: this.maskRef?.width ?? 1,
      maskHeight: this.maskRef?.height ?? 1,
      eyes: this.eyeRef ? this.eyeRef.data.slice() : null,
      lut: this.lutRef ? this.lutRef.data.slice() : null,
    };
  }

  private syncGuardAssets(): void {
    this.guardClient?.setAssets(this.guardAssets());
  }

  private scheduleGuard(): void {
    if (!this.guardBaseline) return;
    if (this.guardTimer) window.clearTimeout(this.guardTimer);
    this.guardTimer = window.setTimeout(() => {
      this.guardTimer = 0;
      void this.runGuard();
    }, GUARD_DELAY_MS);
  }

  /**
   * 守门：Worker 渲染 256px 小样并统计 → 比四项硬指标 → 越界降强度重来。
   * 上限一次回退，避免"检测-回退"互相追着跑。
   */
  private async runGuard(): Promise<void> {
    // 前一次还没跑完就等它，而不是让两个 run 互相作废
    if (this.guardInFlight) await this.guardInFlight.catch(() => undefined);
    const run = this.doGuard();
    this.guardInFlight = run;
    try {
      await run;
    } finally {
      if (this.guardInFlight === run) this.guardInFlight = null;
    }
  }

  private async doGuard(): Promise<void> {
    const baseline = this.guardBaseline;
    if (!baseline || !this.guardClient || !this.image) return;

    const sourceToken = this.guardSourceToken;
    const checkToken = this.guardCheckToken;
    const metrics = await this.guardClient.check(this.uniformsValue, this.curveValue, GUARD_SIZE);
    if (sourceToken !== this.guardSourceToken || checkToken !== this.guardCheckToken || !metrics) return;

    const verdict = judge(baseline, metrics);
    if (verdict.ok) {
      if (this.guardNoteValue) {
        this.guardNoteValue = '';
        this.onChange?.();
      }
      return;
    }

    if (this.guardRetries >= GUARD_MAX_RETRIES || this.guardFactor <= 0.5) {
      this.guardNoteValue = `建议手动调整（${verdict.reason}）`;
      this.onChange?.();
      return;
    }

    this.guardRetries++;
    this.guardFactor *= verdict.factor;
    this.guardNoteValue = `已自动收敛（${verdict.reason}）`;
    this.applyStatsToParams();
    this.requestRender();
    this.onChange?.();
    this.scheduleGuard();
  }

  // ---------- 分析 ----------

  private async runAnalysis(): Promise<void> {
    const image = this.image;
    if (!image) return;
    const token = ++this.analysisToken;

    if (!this.analyzer) this.analyzer = new Analyzer();

    const scale = Math.min(1, 1024 / Math.max(image.width, image.height));
    let thumb: ImageBitmap;
    try {
      thumb = await createImageBitmap(image.bitmap, {
        resizeWidth: Math.max(32, Math.round(image.width * scale)),
        resizeHeight: Math.max(32, Math.round(image.height * scale)),
        resizeQuality: 'high',
      });
    } catch {
      return;
    }

    // FaceMesh 在主线程跑（tasks-vision 依赖 document），单次几十毫秒；
    // 拿到多边形后交给 Worker 栅格化，避免在 Worker 里加载第二套 WASM 运行时。
    let faces: FaceShape[] = [];
    try {
      faces = await detectFaces(thumb, this.faceOptions);
    } catch (err) {
      console.warn('[editor] 人脸检测失败:', err);
    }

    const polygons: FacePolygons[] = faces.map((f) => ({
      oval: f.oval.map(([x, y]) => [x, y] as [number, number]),
      eyeL: f.eyeL.map(([x, y]) => [x, y] as [number, number]),
      eyeR: f.eyeR.map(([x, y]) => [x, y] as [number, number]),
    }));

    let mask;
    try {
      mask = await this.analyzer.analyze(thumb, polygons);
    } catch (err) {
      console.warn('[editor] 分析失败:', err);
      return;
    }

    if (token !== this.analysisToken) return;
    this.facesValue = polygons;

    this.statsValue = {
      ...this.statsValue,
      regions: mask.regions,
      skinHue: mask.skinHue,
      skinSat: mask.skinSat,
      face: { count: mask.faceCount },
      maskQuality: mask.quality,
    };
    this.perfValue = { ...this.perfValue, analysisMs: mask.ms };
    this.setMask(mask.data, mask.width, mask.height);
    this.setEyes(mask.faceCount > 0 ? mask.eyeData : null, mask.width, mask.height);
    this.modulesValue = decideModules(this.statsValue, this.lockedValue, this.modulesValue);
    this.recompute();
    this.requestRender();
    this.syncGuardAssets();
    this.onChange?.();
  }

  /** 在原始分辨率的一块中心区域上估噪点 */
  private async estimateNoiseNative(bitmap: ImageBitmap): Promise<number> {
    const w = Math.max(32, Math.min(NOISE_CROP, bitmap.width));
    const h = Math.max(32, Math.min(NOISE_CROP, bitmap.height));
    const sx = Math.max(0, Math.round((bitmap.width - w) / 2));
    const sy = Math.max(0, Math.round((bitmap.height - h) / 2));

    try {
      const crop =
        w === bitmap.width && h === bitmap.height
          ? await createImageBitmap(bitmap)
          : await createImageBitmap(bitmap, sx, sy, w, h);
      const canvas = new OffscreenCanvas(w, h);
      const c2d = canvas.getContext('2d', { willReadFrequently: true });
      if (!c2d) {
        crop.close();
        return this.statsValue.noise.sigma;
      }
      c2d.drawImage(crop, 0, 0);
      crop.close();
      const data = c2d.getImageData(0, 0, w, h);
      return estimateNoise(data.data, w, h);
    } catch {
      return this.statsValue.noise.sigma;
    }
  }

  // ---------- 导出 ----------

  /** 导出：全分辨率、JPEG。位图与会话解耦，避免 transfer 破坏预览。 */
  async exportJpeg(quality = 0.93, signal?: AbortSignal): Promise<ExportResult> {
    const image = this.image;
    if (!image) return { ok: false, error: '尚未载入图片' };

    if (signal?.aborted) return { ok: false, error: '导出已取消' };
    await this.waitForAnalysis();
    if (signal?.aborted) return { ok: false, error: '导出已取消' };
    const started = performance.now();
    const srcW = image.bitmap.width;
    const srcH = image.bitmap.height;
    const exportScale = Math.min(
      1,
      this.renderer.maxTextureSize / srcW,
      this.renderer.maxTextureSize / srcH,
      Math.sqrt(MAX_EXPORT_PIXELS / (srcW * srcH)),
    );
    const outW = Math.max(1, Math.floor(srcW * exportScale));
    const outH = Math.max(1, Math.floor(srcH * exportScale));
    const bitmap = exportScale < 0.9999
      ? await createImageBitmap(image.bitmap, {
          resizeWidth: outW,
          resizeHeight: outH,
          resizeQuality: 'high',
        })
      : await createImageBitmap(image.bitmap);
    const mask = this.maskRef ? this.maskRef.data.slice() : null;
    const eyes = this.eyeRef ? this.eyeRef.data.slice() : null;

    const result = await exportJpeg({
      bitmap,
      width: outW,
      height: outH,
      uniforms: this.uniformsValue.slice(),
      curve: this.curveValue.slice(),
      mask,
      maskWidth: this.maskRef?.width ?? 1,
      maskHeight: this.maskRef?.height ?? 1,
      eyes,
      eyeWidth: this.eyeRef?.width ?? 1,
      eyeHeight: this.eyeRef?.height ?? 1,
      lut: this.lutRef ? this.lutRef.data.slice() : null,
      lutSize: this.lutRef?.size ?? 33,
      quality,
      signal,
    });

    if (result.ok && outW < srcW) result.downscaled = true;
    this.perfValue = { ...this.perfValue, exportMs: Math.round(performance.now() - started) };
    return result;
  }

  /**
   * 当前**渲染结果**的小样。
   * 学风格必须以"已调色后的画面"为起点，否则 LUT 会把万金油的效果再算一遍。
   */
  renderedThumbnail(size = 256): ImageData | null {
    const dims = this.renderer.size;
    if (!dims) return null;
    const w = Math.max(16, Math.round(size));
    const h = Math.max(16, Math.round((size * dims.height) / dims.width));
    const px = this.renderPixels(w, h);
    return new ImageData(new Uint8ClampedArray(px), w, h);
  }

  /** 供"从参考图学习"使用的当前图小样 */
  async thumbnailData(size = 256): Promise<ImageData | null> {
    if (!this.image) return null;
    return thumbnail(this.image.bitmap, size);
  }

  // ---------- 渲染 ----------

  requestRender(): void {
    this.needsRender = true;
    // 载图分析期间先不画；setImage 在最后统一 renderNow()，避免无 mask 的中间帧。
    if (this.renderFrozen) return;
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      if (this.needsRender) {
        this.needsRender = false;
        this.renderNow();
      }
    });
  }

  renderNow(): void {
    if (!this.image) return;
    this.view.syncSize();
    this.renderer.draw(this.uniformsValue, {
      framebuffer: null,
      width: this.view.width,
      height: this.view.height,
    });
  }

  /** 离屏渲染到指定尺寸，返回自上而下的 RGBA 像素 */
  renderPixels(
    width: number,
    height: number,
    params: Params = this.paramsValue,
    curve: Float32Array = this.curveValue,
  ): Uint8ClampedArray {
    return this.renderer.renderToBuffer(width, height, toUniforms(params), curve);
  }

  // ---------- 内部 ----------

  private applyStatsToParams(): void {
    const maxDim = this.image ? Math.max(this.image.width, this.image.height) : 1000;
    const base = resolveParams(
      this.statsValue,
      this.modulesValue,
      this.slidersValue,
      undefined,
      this.guardFactor,
      this.levelsValue,
    );
    this.paramsValue = { ...base, mipLevel: mipLevelFor(maxDim) };
    this.uniformsValue = toUniforms(this.paramsValue);
  }

  /** 用户驱动的变更：重置守门系数并安排一次自检 */
  private recompute(): void {
    this.guardCheckToken++;
    this.scheduleLevelHist();
    this.guardFactor = 1;
    this.guardRetries = 0;
    this.updateCurve();
    this.applyStatsToParams();
    this.scheduleGuard();
  }

  /**
   * 曲线只依赖"统计量 + 是否夜景"。夜景不把中灰拉到 0.5：
   * 实测银河图 p50 从 0.205 被拉到 0.5，整张提亮 67%，噪点和青蓝全出来了。
   */
  private updateCurve(): void {
    // 只对夜景收敛：实测把夜空 p50 从 0.205 拉到 0.5 会让噪点和青蓝一起爆
    const lift = this.modulesValue.night ? 0.45 : 1;
    // 高调图不能把 p50 硬拉到 0.5：architecture 的白墙/天空会被压成灰。
    // 保留原图较高的中间调，交给色阶做小幅整理。
    const highKey = isHighKey(this.statsValue);
    // 不再把 p50 硬拉到 0.5。原片曝光优先，曲线只做黑白场锚定；
    // 高调图同样保留原中间调，由白点/色阶做小幅整理。
    const baseMid = this.statsValue.luma.p50;
    const targetMid = Math.min(0.90, Math.max(0.15, baseMid));
    const highlightTarget = highKey ? 0.97 : 0.95;
    // 曲线作用在 EV 之后：锚点必须折算到同一坐标系；否则中灰会被曝光和曲线各对齐一次。
    const ev = 0.35 * Math.max(-1, Math.min(1, this.slidersValue.bright / 100))
      + (this.modulesValue.night ? 0.12 : 0);
    const key = `${lift.toFixed(3)}:${ev.toFixed(3)}:${targetMid.toFixed(3)}:${highlightTarget.toFixed(3)}`;
    if (key === this.curveKey) return;
    this.curveKey = key;
    this.curveValue = buildCurve(this.statsValue, ev, lift, targetMid, highlightTarget);
    this.renderer.setCurve(this.curveValue);
  }

  private fitCanvas(): void {
    const size = this.renderer.size;
    const stage = this.canvas.parentElement;
    if (!size || !stage) return;
    const rect = stage.getBoundingClientRect();
    const pad = 32;
    // fit 模式：缩到装得下，但不放大（避免小图糊成马赛克）
    const scale = Math.min(
      (rect.width - pad) / size.width,
      (rect.height - pad) / size.height,
      1,
    );
    this.canvas.style.width = `${Math.max(1, Math.round(size.width * scale))}px`;
    this.canvas.style.height = `${Math.max(1, Math.round(size.height * scale))}px`;
    this.view.syncSize();
  }

  private handleResize(): void {
    if (!this.image) return;
    if (this.zoom === 'actual') this.setZoom('actual');
    else this.fitCanvas();
    this.requestRender();
  }

  /** 视图缩放模式：fit = 适应窗口（不放大），actual = 1:1 像素 */
  private zoom: 'fit' | 'actual' = 'fit';

  setZoom(mode: 'fit' | 'actual'): void {
    this.zoom = mode;
    if (!this.image) return;
    if (mode === 'actual') {
      const size = this.renderer.size;
      if (!size) return;
      // 去掉 max-width/max-height，否则 1:1 仍会被容器夹住
      this.canvas.classList.add('zoom-actual');
      this.canvas.style.width = `${size.width}px`;
      this.canvas.style.height = `${size.height}px`;
      this.view.syncSize();
      this.requestRender();
      return;
    }
    this.canvas.classList.remove('zoom-actual');
    this.fitCanvas();
    this.requestRender();
  }

  get zoomMode(): 'fit' | 'actual' {
    return this.zoom;
  }
}