/**
 * 通透面板：默认全自动，只有一个强度滑杆。
 *
 * 设计取舍（v0.6）：
 *   · 影调/通道/色彩不再给按钮——由 Editor 按画面判断，面板只报告它做了什么；
 *   · 手动色阶收进「高级」，默认折叠：日常调色不需要看见把手；
 *   · 直方图保留两块：顶部一条只读"现状"（点一下展开高级），高级里是可拖的完整版。
 */

import {
  cloneLevels,
  defaultLevels,
  type BoostId,
  type Histograms,
  type Levels,
} from '../core/types';
import { channelMap, clipPercent, masterMap, predictHist, type LevelPlan } from '../core/levels';

const BOOSTS: { id: BoostId; label: string; color: string }[] = [
  { id: 'red', label: '红', color: '#ff6b6b' },
  { id: 'yellow', label: '黄', color: '#e8d16a' },
  { id: 'magenta', label: '品红', color: '#e07ad0' },
  { id: 'cyan', label: '青', color: '#5ec8c0' },
  { id: 'blue', label: '蓝', color: '#5d9bff' },
  { id: 'green', label: '绿', color: '#4ade80' },
];

const CH_COLOR = { r: '#ff6b6b', g: '#4ade80', b: '#60a5fa' } as const;
const CH_BASE = {
  r: 'rgba(255,96,96,0.26)',
  g: 'rgba(74,222,128,0.24)',
  b: 'rgba(96,165,250,0.26)',
} as const;

export interface LevelsCallbacks {
  onEdit(next: Levels): void;
  onAuto(): void;
  onStrength(value: number): void;
}

export interface LevelsHandle {
  sync(levels: Levels, plan: LevelPlan | null, hist: Histograms, loaded: boolean): void;
  redraw(): void;
}

function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);

