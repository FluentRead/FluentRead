#!/usr/bin/env bash
set -euo pipefail

# Reproducible Tier 2B Minimal ONNX Runtime WebAssembly Builder for FluentRead.
# Pins the exact upstream ONNX Runtime commit matching locked onnxruntime-web
# (1.26.0-dev.20260416-b7804b056c resolved via @huggingface/transformers-kokoro).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

ORT_LOCKED_VERSION="1.26.0-dev.20260416-b7804b056c"
ORT_UPSTREAM_REPO="https://github.com/microsoft/onnxruntime.git"
ORT_UPSTREAM_COMMIT="b7804b056c"
PINNED_EMSDK_VERSION="4.0.20"

VARIANT=""
OUTPUT_DIR="${PROJECT_ROOT}/.wxt/minimal-wasm/ort"
WORK_DIR="/tmp/fluentread-wasm-build/ort-build"
SRC_DIR=""
OPS_CONFIG="${PROJECT_ROOT}/scripts/wasm/ort-minimal-ops.config"
EXTRACT_MODELS_DIR=""
SKIP_WASM_OPT="0"
DISABLE_WEBGPU="0"
ENABLE_RELAXED_SIMD="0"
OFFLINE="0"
PARALLEL_JOBS="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)"

usage() {
  cat <<EOF
Usage: $(basename "$0") --variant <jspi|asyncify> [options]

Options:
  --variant <jspi|asyncify>       Required target WebAssembly variant
  --commit <sha>                  Override ORT commit (default: ${ORT_UPSTREAM_COMMIT})
  --repo <url>                    Override ORT git repository URL
  --src-dir <dir>                 Use an existing ONNX Runtime source directory (skips git fetch)
  --output-dir <dir>              Destination directory (default: ${OUTPUT_DIR})
  --work-dir <dir>                Scratch build directory (default: ${WORK_DIR})
  --ops-config <path>             Operator config file (default: ${OPS_CONFIG})
  --extract-models-dir <dir>      Optional directory containing downloaded .onnx files;
                                  runs ONNX Runtime's create_reduced_build_config.py
                                  to regenerate exact ops config before compilation
  --offline                       Reuse existing source directory without network git fetch
  --disable-webgpu                Build CPU-SIMD-only ORT without Dawn/WebGPU EP (~400 KB smaller compressed)
  --enable_wasm_relaxed_simd      Enable WebAssembly Relaxed SIMD (FMA/dot) for faster MLAS CPU kernels
  --jobs <n>                      Parallel build jobs (default: ${PARALLEL_JOBS})
  --skip-wasm-opt                 Skip Binaryen wasm-opt post-processing
  -h, --help                      Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --variant)
      VARIANT="${2:-}"
      shift 2
      ;;
    --commit)
      ORT_UPSTREAM_COMMIT="${2:-}"
      shift 2
      ;;
    --repo)
      ORT_UPSTREAM_REPO="${2:-}"
      shift 2
      ;;
    --src-dir)
      SRC_DIR="${2:-}"
      shift 2
      ;;
    --output-dir)
      OUTPUT_DIR="${2:-}"
      shift 2
      ;;
    --work-dir)
      WORK_DIR="${2:-}"
      shift 2
      ;;
    --ops-config)
      OPS_CONFIG="${2:-}"
      shift 2
      ;;
    --extract-models-dir)
      EXTRACT_MODELS_DIR="${2:-}"
      shift 2
      ;;
    --offline)
      OFFLINE="1"
      shift
      ;;
    --disable-webgpu)
      DISABLE_WEBGPU="1"
      shift
      ;;
    --enable_wasm_relaxed_simd|--enable-wasm-relaxed-simd)
      ENABLE_RELAXED_SIMD="1"
      shift
      ;;
    --jobs)
      PARALLEL_JOBS="${2:-}"
      shift 2
      ;;
    --skip-wasm-opt)
      SKIP_WASM_OPT="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[build-minimal-ort-wasm] Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "${VARIANT}" != "jspi" && "${VARIANT}" != "asyncify" ]]; then
  echo "[build-minimal-ort-wasm] Error: --variant must be 'jspi' or 'asyncify'." >&2
  usage >&2
  exit 1
fi

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "[build-minimal-ort-wasm] Missing required tool: $1" >&2
    exit 1
  fi
}

require_cmd git
require_cmd python3
require_cmd cmake
require_cmd emcc
require_cmd node
if [[ "${SKIP_WASM_OPT}" != "1" ]]; then
  require_cmd wasm-opt
fi

if [[ ! -f "${OPS_CONFIG}" ]]; then
  echo "[build-minimal-ort-wasm] Missing ops config file: ${OPS_CONFIG}" >&2
  exit 1
fi

echo "[build-minimal-ort-wasm] Target variant:   ${VARIANT}"
echo "[build-minimal-ort-wasm] Locked ORT ABI:   ${ORT_LOCKED_VERSION} (commit ${ORT_UPSTREAM_COMMIT})"
echo "[build-minimal-ort-wasm] Recommended EMSDK: ${PINNED_EMSDK_VERSION} (active: $(emcc --version | head -n 1))"

mkdir -p "${WORK_DIR}" "${OUTPUT_DIR}"
ORT_SRC_DIR="${SRC_DIR:-${WORK_DIR}/onnxruntime}"

