"""性能探针（只测量、不断言，供审计用）。

用法：先 `npm run build`，再 `python3 tests/probe_perf.py`。
指标都在主线程测得，单位 ms；同一操作取中位数。
"""

from __future__ import annotations

import base64
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import serve, session  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
IMG = ROOT / "tests/assets/case_hazy.png"

PROBE = """
async () => {
  const ed = window.__grain.editor;
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
  const time = (fn) => { const t = performance.now(); fn(); return performance.now() - t; };
  const timeAsync = async (fn) => { const t = performance.now(); await fn(); return performance.now() - t; };

  const out = {};

  // 1) 自动通透一次（320 渲染 + 读回 + computeStats + 重算）
  const auto = [];
  for (let i = 0; i < 5; i++) auto.push(await timeAsync(() => ed.autoLevels()));
  out.autoLevels = med(auto);

  // 2) 只做 320px 离屏渲染 + 读回
  const r320 = [];
  for (let i = 0; i < 10; i++) r320.push(time(() => ed.renderPixels(320, 213, ed.params, ed.curve)));
  out.render320 = med(r320);

  // 3) 强度变化（resolveParams + uniforms + 安排渲染）
  const strength = [];
  for (let i = 0; i < 20; i++) strength.push(time(() => ed.setLevelsStrength(i % 2 ? 55 : 56)));
  out.setStrength = med(strength);

  // 4) 六滑杆输入（含 onChange → 整块 UI sync）
  const slider = [];
  for (let i = 0; i < 30; i++) slider.push(time(() => ed.setSlider('bright', (i % 21) - 10)));
  out.setSlider = med(slider);

  // 5) 守门一次（Worker 渲染 256 + readPixels + 统计）
  const guard = [];
  for (let i = 0; i < 3; i++) guard.push(await timeAsync(() => ed.checkGuardNow()));
  out.guard = med(guard);

  // 6) 帧节奏：每帧一次滑杆输入（临时摘掉守门基线，避免 Worker 抢 CPU 干扰）
  const savedBaseline = ed.guardBaseline;
  ed.guardBaseline = null;
  const frames = [];
  const js = [];
  for (let i = 0; i < 40; i++) {
    const t0 = performance.now();
    ed.setSlider('bright', (i % 21) - 10);
    const t1 = performance.now();
    js.push(t1 - t0);
    await new Promise((r) => requestAnimationFrame(r));
    frames.push(performance.now() - t0);
  }
  out.frameAvg = frames.reduce((a, b) => a + b, 0) / frames.length;
  out.frameMax = Math.max(...frames);
  out.frameOver20 = frames.filter((v) => v > 20).length;
  out.jsPerInput = js.reduce((a, b) => a + b, 0) / js.length;
  out.jsPerInputMax = Math.max(...js);
  ed.guardBaseline = savedBaseline;

  // 7) 导出（全尺寸 JPEG，含 Worker 往返）
  out.exportMs = await timeAsync(async () => {
    const r = await ed.exportJpeg();
    if (!r.ok) throw new Error(r.error || 'export failed');
  });

  // 8) 直方图纯计算：256 桶映射 × 200 次（等价 predictHist 的量级）
  const h = ed.levelsHist.y;
  const t0 = performance.now();
  let sink = 0;
  for (let k = 0; k < 200; k++) {
    const outH = new Uint32Array(256);
    for (let i = 0; i < 256; i++) outH[Math.min(255, i + (k % 3))] += h[i];
    sink += outH[10];
  }
  out.predictX200 = performance.now() - t0;

  // 8) 载图全流程（解码 + 512 统计 + 原生噪点 + 首帧 + 自动通透）
  const b64 = window.__probeB64;
  const tLoad = performance.now();
  await window.__grain.loadBase64('reload.png', b64, 'image/png');
  out.loadMs = performance.now() - tLoad;

  out.size = ed.size;
  out.heap = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;
  return out;
}
"""


def main() -> int:
    srv = serve(DIST)
    try:
        with session() as s:
            s.goto(srv.url)
            s.page.wait_for_timeout(300)
            s.page.evaluate(
                "async ({d}) => { await window.__grain.loadBase64('case_hazy.png', d, 'image/png'); }",
                {"d": base64.b64encode(IMG.read_bytes()).decode()},
            )
            s.page.wait_for_timeout(2200)
            b64 = base64.b64encode(IMG.read_bytes()).decode()
            s.page.evaluate("(d) => { window.__probeB64 = d; }", b64)
            data = s.page.evaluate(PROBE)
            data["errors"] = s.errors
            print(json.dumps(data, indent=2, ensure_ascii=False))
    finally:
        srv.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
