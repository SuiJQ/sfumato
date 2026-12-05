# Sfumato · 本地修图工具

*Sfumato* —— 达·芬奇的"晕涂法"：明暗之间只有柔和的过渡，没有硬边。
这也正是这个工具想做的事：不做硬蒙版，不留光晕。

打开任何一张 JPEG/PNG，它已经变干净了；想再多一点，就拉六根滑杆。
**不需要手动画蒙版**——区域由分析阶段自动给出。

纯前端、零后端、零网络请求（模型与运行时全部随包分发）。

---

## 现在能做什么

| 能力 | 状态 | 说明 |
|---|---|---|
| 万金油（不可关） | ✅ | 白平衡 / 曝光 / 高光柔化 / 自适应曲线 / 局部对比 / 锐化 |
| 六滑杆（亮暖浓净软风格） | ✅ | 全部是相对量，作用在万金油之上 |
| 通透 · 自动去灰 | ✅ | 载图即算：主通道色阶 + 偏色时才动通道 + 低饱和时才补色；**一个强度滑杆**控制做多少 |
| 六色加色（RMYCBG） | ✅ | 收在「高级」里：只动中间调，R←红黄品红，G←黄青绿，B←品红青蓝 |
| 可选项（人像/天空/绿植/去灰/胶片/夜景） | ✅ | 默认值由规则表决定，用户改过即锁定 |
| 自动 mask（不抠图） | ✅ | MODNet int8 + 启发式天空/皮肤/绿植 |
| FaceMesh | ✅ | 脸廓收窄肤色权重 · 眼睛单独出通道做眼神光 · 多尺度检小脸 |
| 导出 JPEG | ✅ | q=0.93，Worker 内重放；超过纹理上限时等比缩小，主线程不卡 |
| 预设（存/取/导入/导出） | ✅ | IndexedDB，只存"意图"不存参数快照 |
| 风格 LUT（.cube 导入/导出） | ✅ | 33³，四面体插值 |
| 从参考图学风格 | ✅ | 按亮度分箱迁移，带安全带 |
| 守门员（自动回退） | ✅ | 四项硬指标；在独立 Worker 里渲染+统计，主线程零阻塞 |
| 撤销 | ✅ | Ctrl+Z / 工具栏按钮，30 步；Ctrl+Shift+Z 重置 |
| 批量导出 | ✅ | 串行；可写目录或有同名覆盖确认；失败有清单；Esc 取消 |
| 视图缩放 | ✅ | 适应窗口 / 1:1 切换 |
| 快捷键 | ✅ | `\` 对比 · `A` 重算通透 · `Ctrl+Z` 撤销 · `Ctrl+Shift+Z` 重置 · `Ctrl+S` 导出 · `Ctrl+O` 打开 |
| 启动自检 | ✅ | 进入编辑器前检查 11 项（WebGL2 / 着色器 / 真实绘制 / 纹理与 LUT / OffscreenCanvas / 图片解码 / Worker / WASM / IndexedDB / 模型资源 / 协议），目标 <5s；软件渲染只警告，失败可查看详情并重试 |

## 通透面板（自动去灰）

侧栏第一块，默认就开着。载图后自动做三件事，你只需要决定"做多少"：

1. **影调**：把黑场/白场推到直方图两端（0.15% 裁切），但自动白点不得低于 p99.5；高调图额外保 245，避免白墙/天空被压灰。
2. **通道**：只有检测到真实偏色，且三通道端点差在安全范围内才动；否则退回主亮度曲线——不把肤色/天空掰偏。
3. **色彩**：只有画面确实发灰（Oklab 色度中位数 < 0.055）才补一点饱和；已经高饱和的图不再叠加。

- **强度 0–100**：载图后按场景自动落在 30/35/45/55；0 = 关闭自动通透（万金油仍在，不是原图）；100 = 拉到边缘，会裁掉真实细节。
- **场景档位**：平坦灰雾 55 · 通用 45 · 人像 35 · 高调建筑 30 · 夜景 30 · 已高饱和 35。
- **顶部直方图**：只读，点一下展开「高级」。
- **重算 / 快捷键 A**：换过滑杆或模块后按一下，按当前画面重算。
- 状态行会写清楚这次自动做了什么、裁了多少，不再用一排开关让你猜。

「高级 · 直方图与色阶」默认折叠，打开后是完整手动控制：

- 主通道两个把手（拖动 / ← → / Shift 加速），实时读数与裁切百分比；
- 红/绿/蓝页签 + 通道色阶；
- 中间调 gamma、微对比、饱和度、六色加色（红黄品红青蓝绿）——全部双击回默认。

色阶随预设一起存（旧预设读到即补恒等，不会崩）。想验证"合并没改坏原管线"：
把强度拖到 0，输出应与零强度基线逐像素一致（`tests/test_p7.py` 用 512px 指纹比对）。

## 明确不做

- 不做后端 / 账号 / 分享 / 付费
- 不做生成式修改（不换天、不换脸、不去路人）
- 不做手动抠图（区域自动，只能调强度）
- 不支持 HEIC / RAW / WebP / AVIF；**导出只有 JPEG**

---

## 快速开始

```bash
cd sfumato
NODE_ENV=development npm install --include=dev
NODE_ENV=development npm run build
python3 -m http.server 4173 --directory dist
# 打开 http://127.0.0.1:4173/
```

> `NODE_ENV=development` 必须带。环境里若设了 `NODE_ENV=production`，
> npm 会跳过 devDependencies，`tsc`/`vite` 不会被安装。

开发模式：

```bash
NODE_ENV=development npm run dev      # http://localhost:5173
NODE_ENV=development npm run build    # 类型检查 + 产出 dist/
```

打包成双击即用的桌面应用见 [docs/04-打包与离线.md](docs/04-打包与离线.md)。

---

## 架构（一图流）

```
Main Thread ── UI + WebGL2 预览（一次 draw call）
  │
  ├─ AnalyzeWorker（常驻）  1024px 缩略图 → Worker 内 384px 推理 → mask(RGBA8) + 区域占比（stats 在主线程算）
  ├─ ExportWorker（按需）   原尺寸（超纹理上限时缩小）→ 同一份 GLSL → JPEG
  └─ 预览与导出共用 src/gl/shaders/pipeline.frag