if [[ -z "${SRC_DIR}" && "${OFFLINE}" != "1" ]]; then
  if [[ ! -d "${ORT_SRC_DIR}/.git" ]]; then
    git init "${ORT_SRC_DIR}"
    git -C "${ORT_SRC_DIR}" remote add origin "${ORT_UPSTREAM_REPO}"
  fi

  echo "[build-minimal-ort-wasm] Checking out pinned upstream commit ${ORT_UPSTREAM_COMMIT}..."
  RESOLVED_COMMIT="${ORT_UPSTREAM_COMMIT}"
  if [[ "${#RESOLVED_COMMIT}" -lt 40 ]] && command -v curl >/dev/null 2>&1; then
    API_SHA="$(curl -fsSL "https://api.github.com/repos/microsoft/onnxruntime/commits/${RESOLVED_COMMIT}" 2>/dev/null \
      | node -e 'try{const d=JSON.parse(require("fs").readFileSync(0,"utf8"));if(typeof d.sha==="string"&&/^[0-9a-f]{40}$/.test(d.sha))process.stdout.write(d.sha);}catch{}' || true)"
    if [[ -n "${API_SHA}" ]]; then
      RESOLVED_COMMIT="${API_SHA}"
    fi
  fi

  if [[ "${#RESOLVED_COMMIT}" -eq 40 ]] && git -C "${ORT_SRC_DIR}" fetch --depth 1 origin "${RESOLVED_COMMIT}" 2>/dev/null; then
    git -C "${ORT_SRC_DIR}" checkout --force --detach FETCH_HEAD
  else
    # GitHub smart HTTP rejects short SHAs on direct shallow fetch; treeless fetch
    # downloads only commit/tree metadata (~5s) and resolves any pinned prefix safely.
    git -C "${ORT_SRC_DIR}" fetch --filter=blob:none --no-tags origin main
    FULL_COMMIT="$(git -C "${ORT_SRC_DIR}" rev-parse --verify "${RESOLVED_COMMIT}^{commit}")"
    git -C "${ORT_SRC_DIR}" checkout --force --detach "${FULL_COMMIT}"
  fi
fi

if [[ ! -f "${ORT_SRC_DIR}/build.sh" ]]; then
  echo "[build-minimal-ort-wasm] Error: ONNX Runtime build.sh not found in ${ORT_SRC_DIR}" >&2
  exit 1
fi

# Ensure cmake/external/emsdk points at the active EMSDK if not already populated.
if [[ -n "${EMSDK:-}" && ! -f "${ORT_SRC_DIR}/cmake/external/emsdk/emsdk" ]]; then
  mkdir -p "${ORT_SRC_DIR}/cmake/external"
  rm -rf "${ORT_SRC_DIR}/cmake/external/emsdk"
  ln -sfn "${EMSDK}" "${ORT_SRC_DIR}/cmake/external/emsdk"
fi

ABS_OPS_CONFIG="$(cd "$(dirname "${OPS_CONFIG}")" && pwd)/$(basename "${OPS_CONFIG}")"
ACTIVE_OPS_CONFIG="${WORK_DIR}/active-ort-minimal-ops.config"
cp "${ABS_OPS_CONFIG}" "${ACTIVE_OPS_CONFIG}"

# Optional automated operator extraction from real downloaded .onnx models via
# ONNX Runtime's official create_reduced_build_config.py utility.
if [[ -n "${EXTRACT_MODELS_DIR}" ]]; then
  if [[ ! -d "${EXTRACT_MODELS_DIR}" ]]; then
    echo "[build-minimal-ort-wasm] Error: --extract-models-dir does not exist: ${EXTRACT_MODELS_DIR}" >&2
    exit 1
  fi
  EXTRACTED_CONFIG="${WORK_DIR}/extracted-ort-minimal-ops.config"
  EXTRACT_SCRIPT="${ORT_SRC_DIR}/tools/python/util/create_reduced_build_config.py"
  if [[ ! -f "${EXTRACT_SCRIPT}" ]]; then
    EXTRACT_SCRIPT="${ORT_SRC_DIR}/tools/ci_build/github/android/extract_ops_from_models.py"
  fi
  echo "[build-minimal-ort-wasm] Extracting exact ops from models in ${EXTRACT_MODELS_DIR}..."
  python3 "${EXTRACT_SCRIPT}" \
    --format ONNX \
    --enable_type_reduction \
    "${EXTRACT_MODELS_DIR}" \
    "${EXTRACTED_CONFIG}"
  cp "${EXTRACTED_CONFIG}" "${ACTIVE_OPS_CONFIG}"
  echo "[build-minimal-ort-wasm] Using extracted ops config: ${ACTIVE_OPS_CONFIG}"
fi

# Apply ONNX Runtime's standard global reduced-type directive (matching all 6 FluentRead local model families:
# PaddleOCR v6, LaMa, CTD, OPUS-MT q8, Kokoro v1.1 fp32/q4f16, Whisper).
# Keeps ALL 7 scalar types (bool, int8_t, uint8_t, int32_t, int64_t, float, MLFloat16) across EVERY operator
# while eliminating unused double/int16/uint16/uint32/uint64/bfloat16 kernel instantiations safely.
if ! grep -q '^!globally_allowed_types;' "${ACTIVE_OPS_CONFIG}"; then
  printf '\n!globally_allowed_types;bool,int8_t,uint8_t,int32_t,int64_t,float,MLFloat16\n' >> "${ACTIVE_OPS_CONFIG}"
fi

# Use ONNX Runtime Reduced Operator Kernel Build (WITHOUT --minimal_build, which
# would strip the protobuf .onnx parser and break all 6 standard .onnx model families).
# Omits WebNN (--use_webnn) which FluentRead does not use; preserves WebGPU unless --disable-webgpu is passed.
BUILD_SUFFIX="${VARIANT}"
if [[ "${DISABLE_WEBGPU}" == "1" ]]; then
  BUILD_SUFFIX="cpu"
fi
BUILD_DIR="${WORK_DIR}/build-${BUILD_SUFFIX}"
BUILD_ARGS=(
  --build_dir "${BUILD_DIR}"
  --config MinSizeRel
  --compile_no_warning_as_error
  --skip_submodule_sync
  --build_wasm
  --emsdk_version "${PINNED_EMSDK_VERSION}"
  --target onnxruntime_webassembly
  --disable_ml_ops
  --disable_generation_ops
  --disable_types string float4 float8 optional sparsetensor
  --disable_rtti
  --skip_tests
  --parallel "${PARALLEL_JOBS}"
  --include_ops_by_config "${ACTIVE_OPS_CONFIG}"
  --enable_reduced_operator_type_support
  --enable_wasm_simd
  --enable_wasm_threads
  --cmake_extra_defines
  "onnxruntime_BUILD_UNIT_TESTS=OFF"
  "CMAKE_CXX_STANDARD=20"
  # Keep -Oz for glue, protobuf, optimizer, and schema TUs; MLAS and CPU kernel targets override to -O3 below.
  "CMAKE_C_FLAGS_MINSIZEREL=-Oz -DNDEBUG"
  "CMAKE_CXX_FLAGS_MINSIZEREL=-Oz -DNDEBUG"
  "CMAKE_EXE_LINKER_FLAGS=-sDYNAMIC_EXECUTION=0"
)

