/// <reference lib="webworker" />
/**
 * 导出 Worker：独立 GL 上下文 + 独立 OffscreenCanvas。
 *
 * 存在的意义只有一个：readPixels / 编码是同步重活，
 * 放在主线程会让拖动滑杆卡住；放在这里，阻塞的是这个 Worker。
 */

import { Renderer } from '../gl/renderer';
import type { ExportRequest, ExportResult } from '../shared/protocol';

const ctx = self as unknown as DedicatedWorkerGlobalScope;

/** 软件渲染/大图导出时，超过这个像素数的全尺寸 canvas 很容易把页面拖死。 */
const MAX_EXPORT_PIXELS = 20_000_000;

ctx.onmessage = async (event: MessageEvent<ExportRequest>) => {
  const req = event.data;
  let renderer: Renderer | null = null;
  let bitmap: ImageBitmap | null = null;
  try {
    const canvas = new OffscreenCanvas(1, 1);
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error('无法创建导出用的 WebGL2 上下文');

    // 同时受纹理上限和像素预算约束；否则 48MP 全尺寸 canvas 会直接拖死页面。
    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    let { width, height } = req;
    bitmap = req.bitmap;
    let downscaled = false;
    const scale = Math.min(
      1,
      maxTex / width,
      maxTex / height,
      Math.sqrt(MAX_EXPORT_PIXELS / (width * height)),
    );
    if (scale < 0.9999) {
      width = Math.max(1, Math.floor(width * scale));
      height = Math.max(1, Math.floor(height * scale));
      const small = new OffscreenCanvas(width, height);
      const c2d = small.getContext('2d');
      if (!c2d) throw new Error('无法创建缩放上下文');
      c2d.drawImage(bitmap, 0, 0, width, height);
      bitmap.close();
      bitmap = small.transferToImageBitmap();
      downscaled = true;
    }

    canvas.width = width;
    canvas.height = height;

    renderer = new Renderer(gl);
    renderer.setSource(bitmap);
    // 已上传到 GPU，位图不再需要；48MP 时这张图本身就占 190MB
    bitmap.close();
    if (req.mask) renderer.setMask(req.mask, req.maskWidth, req.maskHeight);
    if (req.eyes) renderer.setEyes(req.eyes, req.eyeWidth, req.eyeHeight);
    renderer.setCurve(req.curve);
    if (req.lut) renderer.setLut(req.lut, req.lutSize ?? 33);
    renderer.draw(req.uniforms, { framebuffer: null, width, height });

    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: req.quality });
    const result: ExportResult = { ok: true, blob, width, height, downscaled };
    ctx.postMessage(result);
  } catch (err) {
    const result: ExportResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
    ctx.postMessage(result);
  } finally {
    renderer?.dispose();
    try { bitmap?.close(); } catch { /* 已 close */ }
  }
};