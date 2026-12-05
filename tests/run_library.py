"""24 图实拍回归：真实 UI 载入 → 等待分析 → 自动档位 → 导出。

用法：
  python3 tests/run_library.py
  python3 tests/run_library.py --limit 8
  python3 tests/run_library.py --out /tmp/library-run
"""

from __future__ import annotations

import argparse
import base64
import json
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).parent))
from harness import serve, session  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
LIB = ROOT / "tests" / "library"
DIST = ROOT / "dist"


def image_stats(path: Path) -> dict[str, float]:
    a = np.asarray(Image.open(path).convert("RGB"), dtype=np.float32) / 255.0
    luma = a[:, :, 0] * 0.2126 + a[:, :, 1] * 0.7152 + a[:, :, 2] * 0.0722
    mx = a.max(axis=2)
    mn = a.min(axis=2)
    sat = np.where(mx > 1e-6, (mx - mn) / np.maximum(mx, 1e-6), 0.0)
    return {
        "mean": float(luma.mean()),
        "p99": float(np.percentile(luma, 99)),
        "clip_hi_pct": float((luma >= 0.99).mean() * 100),
        "clip_lo_pct": float((luma <= 0.01).mean() * 100),
        "sat_mean": float(sat.mean()),
    }


def wait_ready(page, image_id: str, timeout_ms: int = 60000) -> None:
    page.wait_for_function(
        """(id) => {
            const e = window.__grain && window.__grain.editor;
            return !!(e && e.loaded && e.analysisStatus === 'ready'
                && e.levelPlan
                && document.querySelector('#filename')?.textContent?.includes(id));
        }""",
        arg=image_id,
        timeout=timeout_ms,
    )


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0, help="只跑前 N 张，0 = 全部")
    ap.add_argument("--out", type=Path, default=ROOT / "tests" / "out" / "library")
    args = ap.parse_args()

    manifest = json.loads((LIB / "manifest.json").read_text())
    images = manifest["images"]
    if args.limit > 0:
        images = images[: args.limit]
    out_dir = args.out
    out_img = out_dir / "images"
    out_img.mkdir(parents=True, exist_ok=True)

    records: list[dict] = []
    srv = serve(DIST)
    try:
        with session() as s:
            s.goto(srv.url)
            for i, item in enumerate(images, 1):
                src = LIB / item["file"]
                t0 = time.time()
                rec: dict = {"id": item["id"], "file": item["file"], "ok": False}
                try:
                    s.page.set_input_files("#file-input", str(src))
                    wait_ready(s.page, item["id"])
                    s.page.wait_for_timeout(120)

                    info = s.page.evaluate(
                        """() => {
                            const e = window.__grain.editor;
                            return {
                                status: e.analysisStatus,
                                profile: e.autoProfile,
                                levels: e.levels,
                                modules: e.modules,
                                mask: e.stats.maskQuality,
                                regions: e.stats.regions,
                                face: e.stats.face,
                                luma: e.stats.luma,
                                chroma: e.stats.chroma,
                                noise: e.stats.noise,
                                analysisMs: e.analysisMs,
                                loadMs: e.perf.loadMs,
                                guard: e.guardNote,
                            };
                        }"""
                    )
                    t1 = time.time()
                    data = s.page.evaluate("async () => await window.__grain.exportBase64()")
                    t2 = time.time()
                    if not data.get("ok"):
                        raise RuntimeError(data.get("error") or "export failed")

                    dest = out_img / f"{item['id']}.jpg"
                    dest.write_bytes(base64.b64decode(data["b64"]))
                    before = image_stats(src)
                    after = image_stats(dest)
                    rec.update(
                        {
                            "ok": True,
                            "out": str(dest),
                            "out_bytes": dest.stat().st_size,
                            "load_ms": round((t1 - t0) * 1000),
                            "export_ms": round((t2 - t1) * 1000),
                            "total_ms": round((t2 - t0) * 1000),
                            "before": before,
                            "after": after,
                            "delta_luma": after["mean"] - before["mean"],
                            **info,
                        }
                    )
                    print(
                        f"[{i:02d}/{len(images)}] {item['id']:28s} "
                        f"{info['profile']:9s} s={info['levels']['strength']:2d} "
                        f"dL={rec['delta_luma']:+.3f} p99={after['p99']:.2f} "
                        f"{rec['load_ms']}ms/{rec['export_ms']}ms",
                        flush=True,
                    )
                except Exception as err:  # noqa: BLE001 - 记录单张失败，继续跑
                    rec["error"] = str(err)
                    print(f"[{i:02d}/{len(images)}] {item['id']:28s} FAIL {err}", flush=True)
                records.append(rec)
    finally:
        srv.close()

    ok = [r for r in records if r.get("ok")]
    failed = [r for r in records if not r.get("ok")]
    summary = {
        "version": 1,
        "count": len(records),
        "ok": len(ok),
        "failed": len(failed),
        "failed_ids": [r["id"] for r in failed],
        "mean_abs_delta_luma": (
            float(np.mean([abs(r["delta_luma"]) for r in ok])) if ok else None
        ),
        "profiles": {
            p: sum(1 for r in ok if r["profile"] == p)
            for p in sorted({r["profile"] for r in ok})
        },
        "records": records,
    }
    (out_dir / "result.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2))
    print(f"\nDONE {len(ok)}/{len(records)} ok; output: {out_dir}", flush=True)
    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())