if [[ "${OFFLINE}" == "1" ]]; then
  BUILD_ARGS+=(--cmake_extra_defines "FETCHCONTENT_FULLY_DISCONNECTED=ON")
fi
if command -v ninja >/dev/null 2>&1; then
  BUILD_ARGS+=(--cmake_generator Ninja)
fi

if [[ "${ENABLE_RELAXED_SIMD}" == "1" ]]; then
  BUILD_ARGS+=(--cmake_extra_defines "onnxruntime_ENABLE_WASM_RELAXED_SIMD=ON")
fi
if [[ "${DISABLE_WEBGPU}" != "1" ]]; then
  BUILD_ARGS+=(--use_webgpu)
  if [[ "${VARIANT}" == "jspi" ]]; then
    BUILD_ARGS+=(--enable_wasm_jspi)
  else
    # Asyncify is the default WebGPU mode when --enable_wasm_jspi is omitted.
    BUILD_ARGS+=(--enable_wasm_api_exception_catching)
  fi
else
  # Non-JSPI CPU-SIMD build uses API-level exception catching to avoid global
  # Emscripten JS invoke_* trampolines (~2 MB raw / ~600 KB compressed smaller).
  BUILD_ARGS+=(--enable_wasm_api_exception_catching)
fi

# On macOS arm64 without Java/Rosetta, Emscripten's bundled x86_64 native
# google-closure-compiler binary fails with EBADARCH (-86); omit --closure 1
# on that host (Emscripten still emits minified single-line ESM glue).
if [[ "$(uname -s)" == "Darwin" && "$(uname -m)" == "arm64" ]] && ! java -version >/dev/null 2>&1; then
  python3 - "${ORT_SRC_DIR}/cmake/onnxruntime_webassembly.cmake" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
if p.exists():
    txt = p.read_text(encoding="utf-8")
    if "      --closure 1\n" in txt:
        p.write_text(txt.replace("      --closure 1\n", ""), encoding="utf-8")
PY
fi

# Apply reproducible dead-schema, unused C-API table, ORT-format, and GPU-only transformer pruning
# while preserving 100% of operators in ACTIVE_OPS_CONFIG + core graph/optimizer helper ops.
python3 - "${ORT_SRC_DIR}" "${ACTIVE_OPS_CONFIG}" <<'PY'
import pathlib, re, sys

ort_src = pathlib.Path(sys.argv[1])
ops_cfg = pathlib.Path(sys.argv[2]).read_text(encoding="utf-8")

keep_ms = {"MemcpyFromHost", "MemcpyToHost", "FusedMatMul", "LayerNormalization", "Gelu", "Range"}
def strip_op_json(ops_field: str) -> list[str]:
    out = []
    cur = []
    depth = 0
    for ch in ops_field:
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
        elif ch == "," and depth == 0:
            token = "".join(cur).strip()
            if token:
                out.append(token)
            cur = []
        elif depth == 0:
            cur.append(ch)
    token = "".join(cur).strip()
    if token:
        out.append(token)
    return out
for line in ops_cfg.splitlines():
    s = line.strip()
    if s.startswith("com.microsoft;"):
        for op in strip_op_json(s.split(";", 2)[2]):
            keep_ms.add(op)

# 1. Prune unused com.microsoft op schemas in ms_opset.h
ms_h = ort_src / "onnxruntime" / "core" / "graph" / "contrib_ops" / "ms_opset.h"
if ms_h.exists():
    lines = ms_h.read_text(encoding="utf-8").splitlines(keepends=True)
    out = []
    pruned = 0
    for line in lines:
        m = re.match(r"^(\s*)fn\(GetOpSchema<ONNX_OPERATOR_SET_SCHEMA_CLASS_NAME\(Microsoft,\s*\d+,\s*([A-Za-z0-9_]+)\)>(\(\))\);\s*$", line)
        if m and m.group(2) not in keep_ms:
            out.append(f"{m.group(1)}// pruned ms schema: {m.group(2)}\n")
            pruned += 1
            continue
        out.append(line)
    if pruned:
        ms_h.write_text("".join(out), encoding="utf-8")

# 2. Prune unused C-API table slots in onnxruntime_c_api.cc (keeps every slot called by wasm/api.cc + func_kernel.h)
c_api = ort_src / "onnxruntime" / "core" / "session" / "onnxruntime_c_api.cc"
if c_api.exists():
    keep_api = {
        "AllocatorAlloc", "AllocatorFree", "AllocatorGetInfo", "GetAllocatorWithDefaultOptions",
        "ReleaseAllocator", "ReleaseEnv", "ReleaseMemoryInfo", "ReleaseThreadingOptions",
        "ReleaseTypeInfo", "ReleaseTensorTypeAndShapeInfo", "ReleaseStatus", "ReleaseSession",
        "ReleaseSessionOptions", "ReleaseRunOptions", "ReleaseValue", "ReleaseIoBinding",
        "GetBoundOutputNames", "GetBoundOutputValues", "GetMemoryInfoForInputs", "GetTensorMemoryInfo",
        "KernelContext_GetInputCount", "KernelContext_GetOutputCount", "KernelContext_GetInput",
        "KernelContext_GetOutput", "KernelContext_GetGPUComputeStream", "KernelContext_GetAllocator",
        "KernelContext_GetLogger", "KernelContext_ParallelFor",
    }
    for rel in ("onnxruntime/wasm/api.cc", "onnxruntime/core/framework/func_kernel.h"):
        p = ort_src / rel
        if not p.exists():
            continue
        t = p.read_text(encoding="utf-8")
        for pat in (
            r"GetApi\(\)\.([A-Za-z0-9_]+)",
            r"api->([A-Za-z0-9_]+)",
            r"CHECK_STATUS\(\s*([A-Za-z0-9_]+)",
            r"RETURN_ERROR_CODE_IF_ERROR\(\s*([A-Za-z0-9_]+)",
            r"RETURN_NULLPTR_IF_ERROR\(\s*([A-Za-z0-9_]+)",
            r"REGISTER_AUTO_RELEASE_HANDLE\(\s*([A-Za-z0-9_]+)",
        ):
            for m in re.finditer(pat, t):
                name = m.group(1)
                if pat.startswith("REGISTER_AUTO_RELEASE_HANDLE"):
                    keep_api.add("Release" + name)
                elif name != "ORT_API_NAME":
                    keep_api.add(name)
    txt = c_api.read_text(encoding="utf-8")
    m_tbl = re.search(r"static constexpr OrtApi ort_api_1_to_\d+\s*=\s*\{", txt)
    if m_tbl:
        start = m_tbl.start()
        end = txt.index("};", start) + 2
        block = txt[start:end]
        new_block = re.sub(
            r"&OrtApis::([A-Za-z0-9_]+)\s*,",
            lambda m: m.group(0) if m.group(1) in keep_api else f"nullptr, // pruned OrtApis::{m.group(1)}",
            block,
        )
        if new_block != block:
            c_api.write_text(txt[:start] + new_block + txt[end:], encoding="utf-8")

