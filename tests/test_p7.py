"""P7 验收：通透自动化面板。

约束：
  1. 默认开启（强度 55），载图即自动算方案，不是空壳。
  2. 强度 0 / on=false → 与新的零强度基线逐像素一致（指纹回归）。
  3. 自动化有据可依：影调必做，通道只在检测到偏色时做，色彩只在低饱和时做。
  4. 高级区默认折叠，但把手、通道页签、六色都真实可用；页面不再有配方按钮。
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
ASSETS = ROOT / "tests" / "assets"
OUT = ROOT / "tests" / "out"

ZERO_BASELINE_HASH = 407620640

MEASURE = """
(w) => {
  const g = window.__grain, ed = g.editor;
  const size = ed.size;
  const h = Math.max(16, Math.round(w * size.height / size.width));
  const px = ed.renderPixels(w, h, ed.params, ed.curve);
  let sum = 0, n = 0, lo = 0, hi = 0, min = 255, acc = 0, sr = 0, sg = 0, sb = 0;
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i], gg = px[i + 1], b = px[i + 2];
    sr += r; sg += gg; sb += b;
    const lum = 0.2126 * r + 0.7152 * gg + 0.0722 * b;
    sum += lum;
    n++;
    if (lum < min) min = lum;
    if (r <= 3 && gg <= 3 && b <= 3) lo++;
    if (r >= 252 && gg >= 252 && b >= 252) hi++;
    for (let c = 0; c < 3; c++) acc = (acc * 31 + px[i + c]) >>> 0;
  }
  return { mean: sum / n, min, clipLo: lo / n, clipHi: hi / n, hash: acc,
           r: sr / n, g: sg / n, b: sb / n };
}
"""

RUN = """
async ({w}) => {
  const ed = window.__grain.editor;
  const measure = __MEASURE__;
  const zero = () => ({
    on: true, lo: 0, hi: 255, gamma: 1, micro: 0,
    ch: { r: { lo: 0, hi: 255 }, g: { lo: 0, hi: 255 }, b: { lo: 0, hi: 255 } },
    boost: { red: 0, yellow: 0, magenta: 0, cyan: 0, blue: 0, green: 0 },
    sat: 0, strength: 55, auto: { tone: true, chan: true, color: true },
  });
  const out = {};
  out.levelsAtLoad = ed.levels;
  out.defaultMetrics = measure(w);

  ed.setLevelsStrength(0);
  out.zero = measure(w);

  ed.setLevels({ ...zero(), on: false });
  out.off = measure(w);

  ed.setLevels(zero());
  out.autoOk = await ed.autoLevels();
  out.auto = measure(w);
  out.autoLevels = ed.levels;

  ed.setLevels({ ...zero(), lo: 60, hi: 200 });
  out.manual = measure(w);

  ed.setLevels({ ...zero(), gamma: 1.6 });
  out.gamma = measure(w);

  ed.setLevels({ ...zero(), boost: { ...zero().boost, red: 60 } });
  out.red = measure(w);

  ed.setLevels({ ...zero(), lo: 21, hi: 233, micro: 12,
                 boost: { ...zero().boost, cyan: 17 } });
  out.preset = JSON.parse(JSON.stringify(ed.toPreset('t'))).levels;

  ed.reset();
  out.reset = measure(w);
  out.resetLevels = ed.levels;
  out.guardNote = ed.guardNote;
  out.params = ed.params;
  return out;
}
""".replace("__MEASURE__", MEASURE)


def b64(path: Path) -> str:
    return base64.b64encode(path.read_bytes()).decode()


def main() -> int:
    ok = True
    OUT.mkdir(exist_ok=True)
    img = ASSETS / "case_hazy.png"
    if not img.exists():
        print(f"SKIP  缺少样张 {img}")
        return 0

    srv = serve(DIST)
    try:
        with session() as s:
            s.goto(srv.url)
            s.page.wait_for_timeout(300)
            s.page.evaluate(
                "async ({d}) => { await window.__grain.loadBase64('case_hazy.png', d, 'image/png'); }",
                {"d": b64(img)},
            )
            s.page.wait_for_timeout(2200)

            ui = s.page.evaluate(
                """() => {
                    const adv = document.querySelector('details.lv-advanced');
                    return {
                        auto: !!document.querySelector('.lv-auto'),
                        strength: document.querySelector('#lv-strength, .lv-strength input')?.value,
                        miniHist: !!document.querySelector('.lv-hist canvas'),
                        status: (document.querySelector('.lv-status')?.textContent || '').trim(),
                        advClosed: adv ? !adv.open : false,
                        handles: document.querySelectorAll('.hist-wrap .hk').length,
                        tabs: document.querySelectorAll('.lv-tab').length,
                        boost: document.querySelectorAll('.lv-boost-row').length,
                        recipes: document.querySelectorAll('.chip-btn').length,
                        compare: !!document.querySelector('#btn-compare'),
                        folds: document.querySelectorAll('.fold').length,
                    };
                }"""
            )
            ok &= report(
                "自动区就位（强度 + 直方图 + 状态）",
                ui["auto"] and ui["miniHist"] and ui["strength"].isdigit() and 0 < int(ui["strength"]) <= 55 and bool(ui["status"]),
                json.dumps(ui, ensure_ascii=False),
            )
            ok &= report("高级区默认折叠", ui["advClosed"] is True)
            ok &= report("高级区控件齐全", ui["handles"] == 4 and ui["tabs"] == 3 and ui["boost"] == 6)
            ok &= report("配方按钮已移除", ui["recipes"] == 0)
            ok &= report("顶栏有按住对比", ui["compare"] is True)

            data = s.page.evaluate(RUN, {"w": 512})

            lv = data["levelsAtLoad"]
            ok &= report(
                "载图后自动生效（默认开）",
                lv["on"] is True and lv["micro"] > 0 and (lv["lo"] > 0 or lv["hi"] < 255),
                json.dumps({k: lv[k] for k in ("on", "lo", "hi", "micro", "sat", "strength")}),
            )
            ok &= report(
                "自动化有判断：本图通道差超限 → 通道保护关闭",
                lv["auto"]["tone"] is True and lv["auto"]["chan"] is False,
                json.dumps(lv["auto"]),
            )
            ok &= report(
                "默认裁切在安全区（<1%）",
                max(data["defaultMetrics"]["clipLo"], data["defaultMetrics"]["clipHi"]) < 0.01,
                f"lo={data['defaultMetrics']['clipLo']:.4f} hi={data['defaultMetrics']['clipHi']:.4f}",
            )
            ok &= report("默认不触发守门", data["guardNote"] == "", f"note='{data['guardNote']}'")

            ok &= report(
                "强度 0 = 零强度基线（指纹一致）",
                data["zero"]["hash"] == ZERO_BASELINE_HASH,
                f"{data['zero']['hash']} vs {ZERO_BASELINE_HASH}",
            )
            ok &= report(
                "on=false = 零强度基线（指纹一致）",
                data["off"]["hash"] == ZERO_BASELINE_HASH,
                f"{data['off']['hash']} vs {ZERO_BASELINE_HASH}",
            )
            ok &= report("自动方案可重算", data["autoOk"] is True)
            ok &= report("自动后画面有变化", data["auto"]["hash"] != data["off"]["hash"])

            ok &= report(
                "抬黑场（lo=60）压暗暗部",
                data["manual"]["min"] < data["off"]["min"] - 20
                and data["manual"]["mean"] < data["off"]["mean"] - 1.5,
                f"min {data['off']['min']:.0f}->{data['manual']['min']:.0f}，"
                f"mean {data['off']['mean']:.1f}->{data['manual']['mean']:.1f}",
            )
            ok &= report(
                "gamma 1.6 提亮中间调",
                data["gamma"]["mean"] > data["off"]["mean"] + 2,
                f"{data['off']['mean']:.1f} -> {data['gamma']['mean']:.1f}",
            )
            ok &= report(
                "红色加色后 R>G>B",
                data["red"]["r"] > data["red"]["g"] > data["red"]["b"],
                f"R={data['red']['r']:.1f} G={data['red']['g']:.1f} B={data['red']['b']:.1f}",
            )
            p = data["preset"] or {}
            ok &= report(
                "预设保存色阶",
                p.get("lo") == 21 and p.get("hi") == 233 and p.get("micro") == 12
                and p.get("boost", {}).get("cyan") == 17 and p.get("on") is True,
                json.dumps(p, ensure_ascii=False),
            )
            ok &= report(
                "重置回到自动状态（非恒等）",
                data["reset"]["hash"] != data["off"]["hash"]
                and (data["resetLevels"]["lo"] > 0 or data["resetLevels"]["hi"] < 255),
                json.dumps({k: data["resetLevels"][k] for k in ("lo", "hi", "strength")}),
            )
            prm = data["params"]
            ok &= report(
                "params 含全部色阶字段",
                all(k in prm for k in ("lvLo", "lvHi", "lvGamma", "lvMicro", "chLoR", "boostSat", "levelsAmt")),
                str(len(prm)),
            )
            ok &= report("无控制台错误", not s.errors, "; ".join(s.errors[:3]))

            # 展开高级后做真实交互
            s.page.evaluate("() => { document.querySelector('details.lv-advanced').open = true; }")
            s.page.wait_for_timeout(300)
            box = s.page.locator("#lv-master, .hist-wrap.main").first.bounding_box()
            if box:
                y = box["y"] + box["height"] / 2
                s.page.mouse.move(box["x"] + 4, y)
                s.page.mouse.down()
                s.page.mouse.move(box["x"] + box["width"] * 0.3, y, steps=6)
                s.page.mouse.up()
                s.page.wait_for_timeout(300)
                lo = s.page.evaluate("() => window.__grain.editor.levels.lo")
                ok &= report("拖动黑场把手生效", lo > 30, f"lo={lo}")

            s.page.click(".lv-tab[data-ch='b']")
            s.page.wait_for_timeout(200)
            active = s.page.evaluate(
                "() => document.querySelector('.lv-tab[data-ch=\\'b\\']').classList.contains('on')"
            )
            ok &= report("通道页签可切换", active is True)

            s.page.click(".lv-auto .btn")
            s.page.wait_for_timeout(500)
            status = s.page.evaluate("() => document.querySelector('.lv-status').textContent.trim()")
            ok &= report("重算后状态文案更新", "自动" in status or "裁切" in status, status)

            shot = OUT / "p7-levels.png"
            s.page.screenshot(path=str(shot))
            print("screenshot:", shot)
    finally:
        srv.close()

    print("\nP7:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
