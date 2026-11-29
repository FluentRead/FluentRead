# Tier 2B 最小化 ONNX 与 wllama WASM 构建管线

本文档记录 FluentRead 针对扩展包内体积最大的两类原生 WebAssembly 二进制（`onnxruntime-web` 与 `@wllama/wllama`）的可复现最小化编译、校验与构建期覆盖注入方案，面向维护者与 Firefox AMO / Chrome / Edge 商店源码复现审核。

## 1. 当前体积基线与瘦身目标

当前锁定依赖直接随扩展打包的 stock WASM 占整包体积的 **51.8% 以上**（数据取自当前锁文件 `node_modules` 实测字节数，十进制 MB）：

| 二进制产物 | 锁定上游版本 / 提交 | Stock 原始大小 | Stock DEFLATE-9 | Minimal 目标上限 | 预计原始缩减 |
| --- | --- | ---: | ---: | ---: | ---: |
| `ort-wasm-simd-threaded.jspi.wasm` (Chrome/Edge) | `onnxruntime-web@1.26.0-dev.20260416-b7804b056c` (`b7804b056c`) | 14.56 MB (`14,555,814 B`) | 3.52 MB (`3,516,416 B`) | ~4–6 MB（预算 `6.50 MB`） | `-8.5 to -10.5 MB` |
| `ort-wasm-simd-threaded.asyncify.wasm` (Firefox/Safari) | `onnxruntime-web@1.26.0-dev.20260416-b7804b056c` (`b7804b056c`) | 23.57 MB (`23,567,050 B`) | 5.67 MB (`5,670,534 B`) | ~7–9 MB（预算 `9.50 MB`） | `-14.5 to -16.5 MB` |
| `wllama.wasm` (Chrome/Edge/Firefox) | `@wllama/wllama@3.6.1` (`v3.6.1`) | 8.46 MB (`8,457,512 B`) | 2.29 MB (`2,286,885 B`) | ~2.5–3.5 MB（预算 `4.00 MB`） | `-5.0 to -6.0 MB` |
| **Chrome / Edge 合计 (JSPI + wllama)** | — | **23.01 MB** | **5.80 MB** | **~6.5–9.5 MB** | **`-13.5 to -16.5 MB`（ZIP `-3.0 to -3.7 MB`）** |
| **Firefox / Safari 合计 (Asyncify + wllama)** | — | **32.02 MB** | **7.96 MB** | **~9.5–12.5 MB** | **`-19.5 to -22.5 MB`（ZIP `-3.5 to -4.5 MB`）** |

> [!NOTE]
> Chrome MV3 与 Firefox AMO 禁止远程拉取可执行 WASM/JS，因此优化只能来自**按实际模型裁剪未使用算子、架构、量化核与调试节**，而非改为远程下载。

## 2. 模型到算子 / 架构的精确映射

### 2.1 ONNX Runtime（`scripts/wasm/ort-minimal-ops.config`）

采用 ONNX Runtime **Reduced Operator Kernel Build**（`--include_ops_by_config` + `--enable_reduced_operator_type_support` + `--disable_ml_ops` + `--disable_rtti`，**不启用** `--minimal_build`，从而完整保留标准 `.onnx` Protobuf 解析器），覆盖 FluentRead 全部 6 大本地 ONNX 模型族，同时完全移除未使用的 `ai.onnx.ml` 传统机器学习树模型算子与训练/稀有视觉算子：