# Shared brace-matching helper to replace a C++ function body cleanly while skipping string literals.
def stub_cpp_fn(src: str, sig: str, body: str) -> str:
    if sig not in src:
        return src
    idx = src.index(sig)
    brace = src.index("{", idx)
    depth = 0
    i = brace
    in_str = False
    esc = False
    while i < len(src):
        ch = src[i]
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
        else:
            if ch == '"':
                in_str = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    return src[:brace + 1] + "\n" + body + "\n}" + src[i + 1:]
        i += 1
    return src

# 3. Stub .ort FlatBuffers SaveToOrtFormat/LoadOrtModel in inference_session.cc (FluentRead loads .onnx protobuf models)
is_cc = ort_src / "onnxruntime" / "core" / "session" / "inference_session.cc"
if is_cc.exists():
    txt = is_cc.read_text(encoding="utf-8")
    if "FLUENTREAD_NO_ORT_FORMAT" not in txt:
        save_sig = "common::Status InferenceSession::SaveToOrtFormat(const std::filesystem::path& filepath) const {"
        txt = stub_cpp_fn(
            txt,
            save_sig,
            '  ORT_UNUSED_PARAMETER(filepath);\n  return ORT_MAKE_STATUS(ONNXRUNTIME, NOT_IMPLEMENTED, "ORT format disabled in FluentRead minimal build");',
        )
        m_load = re.search(r"Status InferenceSession::LoadOrtModelWithLoader\s*\(", txt)
        if m_load:
            txt = stub_cpp_fn(
                txt,
                m_load.group(0),
                '  ORT_UNUSED_PARAMETER(load_ort_format_model_bytes);\n  return ORT_MAKE_STATUS(ONNXRUNTIME, NOT_IMPLEMENTED, "ORT format disabled in FluentRead minimal build");',
            )
        is_cc.write_text("// FLUENTREAD_NO_ORT_FORMAT\n" + txt, encoding="utf-8")

# 3b. Stub PluginExecutionProviderFactory in core/session/utils.cc and shared provider bridge in provider_bridge_ort.cc
utils_cc = ort_src / "onnxruntime" / "core" / "session" / "utils.cc"
if utils_cc.exists():
    utxt = utils_cc.read_text(encoding="utf-8")
    if "PluginExecutionProviderFactory>(" in utxt:
        utxt = re.sub(
            r"out\s*=\s*std::make_unique<PluginExecutionProviderFactory>\([^;]*\)\s*;",
            'return ORT_MAKE_STATUS(ONNXRUNTIME, NOT_IMPLEMENTED, "Plugin EP disabled in minimal WASM");',
            utxt,
        )
        utils_cc.write_text(utxt, encoding="utf-8")

pb_cc = ort_src / "onnxruntime" / "core" / "session" / "provider_bridge_ort.cc"
if pb_cc.exists():
    ptxt = pb_cc.read_text(encoding="utf-8")
    if "FLUENTREAD_NO_SHARED_PROVIDER_BRIDGE" not in ptxt:
        ptxt = ptxt.replace("} g_provider_host;", "}; /* pruned g_provider_host */", 1)
        ptxt = ptxt.replace(
            "PProvider_SetHost(&g_provider_host);",
            'return ORT_MAKE_STATUS(ONNXRUNTIME, NOT_IMPLEMENTED, "Shared provider bridge disabled in minimal WASM");',
            1,
        )
        pb_cc.write_text("// FLUENTREAD_NO_SHARED_PROVIDER_BRIDGE\n" + ptxt, encoding="utf-8")

# 4. Prune strictly dead / CUDA-only / DML-only / disabled-op transformers in graph_transformer_utils.cc
gt_cc = ort_src / "onnxruntime" / "core" / "optimizer" / "graph_transformer_utils.cc"
if gt_cc.exists():
    gtxt = gt_cc.read_text(encoding="utf-8")
    if "FLUENTREAD_PRUNED_TRANSFORMERS" not in gtxt:
        for dl in (
            "rules.push_back(std::make_unique<LabelEncoderFusion>());",
            "transformers.emplace_back(std::make_unique<ConvActivationFusion>(cpu_acl_js_webgpu_eps));",
            "transformers.emplace_back(std::make_unique<AttentionFusion>(cpu_acl_cuda_dml_eps));",
            "transformers.emplace_back(std::make_unique<EmbedLayerNormFusion>(cpu_acl_cuda_dml_eps));",
            "transformers.emplace_back(std::make_unique<GroupQueryAttentionFusion>(cuda_eps));",
            "transformers.emplace_back(std::make_unique<QuickGeluFusion>(cpu_acl_cuda_dml_eps));",
            "transformers.emplace_back(std::make_unique<GeluApproximation>(cpu_cuda_eps));",
            "transformers.emplace_back(std::make_unique<BiasSoftmaxFusion>(cpu_cuda_eps));",
            "transformers.emplace_back(std::make_unique<BiasDropoutFusion>(cuda_eps));",
            "transformers.emplace_back(std::make_unique<MatMulActivationFusion>(dml_ep));",
            "transformers.emplace_back(std::make_unique<NchwcTransformer>());",
            "transformers.emplace_back(std::make_unique<ConvAddActivationFusion>(cpu_ep));",
            "transformers.emplace_back(std::make_unique<GemmActivationFusion>(cpu_ep));",
        ):
            gtxt = gtxt.replace(dl, f"/* pruned: {dl} */")
        gtxt = re.sub(
            r"auto nhwc_transformer = std::make_unique<NhwcTransformer>\([\s\S]*?if \(nhwc_transformer->IsActive\(\)\) \{\s*transformers\.emplace_back\(std::move\(nhwc_transformer\)\);\s*\}",
            "/* pruned NhwcTransformer (NHWC ops disabled) */",
            gtxt,
        )
        gtxt = re.sub(
            r"transformers\.emplace_back\(std::make_unique<QDQSelectorActionTransformer>\([\s\S]*?\)\);",
            "/* pruned QDQSelectorActionTransformer (QLinear ops disabled) */",
            gtxt,
        )
        gt_cc.write_text("// FLUENTREAD_PRUNED_TRANSFORMERS\n" + gtxt, encoding="utf-8")

