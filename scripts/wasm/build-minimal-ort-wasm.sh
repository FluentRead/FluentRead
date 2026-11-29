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
WORK_DIR="/tmp/fluentread-ort-minimal-build"
OPS_CONFIG="${PROJECT_ROOT}/scripts/wasm/ort-minimal-ops.config"
EXTRACT_MODELS_DIR=""
SKIP_WASM_OPT="0"
PARALLEL_JOBS="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)"

usage() {
  cat <<EOF
Usage: $(basename "$0") --variant <jspi|asyncify> [options]

Options:
  --variant <jspi|asyncify>       Required target WebAssembly variant
  --commit <sha>                  Override ORT commit (default: ${ORT_UPSTREAM_COMMIT})
  --output-dir <dir>              Destination directory (default: ${OUTPUT_DIR})
  --work-dir <dir>                Scratch build directory (default: ${WORK_DIR})
  --ops-config <path>             Operator config file (default: ${OPS_CONFIG})
  --extract-models-dir <dir>      Optional directory containing downloaded .onnx files;
                                  runs ONNX Runtime's create_reduced_build_config.py
                                  to regenerate exact ops config before compilation
  --jobs <n>                      Parallel build jobs (default: ${PARALLEL_JOBS})
  --skip-wasm-opt                 Skip Binaryen wasm-opt -Oz post-processing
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
ORT_SRC_DIR="${WORK_DIR}/onnxruntime"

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

ACTIVE_OPS_CONFIG="$(cd "$(dirname "${OPS_CONFIG}")" && pwd)/$(basename "${OPS_CONFIG}")"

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
  ACTIVE_OPS_CONFIG="${EXTRACTED_CONFIG}"
  echo "[build-minimal-ort-wasm] Using extracted ops config: ${ACTIVE_OPS_CONFIG}"
fi

# Use ONNX Runtime Reduced Operator Kernel Build (WITHOUT --minimal_build, which
# would strip the protobuf .onnx parser and break all 6 standard .onnx model families).
BUILD_DIR="${WORK_DIR}/build-${VARIANT}"
BUILD_ARGS=(
  --build_dir "${BUILD_DIR}"
  --config MinSizeRel
  --build_wasm
  --disable_ml_ops
  --disable_rtti
  --skip_tests
  --parallel "${PARALLEL_JOBS}"
  --include_ops_by_config "${ACTIVE_OPS_CONFIG}"
  --enable_reduced_operator_type_support
  --enable_wasm_simd
  --enable_wasm_threads
  --use_webgpu
  --cmake_extra_defines
  "onnxruntime_BUILD_UNIT_TESTS=OFF"
  "CMAKE_EXE_LINKER_FLAGS=-sDYNAMIC_EXECUTION=0"
)

if [[ "${VARIANT}" == "jspi" ]]; then
  BUILD_ARGS+=(--enable_wasm_jspi)
else
  BUILD_ARGS+=(--enable_wasm_asyncify)
fi

echo "[build-minimal-ort-wasm] Building ONNX Runtime WASM (${VARIANT})..."
"${ORT_SRC_DIR}/build.sh" "${BUILD_ARGS[@]}"

ARTIFACT_DIR="${BUILD_DIR}/MinSizeRel"
MJS_NAME="ort-wasm-simd-threaded.${VARIANT}.mjs"
WASM_NAME="ort-wasm-simd-threaded.${VARIANT}.wasm"
BUILT_MJS="${ARTIFACT_DIR}/${MJS_NAME}"
BUILT_WASM="${ARTIFACT_DIR}/${WASM_NAME}"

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
  WASM_OPT_FLAGS=(
    -Oz
    --strip-debug
    --strip-producers
    --enable-simd
    --enable-threads
    --enable-bulk-memory
    --enable-sign-ext
    --enable-mutable-globals
    --enable-nontrapping-float-to-int
    --enable-reference-types
    --enable-multivalue
  )
  echo "[build-minimal-ort-wasm] Optimizing ${WASM_NAME} with wasm-opt -Oz..."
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
node "${PROJECT_ROOT}/scripts/wasm/verify-minimal-wasm.mjs" \
  --target "onnx-${VARIANT}" \
  --strict \
  "${OUTPUT_DIR}/${WASM_NAME}"

echo "[build-minimal-ort-wasm] Done: ${OUTPUT_DIR}/${WASM_NAME}"
