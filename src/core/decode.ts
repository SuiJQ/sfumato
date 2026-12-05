/**
 * 解码层：只接受 JPEG / PNG。
 *
 * 校验顺序：扩展名 → 魔数 → 解码 → 像素数上限。
 * createImageBitmap 由浏览器在线程池中完成，主线程不阻塞。
 */

export interface DecodedImage {
  bitmap: ImageBitmap;
  width: number;
  height: number;
  name: string;
  /** 超大图在载入时已缩小到安全工作尺寸，避免后续导出复制/GL 崩溃。 */
  scaled?: boolean;
}

export class DecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DecodeError';
  }
}

const MAX_PIXELS = 50_000_000;
/** 交给编辑器的实际位图上限；超过后先缩小，保证预览/导出不会多持有一份巨图。 */
const MAX_SOURCE_PIXELS = 20_000_000;

type Sniffed = 'jpeg' | 'png' | null;

async function sniff(file: File): Promise<Sniffed> {
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (
    head.length >= 8 &&
    head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
    head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a
  ) {
    return 'png';
  }
  return null;
}

/**
 * 从文件头读尺寸，避免"先解码 100MP 再拒绝"——那一下可能吃掉 400MB。
 * 读不到就返回 null（交给解码后的检查兜底）。
 */
async function readHeaderSize(file: File, kind: 'jpeg' | 'png'): Promise<{ w: number; h: number } | null> {
  const head = new Uint8Array(await file.slice(0, 128 * 1024).arrayBuffer());

  if (kind === 'png' && head.length >= 24) {
    const view = new DataView(head.buffer);
    return { w: view.getUint32(16), h: view.getUint32(20) };
  }

  if (kind === 'jpeg') {
    let i = 2;
    while (i + 9 < head.length) {
      if (head[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = head[i + 1];
      // SOF0..SOF15，排除 DHT(C4) / JPG(C8) / DAC(CC)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const h = (head[i + 5] << 8) | head[i + 6];
        const w = (head[i + 7] << 8) | head[i + 8];
        return w > 0 && h > 0 ? { w, h } : null;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const len = (head[i + 2] << 8) | head[i + 3];
      if (len < 2) break;
      i += 2 + len;
    }
  }
  return null;
}

async function resizeBitmap(bitmap: ImageBitmap, w: number, h: number): Promise<ImageBitmap | null> {
  try {
    return await createImageBitmap(bitmap, {
      resizeWidth: w,
      resizeHeight: h,
      resizeQuality: 'high',
    });
  } catch {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, w, h);
      return await createImageBitmap(canvas);
    } catch {
      return null;
    }
  }
}

async function decodeViaImageElement(file: File): Promise<ImageBitmap> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    if (typeof img.decode === 'function') {
      await img.decode();
    } else {
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('图片解码失败'));
      });
    }
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('无法创建图片画布');
    ctx.drawImage(img, 0, 0);
    return await createImageBitmap(canvas);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function decodeFile(file: File): Promise<DecodedImage> {
  const kind = await sniff(file);
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (!kind && !['jpg', 'jpeg', 'png'].includes(ext)) {
    throw new DecodeError('只支持 JPEG / PNG。这个文件的格式无法识别。');
  }

  const header = kind ? await readHeaderSize(file, kind) : null;
  if (header && header.w * header.h > MAX_PIXELS) {
    throw new DecodeError(
      `图片太大（${((header.w * header.h) / 1e6).toFixed(1)} MP，${header.w}×${header.h}）。上限是 50 MP。`,
    );
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, {
      imageOrientation: 'from-image',
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'default',
    });
  } catch {
    // 某些浏览器/相机 JPEG、带异常元数据的 PNG 会在这里失败；
    // 用 <img> 路径再解码一次，避免同一张图“有时成功、有时不支持”。
    try {
      bitmap = await decodeViaImageElement(file);
    } catch {
      throw new DecodeError('解码失败。可能是 CMYK JPEG、16bit PNG 或文件损坏。');
    }
  }

  const pixels = bitmap.width * bitmap.height;
  if (pixels > MAX_PIXELS) {
    bitmap.close();
    throw new DecodeError(
      `图片太大（${(pixels / 1e6).toFixed(1)} MP）。上限是 50 MP。`,
    );
  }

  if (pixels > MAX_SOURCE_PIXELS) {
    const scale = Math.sqrt(MAX_SOURCE_PIXELS / pixels);
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const small = await resizeBitmap(bitmap, w, h);
    if (!small) {
      // 缩放失败时至少不要拒绝这张图；后续导出还有自己的安全上限。
      return { bitmap, width: bitmap.width, height: bitmap.height, name: file.name, scaled: false };
    }
    bitmap.close();
    return { bitmap: small, width: small.width, height: small.height, name: file.name, scaled: true };
  }

  return { bitmap, width: bitmap.width, height: bitmap.height, name: file.name };
}

/** 生成分析用缩略图：长边 ≤ size，保持比例 */
export async function thumbnail(bitmap: ImageBitmap, size = 512): Promise<ImageData> {
  const scale = Math.min(1, size / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));

  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
  if (!ctx) throw new DecodeError('无法创建 2D 上下文');
  ctx.drawImage(bitmap, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}