# 5. Browser-unused non-op subsystem pruning (ZERO operator/dtype/fusion impact):
#    - Eliminate nlohmann::json (~47 KB CODE) from disk/metadata JSON config parsers
#    - Prune NHWC-only TransposeOptimizer/TransformLayoutForEP (~61 KB, CPU EP is NCHW),
#      dead Internal_NHWC_ONNX opset, CustomOpRegistry (~19 KB), PluginEP (~29 KB),
#      and __FILE__/__PRETTY_FUNCTION__ path/signature metadata in ORT_WHERE (~100 KB).
#    Note: OpSet_ONNX_Deprecated, all 7 global scalar types across every op, and all
#    kOnnxDomain v1..16 + v17+ LayerNormalization/SimplifiedLayerNormalization fusion kernels are preserved intact!
ap_cc = ort_src / "onnxruntime" / "core" / "framework" / "allocation_planner.cc"
if ap_cc.exists():
    apt = ap_cc.read_text(encoding="utf-8")
    if "FLUENTREAD_NO_JSON_PARTITIONER" not in apt:
        apt = stub_cpp_fn(apt, "void DeviceBasedPartitioner::Initialize() {", "  return;")
        apt = stub_cpp_fn(apt, "void DeviceBasedPartitioner::SaveConfig() const {", "  return;")
        apt = stub_cpp_fn(
            apt,
            "std::unique_ptr<IGraphPartitioner> IGraphPartitioner::CreateGraphPartitioner(const logging::Logger& logger,\n                                                                             const PathString& config_file) {",
            "  return std::make_unique<DeviceBasedPartitioner>(logger, config_file);",
        )
        ap_cc.write_text("// FLUENTREAD_NO_JSON_PARTITIONER\n" + apt, encoding="utf-8")

isu_cc = ort_src / "onnxruntime" / "core" / "session" / "inference_session_utils.cc"
if isu_cc.exists():
    ist = isu_cc.read_text(encoding="utf-8")
    if "FLUENTREAD_NO_JSON_CONFIG" not in ist:
        ist = stub_cpp_fn(ist, "Status JsonConfigParser::ParseOrtConfigJsonInModelProto(const ONNX_NAMESPACE::ModelProto& model_proto) {", "  ORT_UNUSED_PARAMETER(model_proto);\n  is_model_checked_for_ort_config_json_ = true;\n  is_ort_config_json_available_ = false;\n  return Status::OK();")
        ist = stub_cpp_fn(ist, "Status JsonConfigParser::ParseSessionOptionsFromModelProto(SessionOptions& session_options) {", "  ORT_UNUSED_PARAMETER(session_options);\n  return Status::OK();")
        ist = stub_cpp_fn(ist, "Status ParseTuningResultsFromModelMetadata(const onnxruntime::ModelMetadata& metadata,", "  ORT_UNUSED_PARAMETER(metadata); ORT_UNUSED_PARAMETER(results); ORT_UNUSED_PARAMETER(logger);\n  return Status::OK();")
        isu_cc.write_text("// FLUENTREAD_NO_JSON_CONFIG\n" + ist, encoding="utf-8")

# 5d. Prune TransposeOptimizer (~61 KB), dead NHWC/Deprecated opsets (~14 KB), CustomOpRegistry (~19 KB), PluginEP (~29 KB)
if gt_cc.exists():
    gtxt = gt_cc.read_text(encoding="utf-8")
    if "FLUENTREAD_NO_TRANSPOSE_OPT" not in gtxt:
        gtxt = re.sub(
            r"transformers\.emplace_back\(std::make_unique<TransposeOptimizer>\([^;]*\)\);",
            "/* pruned TransposeOptimizer (NCHW CPU-only minimal WASM) */",
            gtxt,
        )
        gt_cc.write_text("// FLUENTREAD_NO_TRANSPOSE_OPT\n" + gtxt, encoding="utf-8")

env_cc = ort_src / "onnxruntime" / "core" / "session" / "environment.cc"
if env_cc.exists():
    evt = env_cc.read_text(encoding="utf-8")
    if "FLUENTREAD_NO_NHWC_OPSET" not in evt:
        evt = evt.replace(
            "RegisterOpSetSchema<internal_nhwc_onnx::OpSet_Internal_NHWC_ONNX>();",
            "// pruned OpSet_Internal_NHWC_ONNX",
        )
        env_cc.write_text("// FLUENTREAD_NO_NHWC_OPSET\n" + evt, encoding="utf-8")

if is_cc.exists():
    txt = is_cc.read_text(encoding="utf-8")
    if "FLUENTREAD_NO_CUSTOM_OPS" not in txt:
        txt = stub_cpp_fn(
            txt,
            "common::Status InferenceSession::AddCustomOpDomains(gsl::span<OrtCustomOpDomain* const> op_domains) {",
            '  if (op_domains.empty()) return Status::OK();\n  return ORT_MAKE_STATUS(ONNXRUNTIME, NOT_IMPLEMENTED, "Custom ops disabled in minimal WASM");',
        )
        is_cc.write_text("// FLUENTREAD_NO_CUSTOM_OPS\n" + txt, encoding="utf-8")

