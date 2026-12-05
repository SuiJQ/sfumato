# Sfumato 测试图库

24 张不同主题的实拍图，用于后续修改的统一回归与可观测性检查。

## 设计原则

- **固定 ID 和顺序**：`01`–`24` 不允许重排，避免历史结果无法对应。
- **覆盖常见摄影类型**：人像、风景、建筑、室内、街景、夜景、美食、动物、汽车、微距、产品、文档。
- **覆盖常见难点**：高调、低调、逆光、大面积天空、绿色、肤色、金属、细小文字、高饱和、浅景深、混合光源。
- **统一尺寸**：长边最大 1400px，JPEG q82；用于流程与画质回归，不适合当最终输出样张。
- **来源可追溯**：每张图在 `manifest.json` 中保留 Unsplash 原始 URL 和许可说明。

## 覆盖矩阵

| 类型 | 数量 | ID |
|---|---:|---|
| 人像 / 人物 | 4 | 01–04 |
| 风景 / 自然 | 7 | 05–11 |
| 建筑 / 室内 / 街景 / 夜景 | 4 | 12–15 |
| 美食 / 静物 | 3 | 16–18 |
| 动物 | 2 | 19–20 |
| 汽车 | 1 | 21 |
| 微距 | 1 | 22 |
| 产品 | 1 | 23 |
| 文档 / 文字 | 1 | 24 |

## 目录

```text
tests/library/
  manifest.json     # 唯一事实源：ID、文件、主题、标签、挑战、尺寸、来源
  images/           # 24 张 JPEG，ID 与 manifest 一一对应
  README.md
tests/run_library.py
```

## Manifest 字段

```json
{
  "id": "12_architecture_highkey",
  "file": "images/12_architecture_highkey.jpg",
  "theme": "architecture",
  "description": "高调建筑，白墙/天空",
  "tags": ["architecture", "high_key", "white", "urban"],
  "challenges": ["high_key", "highlight", "linear"],
  "width": 1400,
  "height": 934,
  "orientation": "landscape",
  "source": "Unsplash",
  "source_url": "https://images.unsplash.com/...",
  "license": "Unsplash License"
}
```

- `tags` 用于筛选和统计。
- `challenges` 是这张图预期会考验的算子，不表示当前代码一定会失败。
- 不要在测试里硬编码“某张图必须是 highKey/night”；先看 `profile` 和 `result.json`，再判断是否合理。

## 运行

先构建：

```bash
npm run build
```

然后执行：

```bash
python3 tests/run_library.py
```

默认输出：

```text
tests/out/library/
  result.json       # 每张图的档位、强度、参数、模块、分析状态、耗时
  images/           # 当前代码导出的 JPEG
```

只跑部分：

```bash
python3 tests/run_library.py --limit 8
```

指定输出目录：

```bash
python3 tests/run_library.py --out /tmp/sfumato-library-run
```

## 使用约定

- 修改自动算法后，至少跑一次完整 24 张，不要只看 1–2 张。
- 对比时优先看 `result.json` 的 `delta_luma`、`p99`、`profile`、`strength`、`auto.chan`、`modules`，再看导出图。
- 新增图片请使用新的 ID 并更新 `manifest.json`；不要覆盖已有 ID。
- `tests/out/` 是生成物，不提交。

## 许可

图片来自 Unsplash，按 [Unsplash License](https://unsplash.com/license) 使用；原始 URL 保留在 `manifest.json`。
本图库仅用于本地流程、参数与画质回归，不用于再分发或商业素材库。

## 备注

`run_library.py` 走真实 UI 路径：

```text
file input → editor.load → 等待分析完成 → 自动档位 → exportBase64
```

不是直接调用内部渲染函数，因此也能覆盖载图、等待 mask、自动方案和导出链路。