export function mountLevels(host: HTMLElement, cb: LevelsCallbacks): LevelsHandle {
  host.textContent = '';

  let cur: Levels = defaultLevels();
  let plan: LevelPlan | null = null;
  let hist: Histograms = {
    y: new Uint32Array(256),
    r: new Uint32Array(256),
    g: new Uint32Array(256),
    b: new Uint32Array(256),
  };
  let loaded = false;
  let view: 'r' | 'g' | 'b' = 'r';

  // ---------- 自动区 ----------

  const auto = make('section', 'lv-auto');
  const head = make('div', 'lv-head');
  head.append(make('h2', 'panel-title', '通透 · 自动'));
  const btnAuto = make('button', 'btn small', '重算');
  btnAuto.type = 'button';
  btnAuto.title = '按当前画面重新计算（快捷键 A）';
  head.append(btnAuto);

  const strengthRow = make('div', 'lv-strength');
  const strength = make('input');
  strength.type = 'range';
  strength.min = '0';
  strength.max = '100';
  strength.step = '1';
  strength.value = '55';
  strength.setAttribute('aria-label', '自动通透强度');
  const strengthVal = make('span', 'lv-strength-val');
  strengthVal.append(make('span', 'num', '55'), make('small', 'pct', '%'));
  strengthRow.append(strength, strengthVal);

  const miniWrap = make('div', 'lv-hist');
  miniWrap.title = '点开高级，手动拖黑场/白场';
  const miniCanvas = make('canvas');
  miniWrap.append(miniCanvas);

  const status = make('p', 'lv-status', '');

  auto.append(head, strengthRow, miniWrap, status);

  // ---------- 高级 ----------

  const adv = make('details', 'fold lv-advanced');
  const advSum = make('summary');
  advSum.append(make('span', 'panel-title', '高级 · 直方图与色阶'), make('span', 'fold-hint', '手动'));

  function histBlock(cls: string): {
    wrap: HTMLDivElement;
    canvas: HTMLCanvasElement;
    lo: HTMLDivElement;
    hi: HTMLDivElement;
  } {
    const wrap = make('div', `hist-wrap ${cls}`);
    const canvas = make('canvas');
    const lo = make('div', 'hk lo');
    const hi = make('div', 'hk hi');
    for (const [h, label] of [
      [lo, '黑场'],
      [hi, '白场'],
    ] as const) {
      h.tabIndex = 0;
      h.setAttribute('role', 'slider');
      h.setAttribute('aria-label', label);
      h.setAttribute('aria-valuemin', '0');
      h.setAttribute('aria-valuemax', '255');
    }
    wrap.append(canvas, lo, hi);
    return { wrap, canvas, lo, hi };
  }

  const master = histBlock('main');

  const masterRead = make('div', 'lv-read');
  const mLo = make('b', '', '0');
  const mHi = make('b', '', '255');
  const mClip = make('span', 'lv-clip', '暗切 0.0% · 亮切 0.0%');
  masterRead.append(make('span', 'k', '黑'), mLo, make('span', 'k', '白'), mHi, mClip);

  const tabs = make('div', 'lv-tabs');
  const tabButtons = new Map<'r' | 'g' | 'b', HTMLButtonElement>();
  for (const [k, label] of [
    ['r', '红'],
    ['g', '绿'],
    ['b', '蓝'],
  ] as const) {
    const b = make('button', 'lv-tab', label);
    b.type = 'button';
    b.dataset.ch = k;
    b.prepend(make('i', `dt ${k}`));
    tabs.append(b);
    tabButtons.set(k, b);
  }

  const chan = histBlock('sm');

  const chanRead = make('div', 'lv-read');
  const cLo = make('b', '', '0');
  const cHi = make('b', '', '255');
  const cClip = make('span', 'lv-clip', '暗切 0.0% · 亮切 0.0%');
  chanRead.append(make('span', 'k', '黑'), cLo, make('span', 'k', '白'), cHi, cClip);

  function sliderRow(
    label: string,
    min: number,
    max: number,
    value: number,
    onInput: (v: number) => void,
    fmt: (v: number) => string = (v) => String(v),
    dbl = value,
  ): { row: HTMLLabelElement; input: HTMLInputElement; val: HTMLElement } {
    const row = make('label', 'lv-row');
    row.append(make('span', 'nm', label));
    const input = make('input');
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.step = '1';
    input.value = String(value);
    input.setAttribute('aria-label', label);
    const val = make('b', '', fmt(value));
    input.addEventListener('input', () => {
      const v = Number(input.value);
      val.textContent = fmt(v);
      onInput(v);
    });
    // 双击回到默认（现代修图软件的通用手势）
    input.addEventListener('dblclick', () => {
      input.value = String(dbl);
      val.textContent = fmt(dbl);
      onInput(dbl);
    });
    row.append(input, val);
    return { row, input, val };
  }

  const gamma = sliderRow(
    '中间调',
    30,
    300,
    100,
    (v) => {
      cur = { ...cur, gamma: v / 100 };
      cb.onEdit(cloneLevels(cur));
    },
    (v) => (v / 100).toFixed(2),
    100,
  );

  const micro = sliderRow('微对比', 0, 100, 0, (v) => {
    cur = { ...cur, micro: v };
    cb.onEdit(cloneLevels(cur));
  });

  const sat = sliderRow(
    '饱和',
    -100,
    100,
    0,
    (v) => {
      cur = { ...cur, sat: v };
      cb.onEdit(cloneLevels(cur));
    },
    (v) => (v > 0 ? `+${v}` : String(v)),
    0,
  );

  const boostWrap = make('div', 'lv-boost');
  const boostRows = new Map<BoostId, { input: HTMLInputElement; val: HTMLElement }>();
  for (const b of BOOSTS) {
    const row = make('label', 'lv-boost-row');
    const nm = make('span', 'nm');
    const dot = make('i');
    dot.style.background = b.color;
    nm.append(dot, document.createTextNode(b.label));
    const input = make('input');
    input.type = 'range';
    input.min = '-100';
    input.max = '100';
    input.step = '1';
    input.value = '0';
    input.setAttribute('aria-label', `${b.label}通道加色`);
    const val = make('b', '', '0');
    input.addEventListener('input', () => {
      const v = Number(input.value);
      val.textContent = v > 0 ? `+${v}` : String(v);
      cur = { ...cur, boost: { ...cur.boost, [b.id]: v } };
      cb.onEdit(cloneLevels(cur));
    });
    input.addEventListener('dblclick', () => {
      input.value = '0';
      val.textContent = '0';
      cur = { ...cur, boost: { ...cur.boost, [b.id]: 0 } };
      cb.onEdit(cloneLevels(cur));
    });
    row.append(nm, input, val);
    boostWrap.append(row);
    boostRows.set(b.id, { input, val });
  }

  adv.append(advSum, master.wrap, masterRead, tabs, chan.wrap, chanRead);
  const advHr = make('div', 'lv-sep');
  adv.append(advHr, gamma.row, micro.row, sat.row, boostWrap);

  host.append(auto, adv);

  // ---------- 绘制 ----------

  function drawHist(
    canvas: HTMLCanvasElement,
    src: Uint32Array,
    res: Uint32Array | null,
    baseColor: string,
    lineColor: string,
    marks: number[] | null,
    height: number,
  ): void {
    if (!canvas.isConnected) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = canvas.clientWidth || 260;
    const h = canvas.clientHeight || height;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    ctx.lineWidth = 1;
    for (let k = 1; k < 4; k++) {
      const gx = Math.round((w * k) / 4) + 0.5;
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, h);
      ctx.stroke();
    }

    const bins: number[] = [];
    for (let i = 1; i < 255; i++) bins.push(src[i]);
    bins.sort((a, b) => a - b);
    const q = bins[Math.floor(bins.length * 0.985)] || 1;
    const norm = (v: number): number => Math.pow(Math.min(1, v / q), 0.72);

    const bw = w / 256;
    ctx.fillStyle = baseColor;
    for (let i = 0; i < 256; i++) {
      const vh = norm(src[i]) * (h - 2);
      if (vh <= 0) continue;
      ctx.fillRect(i * bw, h - vh, Math.max(1, bw + 0.7), vh);
    }

    if (res) {
      ctx.beginPath();
      for (let i = 0; i < 256; i++) {
        const x = (i + 0.5) * bw;
        const y = h - norm(res[i]) * (h - 2);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = lineColor;
      ctx.lineWidth = 1.6;
      ctx.lineJoin = 'round';
      ctx.stroke();
    }

    if (marks && marks.length) {
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = 'rgba(232,173,99,0.55)';
      ctx.lineWidth = 1;
      for (const m of marks) {
        const mx = Math.round((m / 255) * w) + 0.5;
        ctx.beginPath();
        ctx.moveTo(mx, 0);
        ctx.lineTo(mx, h);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }
  }

  function paintHandles(): void {
    master.lo.style.left = `${(cur.lo / 255) * 100}%`;
    master.hi.style.left = `${(cur.hi / 255) * 100}%`;
    master.lo.setAttribute('aria-valuenow', String(Math.round(cur.lo)));
    master.hi.setAttribute('aria-valuenow', String(Math.round(cur.hi)));
    const c = cur.ch[view];
    chan.lo.style.left = `${(c.lo / 255) * 100}%`;
    chan.hi.style.left = `${(c.hi / 255) * 100}%`;
    chan.lo.setAttribute('aria-valuenow', String(Math.round(c.lo)));
    chan.hi.setAttribute('aria-valuenow', String(Math.round(c.hi)));
  }

  function paintStatus(): void {
    if (!loaded) {
      status.textContent = '打开一张照片后自动计算。';
      status.dataset.level = '';
      return;
    }
    const parts: string[] = [];
    if (cur.auto.tone) parts.push('影调');
    if (cur.auto.chan) parts.push('通道');
    if (cur.auto.color) parts.push('色彩');
    const m = clipPercent(hist.y, cur.lo, cur.hi);
    const worst = Math.max(m[0], m[1]);
    const clipText = `裁切 ${worst.toFixed(1)}%`;
    let text = cur.strength === 0 ? '强度 0：关闭自动通透' : `已自动：${parts.join(' · ') || '保持原样'}`;
    if (cur.strength > 0) text += ` · ${clipText}`;
    status.textContent = text;
    status.dataset.level = worst > 1.2 ? 'warn' : worst > 0.15 ? 'ok' : '';
  }

  function paintReadouts(): void {
    mLo.textContent = String(Math.round(cur.lo));
    mHi.textContent = String(Math.round(cur.hi));
    const m = clipPercent(hist.y, cur.lo, cur.hi);
    mClip.textContent = `暗切 ${m[0].toFixed(1)}% · 亮切 ${m[1].toFixed(1)}%`;
    mClip.classList.toggle('warn', m[0] > 0.6 || m[1] > 0.6);

    const c = cur.ch[view];
    cLo.textContent = String(Math.round(c.lo));
    cHi.textContent = String(Math.round(c.hi));
    const cc = clipPercent(hist[view], c.lo, c.hi);
    cClip.textContent = `暗切 ${cc[0].toFixed(1)}% · 亮切 ${cc[1].toFixed(1)}%`;
    cClip.classList.toggle('warn', cc[0] > 0.6 || cc[1] > 0.6);
  }

  let raf = 0;
  function draw(): void {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      paintHandles();
      paintStatus();
      if (!loaded) return;
      paintReadouts();
      drawHist(
        miniCanvas,
        hist.y,
        predictHist(hist.y, masterMap(cur)),
        'rgba(156,165,180,0.34)',
        '#e8ad63',
        null,
        54,
      );
      if (!adv.open) return;
      const marks = plan && cur.auto.tone ? [plan.y[0], plan.y[1]] : null;
      drawHist(
        master.canvas,
        hist.y,
        predictHist(hist.y, masterMap(cur)),
        'rgba(156,165,180,0.40)',
        '#e8ad63',
        marks,
        78,
      );
      const cMarks = plan && cur.auto.chan ? plan[view] : null;
      drawHist(
        chan.canvas,
        hist[view],
        predictHist(hist[view], channelMap(cur, view)),
        CH_BASE[view],
        CH_COLOR[view],
        cMarks,
        64,
      );
    });
  }

  // ---------- 双把手 ----------

  function bindDual(
    block: { wrap: HTMLDivElement; lo: HTMLDivElement; hi: HTMLDivElement },
    get: () => { lo: number; hi: number },
    set: (lo: number, hi: number) => void,
  ): void {
    let drag: 'lo' | 'hi' | null = null;
    const pick = (clientX: number): number => {
      const rect = block.wrap.getBoundingClientRect();
      return clamp(Math.round(((clientX - rect.left) / Math.max(1, rect.width)) * 255), 0, 255);
    };
    const commit = (which: 'lo' | 'hi', v: number): void => {
      const r = get();
      if (which === 'lo') set(clamp(v, 0, r.hi - 2), r.hi);
      else set(r.lo, clamp(v, r.lo + 2, 255));
      draw();
    };

    block.wrap.addEventListener('pointerdown', (e) => {
      if (!loaded) return;
      const t = e.target as HTMLElement;
      let which: 'lo' | 'hi';
      if (t.classList.contains('hk')) which = t.classList.contains('lo') ? 'lo' : 'hi';
      else {
        const v = pick(e.clientX);
        const r = get();
        which = Math.abs(v - r.lo) <= Math.abs(v - r.hi) ? 'lo' : 'hi';
      }
      drag = which;
      try {
        block.wrap.setPointerCapture(e.pointerId);
      } catch {
        /* 捕获失败不致命 */
      }
      commit(which, pick(e.clientX));
      e.preventDefault();
    });
    block.wrap.addEventListener('pointermove', (e) => {
      if (drag) commit(drag, pick(e.clientX));
    });
    const end = (): void => {
      drag = null;
    };
    block.wrap.addEventListener('pointerup', end);
    block.wrap.addEventListener('pointercancel', end);

    for (const [el, which] of [
      [block.lo, 'lo'],
      [block.hi, 'hi'],
    ] as const) {
      el.addEventListener('keydown', (e) => {
        const step = e.shiftKey ? 10 : 1;
        let d: number;
        if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') d = -step;
        else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') d = step;
        else return;
        e.preventDefault();
        const r = get();
        commit(which, (which === 'lo' ? r.lo : r.hi) + d);
      });
    }
  }

  bindDual(
    master,
    () => ({ lo: cur.lo, hi: cur.hi }),
    (lo, hi) => {
      cur = { ...cur, lo, hi };
      cb.onEdit(cloneLevels(cur));
    },
  );

  bindDual(
    chan,
    () => cur.ch[view],
    (lo, hi) => {
      cur = { ...cur, ch: { ...cur.ch, [view]: { lo, hi } } };
      cb.onEdit(cloneLevels(cur));
    },
  );

  // ---------- 交互 ----------

  btnAuto.addEventListener('click', () => cb.onAuto());
  miniWrap.addEventListener('click', () => {
    adv.open = true;
    draw();
  });
  strength.addEventListener('input', () => {
    const v = Number(strength.value);
    (strengthVal.firstElementChild as HTMLElement).textContent = String(v);
    cb.onStrength(v);
  });

  tabs.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('.lv-tab') as HTMLButtonElement | null;
    const key = b?.dataset.ch as 'r' | 'g' | 'b' | undefined;
    if (!key) return;
    view = key;
    for (const [k, btn] of tabButtons) btn.classList.toggle('on', k === key);
    draw();
  });

  adv.addEventListener('toggle', () => draw());

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => draw());
    ro.observe(auto);
    ro.observe(adv);
  } else {
    window.addEventListener('resize', () => draw());
  }

  tabButtons.get('r')?.classList.add('on');

  return {
    sync(next: Levels, nextPlan: LevelPlan | null, nextHist: Histograms, isLoaded: boolean): void {
      cur = cloneLevels(next);
      plan = nextPlan;
      hist = nextHist;
      loaded = isLoaded;

      strength.value = String(cur.strength);
      (strengthVal.firstElementChild as HTMLElement).textContent = String(cur.strength);
      gamma.input.value = String(Math.round(cur.gamma * 100));
      gamma.val.textContent = cur.gamma.toFixed(2);
      micro.input.value = String(Math.round(cur.micro));
      micro.val.textContent = String(Math.round(cur.micro));
      sat.input.value = String(Math.round(cur.sat));
      sat.val.textContent = cur.sat > 0 ? `+${Math.round(cur.sat)}` : String(Math.round(cur.sat));
      for (const b of BOOSTS) {
        const v = Math.round(cur.boost[b.id]);
        const row = boostRows.get(b.id);
        if (!row) continue;
        row.input.value = String(v);
        row.val.textContent = v > 0 ? `+${v}` : String(v);
      }
      host.classList.toggle('lv-empty', !isLoaded);
      draw();
    },
    redraw(): void {
      draw();
    },
  };
}