ppc_cc = ort_src / "onnxruntime" / "core" / "session" / "provider_policy_context.cc"
if ppc_cc.exists():
    ppt = ppc_cc.read_text(encoding="utf-8")
    if "FLUENTREAD_NO_PLUGIN_EP" not in ppt:
        ppt = re.sub(
            r"PluginExecutionProviderFactory factory\([^;]*\);\s*std::unique_ptr<PluginExecutionProvider> plugin_ep;\s*ORT_RETURN_IF_ERROR\(factory\.CreatePluginExecutionProvider\([^;]*\)\);\s*ep = std::move\(plugin_ep\);",
            'return ORT_MAKE_STATUS(ONNXRUNTIME, NOT_IMPLEMENTED, "Plugin EP disabled in minimal WASM");',
            ppt,
        )
        ppc_cc.write_text("// FLUENTREAD_NO_PLUGIN_EP\n" + ppt, encoding="utf-8")

# 5e. Round 12: stub NHWC TransformLayoutForEP (CPU EP is NCHW; eliminates ~61 KB onnx_transpose_optimization)
#     and strip __FILE__/__PRETTY_FUNCTION__ debug location strings in ORT_WHERE (~100 KB .rodata + CODE;
#     preserves all runtime error messages and improves build path reproducibility).
lt_cc = ort_src / "onnxruntime" / "core" / "optimizer" / "layout_transformation" / "layout_transformation.cc"
if lt_cc.exists():
    ltt = lt_cc.read_text(encoding="utf-8")
    if "FLUENTREAD_NO_NHWC_LAYOUT_XFORM" not in ltt:
        ltt = stub_cpp_fn(
            ltt,
            "Status TransformLayoutForEP(Graph& graph, bool& modified, const IExecutionProvider& execution_provider,",
            "  ORT_UNUSED_PARAMETER(graph);\n  ORT_UNUSED_PARAMETER(execution_provider);\n  ORT_UNUSED_PARAMETER(cpu_allocator);\n  ORT_UNUSED_PARAMETER(debug_graph_fn);\n  modified = false;\n  return Status::OK();",
        )
        lt_cc.write_text("// FLUENTREAD_NO_NHWC_LAYOUT_XFORM\n" + ltt, encoding="utf-8")

common_h = ort_src / "include" / "onnxruntime" / "core" / "common" / "common.h"
if common_h.exists():
    cht = common_h.read_text(encoding="utf-8")
    if "FLUENTREAD_COMPACT_ORT_WHERE" not in cht:
        cht = cht.replace(
            "#define ORT_WHERE ::onnxruntime::CodeLocation(__FILE__, __LINE__, static_cast<const char*>(__FUNCTION__))",
            "// FLUENTREAD_COMPACT_ORT_WHERE\n#define ORT_WHERE ::onnxruntime::CodeLocation(\"\", 0, \"\")",
            1,
        )
        cht = cht.replace(
            "#define ORT_WHERE_WITH_STACK \\\n  ::onnxruntime::CodeLocation(__FILE__, __LINE__, static_cast<const char*>(__PRETTY_FUNCTION__), ::onnxruntime::GetStackTrace())",
            "#define ORT_WHERE_WITH_STACK ::onnxruntime::CodeLocation(\"\", 0, \"\")",
            1,
        )
        common_h.write_text(cht, encoding="utf-8")
# 5f. Compile MLAS and CPU kernel targets with -O3 in MinSizeRel while keeping -Oz for glue/schema/protobuf TUs.
cmake_root = ort_src / "cmake" / "CMakeLists.txt"
if cmake_root.exists():
    cml = cmake_root.read_text(encoding="utf-8")
    if "FLUENTREAD_MLAS_KERNELS_O3" not in cml:
        cmake_root.write_text(
            cml
            + "\n# FLUENTREAD_MLAS_KERNELS_O3\n"
            + "foreach(_fr_o3_target onnxruntime_mlas onnxruntime_providers)\n"
            + "  if(TARGET ${_fr_o3_target})\n"
            + "    target_compile_options(${_fr_o3_target} PRIVATE $<$<CONFIG:MinSizeRel>:-O3>)\n"
            + "  endif()\n"
            + "endforeach()\n",
            encoding="utf-8",
        )
PY

echo "[build-minimal-ort-wasm] Configuring ONNX Runtime WASM (${VARIANT})..."
"${ORT_SRC_DIR}/build.sh" --update "${BUILD_ARGS[@]}"

# Prune ONNX schema Attr/TypeConstraint docstrings (under __ONNX_NO_DOC_STRINGS) and unused ai.onnx op schemas
python3 - "${BUILD_DIR}/MinSizeRel/_deps/onnx-src" "${ACTIVE_OPS_CONFIG}" <<'PY'
import pathlib, re, sys

onnx_src = pathlib.Path(sys.argv[1])
if not onnx_src.exists():
    sys.exit(0)
ops_cfg = pathlib.Path(sys.argv[2]).read_text(encoding="utf-8")
keep_onnx = {"Constant", "ConstantOfShape", "Identity", "Cast", "Dropout", "MemcpyFromHost", "MemcpyToHost"}
def strip_op_json_onnx(ops_field: str) -> list[str]:
    out = []
    cur = []
    depth = 0
    for ch in ops_field:
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
        elif ch == "," and depth == 0:
            token = "".join(cur).strip()
            if token:
                out.append(token)
            cur = []
        elif depth == 0:
            cur.append(ch)
    token = "".join(cur).strip()
    if token:
        out.append(token)
    return out
for line in ops_cfg.splitlines():
    s = line.strip()
    if s.startswith("ai.onnx;"):
        for op in strip_op_json_onnx(s.split(";", 2)[2]):
            keep_onnx.add(op)