| 模型族 | 仓库与文件来源 | 精度 / 后端 | 关键保留算子 |
| --- | --- | --- | --- |
| 1. PaddleOCR v6 | `src/features/image-translation/services/mangaOcrAssets.ts` (`PP-OCRv6_small_det.onnx`, `PP-OCRv6_small_rec.onnx`) | fp32 · WebGPU / WASM | `Conv`, `BatchNormalization`, `HardSigmoid`, `HardSwish`, `Resize`, `GlobalAveragePool`, `LayerNormalization`, `Softmax` |
| 2. LaMa 图像修补 | `src/features/image-translation/services/mangaOcrAssets.ts` (`lama-manga-dynamic.onnx`) | fp32 · WebGPU / WASM | `Conv`, `ConvTranspose`, `BatchNormalization`, `InstanceNormalization`, `LeakyRelu`, `Pad`, `Resize`, `DFT`, `Sin`/`Cos` |
| 3. 可选 ComicTextDetector | `src/features/image-translation/services/mangaOcrAssets.ts` (`comictextdetector.pt.onnx`，用户离线导入) | fp32 · WebGPU / WASM | `Conv`, `ConvTranspose`, `MaxPool`, `Resize`, `Sigmoid`, `Concat`, `TopK`, `NonZero` |
| 4. OPUS-MT Marian（含旧 M2M100/NLLB） | `src/core/config/localTranslationArtifacts.json` (`encoder_model_quantized.onnx`, `decoder_model_merged_quantized.onnx`) | q8 · WASM | `If` (KV-cache 分支), `DynamicQuantizeLinear`, `MatMulInteger`, `QLinearMatMul`, `QuantizeLinear`, `DequantizeLinear`, `Trilu`, `ScatterND` |
| 5. Kokoro v1.1 StyleTTS2 | `src/core/config/localTts.ts` (`Kokoro-82M-v1.1-zh-ONNX/onnx/model.onnx`) | fp32 · WebGPU / WASM | `LSTM`, `ConvTranspose`, `InstanceNormalization`, `GroupNormalization`, `STFT`, `DFT`, `CumSum`, `Einsum`, `RandomNormalLike`, `Loop` |
| 6. Whisper ASR & Qwen2.5-0.5B Base | `src/features/video-subtitle/modelFiles.ts` (`whisper-{tiny,base,small}` q4/q8/fp32) & `src/core/config/informationHighlightModel.ts` (`model_q4f16.onnx`) | q4 / q4f16 / q8 / fp32 · WebGPU / WASM | `com.microsoft;1`: `MatMulNBits`, `GroupQueryAttention`, `MultiHeadAttention`, `RotaryEmbedding`, `SimplifiedLayerNormalization`, `SkipSimplifiedLayerNormalization`, `FastGelu`, `FusedMatMul`, `DynamicQuantizeMatMul`, `MatMulIntegerToFloat` |

### 2.2 wllama（`scripts/wasm/build-minimal-wllama-wasm.sh`）

FluentRead 仅通过 `src/features/local-translation/offscreen/translation.worker.ts` 运行两款文本翻译 GGUF 模型：

- `tencent/Hy-MT2-1.8B-GGUF`（`Hy-MT2-1.8B-Q4_K_M.gguf`）
- `tencent/Hy-MT3-1.8B-GGUF`（`Hy-MT3-1.8B-Q4_K_M.gguf`）

因此 `wllama.wasm` 最小化裁剪遵循以下边界：

1. **移除调试信息与体积极致优化**：移除上游 `CMakeLists.txt` 中的 `-gsource-map` 与 `--emit-symbol-map`（stock `wllama.wasm` 内嵌 `sourceMappingURL` 自定义节），并将编译选项从 `-O3` 调整为 `-Oz -msimd128 -DNDEBUG` 后执行 `wasm-opt -Oz --strip-debug --strip-producers`。
2. **联动裁剪模型架构**：仅保留 `hunyuan-dense` 与 `llama` GGUF 架构实现，同步剔除 `llama.cpp/src/models/CMakeLists.txt` 中其余未使用架构并改写 `llama.cpp/src/llama-model.cpp` 分发点为 `GGML_ABORT`（确保零未定义链接符号）。
3. **安全处理 `mtmd` 目标**：构建脚本静态检查 `wllama` 的 `cpp/` 源码，仅在无 `mtmd` 引用时剔除多模态目标，避免破坏上游 `v3.6.1` 链接。
4. **保持与随包 `wllama.worker.js` 的 Emscripten ABI 兼容**：默认保留 `jinja: true` 模板引擎、`WebGPU`（`n_gpu_layers: 99`，Dawn `v20260317.182325`）、stock 线程导入契约，以及 `main` / `wllama_malloc` / `wllama_start` / `wllama_action` / `wllama_exit` / `wllama_debug` 导出契约。

## 3. 如何执行构建

### 3.1 GitHub Actions（推荐，零本地工具链依赖）

在 GitHub Actions 中手动触发 `.github/workflows/build-minimal-wasm.yml`（`workflow_dispatch`）：

- `target`：可选 `all`、`onnx-jspi`、`onnx-asyncify` 或 `wllama`
- `extract_ops_from_models`：设为 `true` 时会下载固定版本的 6 类真实 `.onnx` 模型并运行 ONNX Runtime 官方 `create_reduced_build_config.py` 自动提取最精确算子与类型集合

运行完成后，从 Workflow Artifacts 下载 `minimal-wasm-onnx-jspi`、`minimal-wasm-onnx-asyncify` 与 `minimal-wasm-wllama`（均含 `minimal-wasm-manifest*.json` 与 `verify-report.json`）。

### 3.2 本地 Linux / Docker 复现

使用与 CI 完全相同的 Emscripten 镜像（`emscripten/emsdk:4.0.20`）：

