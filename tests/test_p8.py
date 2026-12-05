"""P8 验收：高调场景 / 场景档位 / 白点保护。

回归目标：
  1. 高调合成图必须被判为 highKey，而不是普通 general。
  2. 30 强度下白点不能被压到 209；hi 至少 245。
  3. 曲线不能把 p50=0.81 的天空/白墙硬拉到 0.5，输出均值应保持高位。
  4. 载图返回时 analysis 已经 ready（用户选择 B）。
"""

from __future__ import annotations

import base64
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import report, serve, session  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
ASSET = ROOT / "tests" / "assets" / "highkey.jpg"

MEASURE = """
(w) => {
  const e = window.__grain.editor;
  const h = Math.max(16, Math.round(w * e.size.height / e.size.width));
  const px = e.renderPixels(w, h, e.params, e.curve);
  let sum = 0, n = 0;
  const lum = [];
  for (let i = 0; i < px.length; i += 4) {
    const v = (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255;
    sum += v; n++; lum.push(v);
  }
  lum.sort((a, b) => a - b);
  return {
    mean: sum / n,
    p99: lum[Math.min(n - 1, Math.floor(n * 0.99))],
  };
}
"""


def main() -> int:
    ok = True
    if not ASSET.exists():
        print(f"SKIP  缺少合成高调样张 {ASSET}")
        return 0

    srv = serve(DIST)
    try:
        with session() as s:
            s.goto(srv.url)
            data = base64.b64encode(ASSET.read_bytes()).decode()
            s.page.evaluate(
                "async (d) => await window.__grain.loadBase64('highkey.jpg', d, 'image/jpeg')",
                data,
            )
            s.page.wait_for_function("() => window.__grain.editor.levelPlan", timeout=15000)

            info = s.page.evaluate(
                """() => {
                    const e = window.__grain.editor;
                    return {
                        status: e.analysisStatus,
                        profile: e.autoProfile,
                        strength: e.levels.strength,
                        hi: e.levels.hi,
                        lo: e.levels.lo,
                        micro: e.levels.micro,
                        mask: e.stats.maskQuality,
                    };
                }"""
            )
            m = s.page.evaluate(MEASURE, 512)

            ok &= report("载图返回时分析已就绪", info["status"] == "ready", json.dumps(info))
            ok &= report("高调图识别为 highKey", info["profile"] == "highKey", info["profile"])
            ok &= report("高调图使用 30 强度", info["strength"] == 30, str(info["strength"]))
            ok &= report("白点不低于 245", info["hi"] >= 245, f"hi={info['hi']}")
            ok &= report("输出保留高调", m["mean"] > 0.65, f"mean={m['mean']:.3f}")
            ok &= report("高光不被压到灰", m["p99"] > 0.90, f"p99={m['p99']:.3f}")
            ok &= report("无控制台错误", not s.errors, "; ".join(s.errors[:3]))
    finally:
        srv.close()

    print("\nP8:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