schema_cc = onnx_src / "onnx" / "defs" / "schema.cc"
if schema_cc.exists():
    s_txt = schema_cc.read_text(encoding="utf-8")
    if "FLUENTREAD_NO_ATTR_DOC" not in s_txt:
        s_txt = s_txt.replace(
            "OpSchema& OpSchema::Attr(std::string name, std::string description, AttributeProto::AttributeType type, bool required) {\n  Attr(Attribute{std::move(name), std::move(description), type, required});",
            "// FLUENTREAD_NO_ATTR_DOC\nOpSchema& OpSchema::Attr(std::string name, std::string description, AttributeProto::AttributeType type, bool required) {\n#ifdef __ONNX_NO_DOC_STRINGS\n  (void)description; Attr(Attribute{std::move(name), std::string(), type, required});\n#else\n  Attr(Attribute{std::move(name), std::move(description), type, required});\n#endif",
        )
        s_txt = s_txt.replace(
            "OpSchema& OpSchema::Attr(const char* name, const char* description, AttributeProto::AttributeType type, bool required) {\n  return Attr(std::string(name), std::string(description), type, required);",
            "OpSchema& OpSchema::Attr(const char* name, const char* description, AttributeProto::AttributeType type, bool required) {\n#ifdef __ONNX_NO_DOC_STRINGS\n  (void)description; return Attr(std::string(name), std::string(), type, required);\n#else\n  return Attr(std::string(name), std::string(description), type, required);\n#endif",
        )
        s_txt = s_txt.replace(
            "  return Attr(std::string(name), std::string(description), type, std::string(defaultValue));",
            "#ifdef __ONNX_NO_DOC_STRINGS\n  (void)description; return Attr(std::string(name), std::string(), type, std::string(defaultValue));\n#else\n  return Attr(std::string(name), std::string(description), type, std::string(defaultValue));\n#endif",
        )
        s_txt = s_txt.replace(
            "    return Attr(std::string(name), std::string(description), attr_type, default_value);",
            "    return Attr(std::string(name), std::string(), attr_type, default_value);",
        )
        s_txt = s_txt.replace(
            "    Attr(Attribute(std::move(name), std::move(description), std::move(a)));",
            "    (void)description; Attr(Attribute(std::move(name), std::string(), std::move(a)));",
        )
        s_txt = s_txt.replace(
            "  type_constraints_.emplace(type_str, std::make_pair(d, description));\n  type_constraint_params_.emplace_back(std::move(type_str), std::move(constraints), std::move(description));",
            "#ifdef __ONNX_NO_DOC_STRINGS\n  (void)description;\n  type_constraints_.emplace(type_str, std::make_pair(d, std::string()));\n  type_constraint_params_.emplace_back(std::move(type_str), std::move(constraints), std::string());\n#else\n  type_constraints_.emplace(type_str, std::make_pair(d, description));\n  type_constraint_params_.emplace_back(std::move(type_str), std::move(constraints), std::move(description));\n#endif",
        )
        s_txt = s_txt.replace(
            "  return TypeConstraint(std::string(type_str), constraints_vector, std::string(description));",
            "#ifdef __ONNX_NO_DOC_STRINGS\n  (void)description; return TypeConstraint(std::string(type_str), constraints_vector, std::string());\n#else\n  return TypeConstraint(std::string(type_str), constraints_vector, std::string(description));\n#endif",
        )
        schema_cc.write_text(s_txt, encoding="utf-8")

opsets_h = onnx_src / "onnx" / "defs" / "operator_sets.h"
if opsets_h.exists():
    import collections
    lines = opsets_h.read_text(encoding="utf-8").splitlines(keepends=True)
    pat = re.compile(r"^(\s*)fn\(GetOpSchema<ONNX_OPERATOR_SET_SCHEMA_CLASS_NAME\(Onnx,\s*(\d+),\s*([A-Za-z0-9_]+)\)>(\(\))\);\s*$")
    by_op = collections.defaultdict(list)
    for line in lines:
        m = pat.match(line)
        if m and m.group(3) in keep_onnx:
            by_op[m.group(3)].append(int(m.group(2)))
    keep_pairs = set()
    for op, vers in by_op.items():
        for v in vers:
            if 1 <= v <= 21:
                keep_pairs.add((op, v))
    out = []
    pruned = 0
    for line in lines:
        m = pat.match(line)
        if m and (m.group(3), int(m.group(2))) not in keep_pairs:
            out.append(f"{m.group(1)}// pruned schema: {m.group(3)} v{m.group(2)}\n")
            pruned += 1
            continue
        out.append(line)
    if pruned:
        opsets_h.write_text("".join(out), encoding="utf-8")
PY

echo "[build-minimal-ort-wasm] Building ONNX Runtime WASM (${VARIANT})..."
# Stub write-only protobuf _InternalSerialize / ByteSizeLong on generated onnx*.pb.cc after configure/first build pass
# (browser ONNX Runtime only deserializes .onnx models and never serializes protobuf back to wire format).
"${ORT_SRC_DIR}/build.sh" --build "${BUILD_ARGS[@]}" --target onnx_proto || true
python3 - "${BUILD_DIR}/MinSizeRel/_deps/onnx-build/onnx" <<'PY'
import pathlib, re, sys
pb_dir = pathlib.Path(sys.argv[1])
if not pb_dir.exists():
    sys.exit(0)
def stub_all(src: str, sig_pat: str, body: str) -> str:
    pos = 0
    out = []
    for m in re.finditer(sig_pat, src, flags=re.MULTILINE):
        if m.start() < pos:
            continue
        brace = src.find("{", m.end() - 1)
        if brace < 0:
            continue
        depth = 0
        i = brace
        in_str = False
        esc = False
        while i < len(src):
            ch = src[i]
            if in_str:
                if esc: esc = False
                elif ch == "\\": esc = True
                elif ch == '"': in_str = False
            else:
                if ch == '"': in_str = True
                elif ch == "{": depth += 1
                elif ch == "}":
                    depth -= 1
                    if depth == 0:
                        break
            i += 1
        if depth != 0:
            continue
        out.append(src[pos:brace + 1])
        out.append("\n" + body + "\n}")
        pos = i + 1
    out.append(src[pos:])
    return "".join(out)
for name in ("onnx-ml.pb.cc", "onnx-operators-ml.pb.cc", "onnx-data.pb.cc"):
    p = pb_dir / name
    if not p.exists():
        continue
    t = p.read_text(encoding="utf-8")
    if "FLUENTREAD_NO_PB_SERIALIZE" in t:
        continue
    t = stub_all(t, r"^(?:::)?uint8_t\*\s+[A-Za-z0-9_:]+::_InternalSerialize\s*\([\s\S]*?\)\s*const\s*\{", "  (void)stream; return target;")
    t = stub_all(t, r"^(?:::)?size_t\s+[A-Za-z0-9_:]+::ByteSizeLong\s*\(\s*\)\s*const\s*\{", "  return 0;")
    t = stub_all(t, r"^const char\*\s+(?:TrainingInfoProto|SparseTensorProto|TypeProto_Sequence|TypeProto_Map|TypeProto_Optional|TypeProto_SparseTensor|SequenceProto|MapProto|OptionalProto|NodeDeviceConfigurationProto|ShardingSpecProto|ShardedDimProto|SimpleShardedDimProto)::_InternalParse\s*\([\s\S]*?\)\s*\{", "  (void)ctx; return ptr;")
    p.write_text("// FLUENTREAD_NO_PB_SERIALIZE\n" + t, encoding="utf-8")