```bash
docker run --rm -it \
  -v "$PWD:/workspace" -w /workspace \
  emscripten/emsdk:4.0.20 bash -lc '
    apt-get update && apt-get install -y --no-install-recommends cmake ninja-build python3 curl git binaryen
    bash scripts/wasm/build-minimal-ort-wasm.sh --variant jspi --output-dir .wxt/minimal-wasm/ort
    bash scripts/wasm/build-minimal-ort-wasm.sh --variant asyncify --output-dir .wxt/minimal-wasm/ort
    bash scripts/wasm/build-minimal-wllama-wasm.sh --output-dir .wxt/minimal-wasm/wllama
  '
```

## 4. 校验与构建期覆盖注入

### 4.1 二进制契约校验（`scripts/wasm/verify-minimal-wasm.mjs`）

可对任意 stock 或 minimal `.wasm` 运行纯 Node 校验器（无需 Emscripten）：

```bash
# 校验产物结构、导出契约与 stock 对比（非严格模式允许检查 stock 二进制）
node scripts/wasm/verify-minimal-wasm.mjs --target onnx-jspi <path/to/ort-wasm-simd-threaded.jspi.wasm>
node scripts/wasm/verify-minimal-wasm.mjs --target wllama <path/to/wllama.wasm>

# 严格模式：额外强制零调试节（DWARF / name / sourceMappingURL）且不超过最小化体积预算
node scripts/wasm/verify-minimal-wasm.mjs --target onnx-jspi --strict <path/to/minimal.wasm>
node scripts/wasm/verify-minimal-wasm.mjs --target wllama --strict <path/to/minimal-wllama.wasm>
```

### 4.2 通过环境变量注入 WXT 扩展构建

构建期解析器位于 `scripts/wasm/minimal-wasm-manifest.ts`：

- 未设置环境变量时，`resolveOverrideOnnxWasmPair()` 与 `resolveOverrideWllamaWasmPath()` 均返回 `null`，默认继续打包锁定 `node_modules` 中的原始 WASM，零破坏性。
- 设置环境变量后，构建会严格校验文件存在性、WASM v1 魔数头（`\0asm\x01\0\0\0`）以及同目录 `minimal-wasm-manifest*.json` 中的 `schemaVersion`、`target`、`abiVersion`、字节数与 `SHA-256`：

```bash
FLUENTREAD_MINIMAL_ORT_WASM_DIR=.wxt/minimal-wasm/ort \
FLUENTREAD_MINIMAL_WLLAMA_WASM_PATH=.wxt/minimal-wasm/wllama/wllama.wasm \
pnpm build
```

## 5. AMO 与商店源码可复现审核清单

向 Mozilla AMO、Chrome Web Store 或 Edge Add-ons 提交包含自定义编译 WASM 的发行版时，必须随审核说明提供以下全部可核验信息：

1. **上游源码精确锁定**：
   - ONNX Runtime：`https://github.com/microsoft/onnxruntime.git` 提交 `b7804b056c`（与 `onnxruntime-web@1.26.0-dev.20260416-b7804b056c` 一致）
   - wllama：`https://github.com/ngxson/wllama.git` 标签 `v3.6.1`（与 `@wllama/wllama@3.6.1` 一致）
2. **工具链精确锁定**：
   - 宿主系统：`ubuntu-24.04`（或官方 Docker 镜像 `emscripten/emsdk:4.0.20`）
   - Emscripten SDK：`4.0.20`
   - Binaryen (`wasm-opt`)：`version_123`
   - Dawn WebGPU 包：`emdawnwebgpu_pkg-v20260317.182325.zip`
3. **脚本与配置全量随源码包发布**：`wxt.config.ts` 的 `zip.includeSources` 已包含 `scripts/**`，其中 `scripts/wasm/ort-minimal-ops.config`、`scripts/wasm/build-minimal-ort-wasm.sh`、`scripts/wasm/build-minimal-wllama-wasm.sh` 与 `scripts/wasm/verify-minimal-wasm.mjs` 均完整打包在源码归档内。
4. **MV3 CSP 与零远程代码**：
   - ONNX Runtime 最小化构建通过链接器标志 `CMAKE_EXE_LINKER_FLAGS=-sDYNAMIC_EXECUTION=0` 生成原生无 `eval`/`new Function` 的 Emscripten `.mjs` 胶水，并由 `build-minimal-ort-wasm.sh` 与 `resolveOverrideOnnxWasmPair()` 双重校验 CSP 安全性，且在 `wxt.config.ts` 中通过 `packageOverrideOnnxDiagnostics()` 注入 `fluentReadWasmStderr` 分级诊断。
   - 所有 `.wasm` 与 `.mjs` 仍随扩展静态打包在 `fluent-read-ai/` 下，不从网络加载任何可执行代码。
5. **完整性与回归证据**：保留 CI 产出的 `minimal-wasm-manifest*.json`（含 SHA-256）与 `verify-report.json`，并在合并前使用六类真实模型完成浏览器 WebGPU + WASM 推理回归。