```

- 三个 Worker：analyze（mask）/ export（出图）/ guard（守门）；主线程只做 UI 与预览
- 单 shader、单 draw call；局部对比的 mip 由原图尺寸决定（`mipLevelFor`），预览与导出一致
- mask 是**裸 RGBA8 字节**（R 人像 / G 皮肤 / B 天空 / A 绿植），避开预乘 alpha
- 第二张 mask 只装眼睛（R 通道），FaceMesh 在主线程跑、Worker 只负责栅格化
- shader 里没有逐像素 `mix(identity, x, amount)`；强度语义全在 `src/core/mapping.ts`，shader 保留常量级旁路分支

## 目录

```
src/
├─ core/      color stats curve mapping constants decode presets storage
│             export analyze guard levels guardWorker face types  lut/{cube,transfer}
├─ gl/        context shader textures renderer  shaders/pipeline.{vert,frag}
├─ workers/   analyze.worker  export.worker  guard.worker
├─ ui/        sliders modules chips levels
├─ app/       Editor.ts
└─ main.ts
public/       models/{modnet_int8.onnx, face_landmarker.task}
              ort/ort-wasm-simd-threaded.{wasm,mjs}  vision/vision_wasm_internal.{js,wasm}
tests/        harness.py  test_p0..p7.py  probe_perf.py  assets/  out/
```

## 验收

```bash
python3 tests/test_p0.py   # 脚手架 / WebGL2 / 渲染循环
python3 tests/test_p1.py   # 恒等性 + 万金油行为
python3 tests/test_p2.py   # 导出 + 预设持久化
python3 tests/test_p3.py   # 分析 Worker + 区域增益
python3 tests/test_p4.py   # .cube + 参考图学习
python3 tests/test_p5.py   # 守门员 + 位图释放 + 快捷键
python3 tests/test_p6.py   # FaceMesh + 眼神光只作用在眼睛区域
python3 tests/test_p7.py   # 通透自动色阶 + 指纹回归
python3 tests/probe_perf.py # 性能探针（只测量）
```

测试用 Playwright + 系统 Chromium（SwiftShader 软渲染），无需 GPU。

**运行要求**：需要 WebGL2、OffscreenCanvas、Module Worker、createImageBitmap；无 WebGL2 会在启动自检直接报错，不会进入编辑器。Chrome/Edge 最新版可用；Safari 需 16.4+（OffscreenCanvas 实际支持版本），发布前请在目标 Safari 上实测。
截图输出在 `tests/out/`。

## 文档

| 文档 | 内容 |
|---|---|
| [01-总体方案](docs/01-总体方案.md) | 产品定义、决策与被否决方案、线程模型、风险 |
| [02-算子与参数规格](docs/02-算子与参数规格.md) | 算子数学、uniform 布局、mask/LUT 规格、规则表 |
| [03-开发阶段](docs/03-开发阶段.md) | P0–P5 任务、验收标准（历史计划；P6/P7 见 tests） |
| [04-打包与离线](docs/04-打包与离线.md) | 本机服务 / Tauri / COOP-COEP / 离线验收 |

> 02 号文档开头有「实现差异」一节，记录落地时对规格的修正——**以那一节为准**。

---

*版本 0.1.0 · 2026-12-05 · 内部代号 Grain（文档中沿用）*