PY
"${ORT_SRC_DIR}/build.sh" --build "${BUILD_ARGS[@]}"

ARTIFACT_DIR="${BUILD_DIR}/MinSizeRel"
MJS_NAME="ort-wasm-simd-threaded.${VARIANT}.mjs"
WASM_NAME="ort-wasm-simd-threaded.${VARIANT}.wasm"
if [[ "${DISABLE_WEBGPU}" == "1" ]]; then
  BUILT_MJS="${ARTIFACT_DIR}/ort-wasm-simd-threaded.mjs"
  BUILT_WASM="${ARTIFACT_DIR}/ort-wasm-simd-threaded.wasm"
else
  BUILT_MJS="${ARTIFACT_DIR}/${MJS_NAME}"
  BUILT_WASM="${ARTIFACT_DIR}/${WASM_NAME}"
fi

if [[ ! -f "${BUILT_MJS}" || ! -f "${BUILT_WASM}" ]]; then
  echo "[build-minimal-ort-wasm] Build completed but expected outputs were not found in ${ARTIFACT_DIR}" >&2
  ls -la "${ARTIFACT_DIR}" >&2 || true
  exit 1
fi

cp "${BUILT_MJS}" "${OUTPUT_DIR}/${MJS_NAME}"

# Enforce MV3 CSP compliance on the built Emscripten glue (.mjs).
node -e '
const fs = require("node:fs");
const src = fs.readFileSync(process.argv[1], "utf8");
const bad = /(?<![.\w$])(?:eval\s*\(|new\s+Function\b|Function\s*\()/u.exec(src);
if (bad) {
  console.error(`[build-minimal-ort-wasm] CSP violation in ${process.argv[1]}: found "${bad[0]}"`);
  process.exit(1);
}
' "${OUTPUT_DIR}/${MJS_NAME}"

if [[ "${SKIP_WASM_OPT}" == "1" ]]; then
  cp "${BUILT_WASM}" "${OUTPUT_DIR}/${WASM_NAME}"
else
  # Use -O2 (not -Oz --converge) so Binaryen preserves -O3 MLAS SIMD kernel unrolling and layout.
  WASM_OPT_FLAGS=(
    -O2
    --low-memory-unused
    --strip-debug
    --strip-producers
    --enable-simd
    --enable-threads
    --enable-bulk-memory
    --enable-sign-ext
    --enable-mutable-globals
    --enable-nontrapping-float-to-int
    --enable-exception-handling
    --enable-reference-types
    --enable-multivalue
  )
  if [[ "${ENABLE_RELAXED_SIMD}" == "1" ]]; then
    WASM_OPT_FLAGS+=(--enable-relaxed-simd)
  fi
  echo "[build-minimal-ort-wasm] Optimizing ${WASM_NAME} with wasm-opt -O2..."
  wasm-opt "${WASM_OPT_FLAGS[@]}" "${BUILT_WASM}" -o "${OUTPUT_DIR}/${WASM_NAME}"
fi

# Emit SHA-256 + byte comparison manifest consumed by resolveOverrideOnnxWasmPair().
node -e '
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const {createRequire} = require("node:module");

const [outputDir, variant, abiVersion, mjsName, wasmName, projectRoot] = process.argv.slice(1);
const mjsBuf = fs.readFileSync(path.join(outputDir, mjsName));
const wasmBuf = fs.readFileSync(path.join(outputDir, wasmName));
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const deflate9 = (buf) => zlib.deflateRawSync(buf, {level: 9}).byteLength;

let stockComparison = null;
try {
  const req = createRequire(path.join(projectRoot, "package.json"));
  const tfKokoro = createRequire(req.resolve("@huggingface/transformers-kokoro"));
  const ortDist = path.dirname(tfKokoro.resolve("onnxruntime-web/webgpu"));
  const stockBuf = fs.readFileSync(path.join(ortDist, wasmName));
  const stockDeflate = deflate9(stockBuf);
  const minimalDeflate = deflate9(wasmBuf);
  stockComparison = {
    stockBytes: stockBuf.byteLength,
    minimalBytes: wasmBuf.byteLength,
    savedBytes: stockBuf.byteLength - wasmBuf.byteLength,
    stockDeflate9Bytes: stockDeflate,
    minimalDeflate9Bytes: minimalDeflate,
    savedDeflate9Bytes: stockDeflate - minimalDeflate,
  };
} catch {
  // Stock npm comparison is optional in isolated builder containers.
}

const manifest = {
  schemaVersion: 1,
  target: `onnx-${variant}`,
  abiVersion,
  builtAt: new Date().toISOString(),
  files: {
    [mjsName]: {sha256: sha(mjsBuf), bytes: mjsBuf.byteLength},
    [wasmName]: {sha256: sha(wasmBuf), bytes: wasmBuf.byteLength, deflate9Bytes: deflate9(wasmBuf)},
  },
  stockComparison,
};
const serialized = JSON.stringify(manifest, null, 2) + "\n";
fs.writeFileSync(path.join(outputDir, `minimal-wasm-manifest.onnx-${variant}.json`), serialized);
fs.writeFileSync(path.join(outputDir, "minimal-wasm-manifest.json"), serialized);
' "${OUTPUT_DIR}" "${VARIANT}" "${ORT_LOCKED_VERSION}" "${MJS_NAME}" "${WASM_NAME}" "${PROJECT_ROOT}"

echo "[build-minimal-ort-wasm] Verifying built binary..."
VERIFY_TARGET="onnx-${VARIANT}"
if [[ "${DISABLE_WEBGPU}" == "1" ]]; then
  VERIFY_TARGET="onnx-asyncify"
fi
node "${PROJECT_ROOT}/scripts/wasm/verify-minimal-wasm.mjs" \
  --target "${VERIFY_TARGET}" \
  --strict \
  "${OUTPUT_DIR}/${WASM_NAME}"

echo "[build-minimal-ort-wasm] Done: ${OUTPUT_DIR}/${WASM_NAME}"
