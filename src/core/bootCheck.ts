/**
 * 启动自检：在进入编辑器前，用一个短生命周期 WebGL2 上下文把
 * “这台机器到底能不能跑”检查一遍。
 *
 * 设计约束：
 *   · 总预算 5s，任何一项都不能把页面卡死；
 *   · 不依赖 Renderer / Editor，避免“用坏掉的渲染器验证渲染器”；
 *   · 只读检查，不加载 MODNet / FaceMesh 大模型（用 HEAD 探资源）；
 *   · 软件渲染（SwiftShader / llvmpipe）不算失败，只降级为 warn；
 *   · 失败项必须给出用户能行动的原因。
 */

export type BootStatus = 'pass' | 'warn' | 'fail';

export interface BootCheckResult {
  id: string;
  label: string;
  status: BootStatus;
  message: string;
  critical: boolean;
  detail?: string;
}

export interface GpuInfo {
  vendor: string;
  renderer: string;
  version: string;
  maxTexture: number;
  max3d: number;
  software: boolean;
}

export interface BootProgress {
  completed: number;
  total: number;
  percent: number;
  results: BootCheckResult[];
  gpu?: GpuInfo;
}

export interface BootReport {
  ok: boolean;
  durationMs: number;
  results: BootCheckResult[];
  gpu: GpuInfo | null;
}

export interface BootCheckMeta {
  id: string;
  label: string;
}

/** UI 在检查开始前就按这个顺序画骨架，检查结果按 id 回填 */
export const BOOT_CHECKS: readonly BootCheckMeta[] = [
  { id: 'protocol', label: '运行环境' },
  { id: 'webgl2', label: 'WebGL2 显卡接口' },
  { id: 'shader', label: '着色器编译' },
  { id: 'draw', label: '实际绘制与读回' },
  { id: 'texture', label: '纹理 / 帧缓冲' },
  { id: 'offscreen', label: '离屏画布' },
  { id: 'bitmap', label: '图片解码' },
  { id: 'worker', label: '后台线程' },
  { id: 'wasm', label: 'WebAssembly' },
  { id: 'storage', label: '本地存储' },
  { id: 'assets', label: '模型资源' },
];

const TOTAL = BOOT_CHECKS.length;
const DEADLINE_MS = 4800;
const CHECK_TIMEOUT_MS = 1400;

type Outcome = Pick<BootCheckResult, 'status' | 'message' | 'detail'>;

function timeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label}超时`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function drain(gl: WebGL2RenderingContext): number {
  let e = gl.getError();
  while (e !== gl.NO_ERROR) {
    const next = gl.getError();
    if (next === gl.NO_ERROR) break;
    e = next;
  }
  return e;
}

function compile(
  gl: WebGL2RenderingContext,
  type: number,
  src: string,
): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('createShader 失败');
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) ?? '(无日志)';
    gl.deleteShader(sh);
    throw new Error(`编译失败：${log.slice(0, 240)}`);
  }
  return sh;
}

function link(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compile(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fsSrc);
  const p = gl.createProgram();
  if (!p) throw new Error('createProgram 失败');
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(p) ?? '(无日志)';
    gl.deleteProgram(p);
    throw new Error(`链接失败：${log.slice(0, 240)}`);
  }
  return p;
}

function isSoftware(renderer: string): boolean {
  return /swiftshader|llvmpipe|softpipe|software|angle.*swiftshader/i.test(renderer);
}

/**
 * 执行全部启动检查。不会抛出：任何异常都转成失败项。
 */
export async function runBootChecks(
  onProgress?: (p: BootProgress) => void,
): Promise<BootReport> {
  const started = performance.now();
  const deadline = started + DEADLINE_MS;
  const results: BootCheckResult[] = [];
  let gpu: GpuInfo | undefined;

  let gl: WebGL2RenderingContext | null = null;
  let probeCanvas: HTMLCanvasElement | null = null;
  let program: WebGLProgram | null = null;
  let vao: WebGLVertexArrayObject | null = null;

  const emit = (r: BootCheckResult): void => {
    results.push(r);
    onProgress?.({
      completed: results.length,
      total: TOTAL,
      percent: Math.round((results.length / TOTAL) * 100),
      results: [...results],
      gpu,
    });
  };

  const fail = (id: string, message: string, critical: boolean, detail?: string): void => {
    const meta = BOOT_CHECKS.find((x) => x.id === id);
    emit({
      id,
      label: meta?.label ?? id,
      status: 'fail',
      message,
      critical,
      detail,
    });
  };

  const run = async (
    id: string,
    critical: boolean,
    fn: () => Promise<Outcome> | Outcome,
  ): Promise<void> => {
    if (performance.now() >= deadline) {
      fail(id, '总检查超过 5 秒，请检查浏览器是否被扩展/策略卡住', critical);
      return;
    }
    const t0 = performance.now();
    try {
      const out = await timeout(Promise.resolve().then(fn), CHECK_TIMEOUT_MS, id);
      const meta = BOOT_CHECKS.find((x) => x.id === id);
      const ms = Math.round(performance.now() - t0);
      emit({
        id,
        label: meta?.label ?? id,
        status: out.status,
        message: out.message,
        critical,
        detail: `${out.detail ? `${out.detail} · ` : ''}${ms}ms`,
      });
    } catch (err) {
      fail(id, errText(err), critical, `${Math.round(performance.now() - t0)}ms`);
    }
  };

  // 1) 运行环境 / 协议
  await run('protocol', true, () => {
    if (location.protocol === 'file:') {
      return {
        status: 'fail',
        message: '请用本地 HTTP 服务打开，不要直接双击 index.html',
        detail: 'file:// 下 Worker / 模型 fetch 会被 CORS 拦截。',
      };
    }
    if (!window.isSecureContext) {
      return {
        status: 'warn',
        message: '非安全上下文：功能可用，但部分浏览器限制更严',
        detail: `isSecureContext=false, origin=${location.origin}`,
      };
    }
    const cores = navigator.hardwareConcurrency || 0;
    const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    return {
      status: 'pass',
      message: `协议正常${cores ? ` · ${cores} 核` : ''}${mem ? ` · ${mem}GB 内存` : ''}`,
    };
  });

  // 2) WebGL2 上下文 + GPU 信息
  await run('webgl2', true, () => {
    probeCanvas = document.createElement('canvas');
    probeCanvas.width = 16;
    probeCanvas.height = 16;
    gl = probeCanvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
      // 自检用 default：不要为了探测强行唤醒独显，核显/软渲染也应正常通过
      powerPreference: 'default',
    });
    if (!gl) {
      return { status: 'fail', message: '无法创建 WebGL2 上下文（显卡/驱动/浏览器被禁用）' };
    }
    const info = gl.getExtension('WEBGL_debug_renderer_info') as
      | { UNMASKED_VENDOR_WEBGL: number; UNMASKED_RENDERER_WEBGL: number }
      | null;
    const vendor = String(info ? gl.getParameter(info.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR));
    const renderer = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    const version = String(gl.getParameter(gl.VERSION));
    const maxTexture = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE));
    const max3d = Number(gl.getParameter(gl.MAX_3D_TEXTURE_SIZE));
    const software = isSoftware(`${vendor} ${renderer}`);
    gpu = { vendor, renderer, version, maxTexture, max3d, software };
    return {
      status: software ? 'warn' : 'pass',
      message: software
        ? `软件渲染 · ${renderer} · 纹理上限 ${maxTexture}px（可用，但较慢）`
        : `${renderer || 'WebGL2'} · 纹理上限 ${maxTexture}px`,
      detail: `${vendor} | ${renderer} | ${version}`,
    };
  });

  // 3) 着色器编译
  const vs = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;
  const fs = `#version 300 es
