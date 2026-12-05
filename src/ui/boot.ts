import {
  BOOT_CHECKS,
  type BootProgress,
  type BootReport,
  type BootCheckResult,
} from '../core/bootCheck';

const CIRCUMFERENCE = 326.73; // r = 52

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function must<T extends Element>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`启动页缺少元素 #${id}`);
  return el as unknown as T;
}

export interface BootUI {
  update(p: BootProgress): void;
  success(r: BootReport): Promise<void>;
  fail(r: BootReport): void;
}

function short(text: string, max = 72): string {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function mountBootUI(): BootUI {
  const root = must<HTMLDivElement>('boot');
  const list = must<HTMLUListElement>('boot-checks');
  const title = must<HTMLHeadingElement>('boot-title');
  const sub = must<HTMLParagraphElement>('boot-sub');
  const pct = must<HTMLDivElement>('boot-pct');
  const ring = must<SVGCircleElement>('boot-ring-fill');
  const gpuLine = must<HTMLDivElement>('boot-gpu');
  const actions = must<HTMLDivElement>('boot-actions');
  const detail = must<HTMLPreElement>('boot-detail');
  const retry = must<HTMLButtonElement>('boot-retry');
  const enter = must<HTMLButtonElement>('boot-enter');
  const detailBtn = must<HTMLButtonElement>('boot-detail-btn');

  const rows = new Map<string, HTMLLIElement>();
  for (const meta of BOOT_CHECKS) {
    const li = document.createElement('li');
    li.className = 'boot-check pending';
    li.dataset.id = meta.id;

    const ico = document.createElement('span');
    ico.className = 'boot-ico';
    ico.setAttribute('aria-hidden', 'true');

    const label = document.createElement('span');
    label.className = 'boot-label';
    label.textContent = meta.label;

    const msg = document.createElement('span');
    msg.className = 'boot-msg';
    msg.textContent = '等待';

    li.append(ico, label, msg);
    list.append(li);
    rows.set(meta.id, li);
  }

  const setRow = (r: BootCheckResult): void => {
    const li = rows.get(r.id);
    if (!li) return;
    li.classList.remove('pending', 'pass', 'warn', 'fail');
    li.classList.add(r.status);
    li.dataset.status = r.status;
    const msg = li.querySelector<HTMLElement>('.boot-msg');
    if (msg) msg.textContent = r.status === 'pass' ? '通过' : short(r.message, 46);
    li.title = `${r.label}：${r.message}${r.detail ? `\n${r.detail}` : ''}`;
  };

  const setGpu = (report: BootReport): void => {
    if (!report.gpu) {
      gpuLine.textContent = 'GPU · 未能读取显卡信息';
      return;
    }
    const g = report.gpu;
    gpuLine.textContent = [
      'GPU',
      g.renderer || g.vendor || '未知',
      `${g.maxTexture}px 纹理`,
      g.software ? '软件渲染' : '硬件渲染',
    ].join(' · ');
    gpuLine.title = `${g.vendor} | ${g.renderer} | ${g.version}`;
  };

  const paintPercent = (percent: number): void => {
    const p = Math.max(0, Math.min(100, percent));
    pct.innerHTML = `${p}<span>%</span>`;
    ring.style.strokeDasharray = String(CIRCUMFERENCE);
    ring.style.strokeDashoffset = String(CIRCUMFERENCE * (1 - p / 100));
  };

  retry.addEventListener('click', () => location.reload());
  detailBtn.addEventListener('click', () => {
    detail.hidden = !detail.hidden;
    detailBtn.textContent = detail.hidden ? '查看详情' : '收起详情';
  });

  return {
    update(p: BootProgress): void {
      paintPercent(p.percent);
      for (const r of p.results) setRow(r);
      const current = p.results[p.results.length - 1];
      if (current) {
        if (current.status === 'fail') {
          title.textContent = '发现需要处理的问题';
          sub.textContent = short(current.message, 64);
        } else if (current.id === 'webgl2' && p.gpu) {
          title.textContent = p.gpu.software ? '显卡可用（软件渲染）' : '显卡已响应';
          sub.textContent = p.gpu.software
            ? '没有检测到硬件 GPU，将用 CPU 执行 WebGL2，速度会慢一些。'
            : '正在检查着色器与纹理管线…';
        } else {
          title.textContent = `正在检查 · ${current.label}`;
          sub.textContent = '全部在本机完成，不会上传任何图片。';
        }
      }
      if (p.gpu) {
        gpuLine.textContent = [
          'GPU',
          p.gpu.renderer || p.gpu.vendor || '未知',
          `${p.gpu.maxTexture}px`,
          p.gpu.software ? '软件渲染' : '硬件渲染',
        ].join(' · ');
      }
      root.setAttribute('aria-busy', p.completed < p.total ? 'true' : 'false');
    },

    async success(r: BootReport): Promise<void> {
      for (const x of r.results) setRow(x);
      setGpu(r);
      paintPercent(100);
      root.classList.add('is-ok');
      title.textContent = '一切就绪';
      sub.textContent = r.durationMs
        ? `自检完成 · ${(r.durationMs / 1000).toFixed(2)} 秒`
        : '自检完成';
      root.setAttribute('aria-busy', 'false');
      actions.hidden = false;
      enter.hidden = false;
      retry.hidden = true;
      detailBtn.hidden = true;
      enter.focus({ preventScroll: true });

      // 不再自动跳转：用户明确点“进入编辑器”后才创建应用。
      await new Promise<void>((resolve) => {
        enter.addEventListener('click', () => resolve(), { once: true });
      });

      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      root.classList.add('is-leaving');
      await sleep(reduced ? 60 : 260);
      root.hidden = true;
      document.body.classList.remove('booting');
    },

    fail(r: BootReport): void {
      for (const x of r.results) setRow(x);
      setGpu(r);
      paintPercent(100);
      root.classList.add('is-fail');
      title.textContent = '这台机器还差一点';
      const first = r.results.find((x) => x.critical && x.status === 'fail') ?? r.results.find((x) => x.status === 'fail');
      sub.textContent = first
        ? short(first.message, 76)
        : '有检查未通过，请重试或查看详情。';
      gpuLine.textContent = first
        ? `${first.label}：${first.message}`
        : 'GPU 信息未能读取';
      detail.textContent = r.results
        .map((x) => `[${x.status.toUpperCase()}] ${x.label}\n  ${x.message}${x.detail ? `\n  ${x.detail}` : ''}`)
        .join('\n\n');
      detail.hidden = true;
      actions.hidden = false;
      enter.hidden = true;
      retry.hidden = false;
      detailBtn.hidden = false;
      detailBtn.textContent = '查看详情';
      root.setAttribute('aria-busy', 'false');
      retry.focus({ preventScroll: true });
    },
  };
}