precision highp float;
out vec4 outColor;
void main() { outColor = vec4(0.25, 0.5, 0.75, 1.0); }`;

  await run('shader', true, () => {
    if (!gl) return { status: 'fail', message: '依赖 WebGL2，已跳过' };
    program = link(gl, vs, fs);
    vao = gl.createVertexArray();
    if (!vao) throw new Error('createVertexArray 失败');
    return { status: 'pass', message: '编译与链接通过' };
  });

  // 4) 实际绘制 + readPixels
  await run('draw', true, () => {
    if (!gl || !program || !vao) return { status: 'fail', message: '依赖着色器，已跳过' };
    probeCanvas!.width = 8;
    probeCanvas!.height = 8;
    gl.viewport(0, 0, 8, 8);
    gl.disable(gl.DITHER);
    gl.useProgram(program);
    gl.bindVertexArray(vao);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const px = new Uint8Array(4);
    gl.readPixels(4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const err = gl.getError();
    if (err !== gl.NO_ERROR) {
      throw new Error(`draw/readPixels 后 gl.getError=0x${err.toString(16)}`);
    }
    const want = [64, 128, 191];
    const delta = Math.max(...want.map((v, i) => Math.abs(px[i] - v)));
    if (delta > 4) {
      throw new Error(`读回颜色异常：${px[0]},${px[1]},${px[2]}（期望 64,128,191）`);
    }
    return {
      status: 'pass',
      message: `读回一致 · ${px[0]},${px[1]},${px[2]}`,
      detail: `delta=${delta}`,
    };
  });

  // 5) 纹理 / 3D LUT / 帧缓冲
  await run('texture', true, () => {
    if (!gl) return { status: 'fail', message: '依赖 WebGL2，已跳过' };
    drain(gl);
    const maxTexture = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE));
    const max3d = Number(gl.getParameter(gl.MAX_3D_TEXTURE_SIZE));
    if (maxTexture < 4096) {
      return { status: 'fail', message: `纹理上限只有 ${maxTexture}px，无法处理常见照片` };
    }

    const tex = gl.createTexture();
    if (!tex) throw new Error('createTexture 失败');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texImage2D(
      gl.TEXTURE_2D, 0, gl.RGBA8, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array(4 * 4 * 4).fill(128),
    );
    gl.generateMipmap(gl.TEXTURE_2D);
    let e = gl.getError();
    if (e !== gl.NO_ERROR) throw new Error(`RGBA8/mipmap 失败 0x${e.toString(16)}`);

    const curve = gl.createTexture();
    if (!curve) throw new Error('createTexture(curve) 失败');
    gl.bindTexture(gl.TEXTURE_2D, curve);
    gl.texImage2D(
      gl.TEXTURE_2D, 0, gl.RGBA16F, 256, 1, 0, gl.RGBA, gl.FLOAT,
      new Float32Array(256 * 4),
    );
    e = gl.getError();
    if (e !== gl.NO_ERROR) throw new Error(`RGBA16F 曲线纹理失败 0x${e.toString(16)}`);

    if (max3d < 33) {
      return { status: 'fail', message: `3D 纹理上限只有 ${max3d}，无法使用 33³ LUT` };
    }
    const lut = gl.createTexture();
    if (!lut) throw new Error('createTexture(lut) 失败');
    gl.bindTexture(gl.TEXTURE_3D, lut);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 33, 33, 33, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    e = gl.getError();
    if (e !== gl.NO_ERROR) throw new Error(`33³ 3D 纹理失败 0x${e.toString(16)}`);

    const fb = gl.createFramebuffer();
    const fbTex = gl.createTexture();
    if (!fb || !fbTex) throw new Error('createFramebuffer/Texture 失败');
    gl.bindTexture(gl.TEXTURE_2D, fbTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 16, 16, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fbTex, 0);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!complete) throw new Error('离屏帧缓冲不完整');

    gl.deleteFramebuffer(fb);
    gl.deleteTexture(fbTex);
    gl.deleteTexture(lut);
    gl.deleteTexture(curve);
    gl.deleteTexture(tex);
    return {
      status: maxTexture < 8192 ? 'warn' : 'pass',
      message: `纹理 ${maxTexture}px · 3D ${max3d}px${maxTexture < 8192 ? ' · 大图预览可能受限' : ''}`,
      detail: `RGBA8/mipmap, RGBA16F, 33³ LUT, FBO 全部通过`,
    };
  });

  // 6) OffscreenCanvas
  await run('offscreen', true, async () => {
    if (typeof OffscreenCanvas === 'undefined') {
      return { status: 'fail', message: '缺少 OffscreenCanvas，分析/导出无法运行' };
    }
    const c = new OffscreenCanvas(8, 8);
    const ctx = c.getContext('2d');
    if (!ctx) return { status: 'fail', message: 'OffscreenCanvas 2D 上下文不可用' };
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(0, 0, 8, 8);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    if (d[0] < 250) throw new Error('OffscreenCanvas 读回异常');
    if (typeof c.convertToBlob !== 'function') {
      return { status: 'fail', message: 'OffscreenCanvas 缺少 convertToBlob，无法导出' };
    }
    // 不在这里做 PNG 编码（软渲染下首次编码可能 >2s，会吃掉 5s 预算）；
    // convertToBlob 只检查存在性，真正的编码在导出 Worker 里做。
    return { status: 'pass', message: '2D / 读回 / convertToBlob 可用' };
  });

  // 7) ImageBitmap / 图片解码
  await run('bitmap', true, async () => {
    if (typeof createImageBitmap !== 'function') {
      return { status: 'fail', message: '缺少 createImageBitmap，无法载入图片' };
    }
    // 用一张内置 1×1 PNG 测解码；不要用 canvas.toBlob（软渲染下首次编码可达 3s）
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQWm0CAAHEAPIzASZ9AAAAAElFTkSuQmCC';
    const bin = atob(pngB64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: 'image/png' });
    const bmp = await timeout(createImageBitmap(blob), CHECK_TIMEOUT_MS, 'createImageBitmap');
    const okSize = bmp.width === 1 && bmp.height === 1;
    bmp.close();
    if (!okSize) throw new Error('解码尺寸异常');

    // resizeWidth/Height 是 estimateNoiseNative 用的；被忽略时降级为 warn
    try {
      const small = await timeout(
        createImageBitmap(blob, { resizeWidth: 4, resizeHeight: 4, resizeQuality: 'high' }),
        CHECK_TIMEOUT_MS,
        'createImageBitmap(resize)',
      );
      const resized = small.width === 4;
      small.close();
      return {
        status: resized ? 'pass' : 'warn',
        message: resized ? 'PNG 解码与 resize 正常' : '解码正常，但 resize 选项被忽略',
      };
    } catch {
      return { status: 'warn', message: '解码正常，但 resize 选项不可用（噪点裁切会变慢）' };
    }
  });

  // 8) Module Worker
  await run('worker', true, async () => {
    if (typeof Worker === 'undefined') {
      return { status: 'fail', message: '缺少 Worker，分析/导出/守门无法运行' };
    }
    const url = URL.createObjectURL(
      new Blob(['self.onmessage = () => self.postMessage("pong");'], { type: 'text/javascript' }),
    );
    let w: Worker | null = null;
    try {
      w = new Worker(url, { type: 'module' });
      const ok = await timeout(
        new Promise<boolean>((resolve) => {
          w!.onmessage = () => resolve(true);
          w!.onerror = () => resolve(false);
          w!.postMessage('ping');
        }),
        CHECK_TIMEOUT_MS,
        'Worker',
      );
      if (!ok) return { status: 'fail', message: 'Module Worker 无响应' };
      return { status: 'pass', message: 'Module Worker 心跳正常' };
    } finally {
      w?.terminate();
      URL.revokeObjectURL(url);
    }
  });

  // 9) WebAssembly
  await run('wasm', false, () => {
    const wasm = typeof WebAssembly === 'object' && typeof WebAssembly.validate === 'function';
    if (!wasm) {
      return { status: 'warn', message: '缺少 WebAssembly：人像/天空模型不可用，仍可手动修图' };
    }
    const valid = WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    if (!valid) throw new Error('WebAssembly 基础模块校验失败');
    return { status: 'pass', message: 'WASM 可用（模型推理）' };
  });

  // 10) IndexedDB
  await run('storage', false, async () => {
    if (!('indexedDB' in globalThis)) {
      return { status: 'warn', message: '无 IndexedDB：预设/风格不能保存，仍可修图' };
    }
    const open = indexedDB.open('__sfumato_boot_check__', 1);
    const ok = await timeout(
      new Promise<boolean>((resolve) => {
        open.onsuccess = () => {
          const db = open.result;
          db.close();
          indexedDB.deleteDatabase('__sfumato_boot_check__');
          resolve(true);
        };
        open.onerror = () => resolve(false);
        open.onblocked = () => resolve(false);
      }),
      CHECK_TIMEOUT_MS,
      'IndexedDB',
    );
    if (!ok) return { status: 'warn', message: 'IndexedDB 不可写：预设/风格无法保存' };
    return { status: 'pass', message: '预设/风格存储可用' };
  });

  // 11) 模型资源（HEAD，不下载大文件）
  await run('assets', false, async () => {
    if (location.protocol === 'file:') {
      return { status: 'warn', message: 'file:// 下无法探测模型；请改用 HTTP 服务' };
    }
    if (typeof fetch !== 'function') {
      return { status: 'warn', message: '缺少 fetch：无法探测模型资源' };
    }
    const files = [
      'models/modnet_int8.onnx',
      'models/face_landmarker.task',
      'ort/ort-wasm-simd-threaded.wasm',
    ];
    const probe = async (f: string): Promise<string | null> => {
      const url = new URL(f, document.baseURI);
      // 首次部署/刷新时 CDN 可能短暂返回 404；加 cache bust 并重试一次，
      // 避免把一次抖动误报成“模型资源缺失”。
      url.searchParams.set('probe', String(Date.now()));
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const ctl = new AbortController();
          const t = setTimeout(() => ctl.abort(), 650);
          const r = await fetch(url, { method: 'HEAD', cache: 'no-store', signal: ctl.signal });
          clearTimeout(t);
          if (r.ok) return null;
        } catch {
          /* retry */
        }
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 120));
      }
      return f;
    };
    const missing = (await Promise.all(files.map(probe))).filter((x): x is string => x !== null);
    if (missing.length === files.length) {
      return { status: 'warn', message: '模型资源不可达：人像/天空会退化为启发式' };
    }
    if (missing.length) {
      return { status: 'warn', message: `${missing.length} 个模型资源缺失：部分分析能力降级` };
    }
    return { status: 'pass', message: 'MODNet / FaceMesh / ORT 资源就位' };
  });

  // 清理探针资源（先删对象，再丢上下文）
  try {
    const g = gl as WebGL2RenderingContext | null;
    const c = probeCanvas as HTMLCanvasElement | null;
    if (g) {
      if (vao) g.deleteVertexArray(vao);
      if (program) g.deleteProgram(program);
      g.getExtension('WEBGL_lose_context')?.loseContext();
    }
    if (c) {
      c.width = 0;
      c.height = 0;
    }
  } catch {
    /* 清理失败不影响报告 */
  }

  const durationMs = Math.round(performance.now() - started);
  const ok = !results.some((r) => r.critical && r.status === 'fail');
  return { ok, durationMs, results, gpu: gpu ?? null };
}