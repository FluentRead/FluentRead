#!/usr/bin/env bash
set -euo pipefail

# Reproducible Tier 2B Minimal wllama WebAssembly Builder for FluentRead.
# Pins @wllama/wllama@3.6.1 (EMSDK 4.0.20, Dawn v20260317.182325), switches to
# -Oz + wasm-opt -Oz without debug/source-map metadata, and prunes unused
# llama.cpp model architectures (patching both models/CMakeLists.txt and
# llama-model.cpp dispatch) while keeping Hunyuan/Llama GGUF support and full
# Emscripten import ABI compatibility with stock wllama.worker.js.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

WLLAMA_VERSION="3.6.1"
WLLAMA_UPSTREAM_REPO="https://github.com/ngxson/wllama.git"
WLLAMA_UPSTREAM_TAG="v3.6.1"
PINNED_EMSDK_VERSION="4.0.20"
DAWN_TAG="v20260317.182325"

OUTPUT_DIR="${PROJECT_ROOT}/.wxt/minimal-wasm/wllama"
WORK_DIR="/tmp/fluentread-wllama-minimal-build"
THREAD_MODE="stock"
ENABLE_WEBGPU="1"
SKIP_WASM_OPT="0"
PARALLEL_JOBS="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)"

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Options:
  --output-dir <dir>              Destination directory (default: ${OUTPUT_DIR})
  --work-dir <dir>                Scratch build directory (default: ${WORK_DIR})
  --threads <single|multi>        Thread build profile (default: ${THREAD_MODE})
  --disable-webgpu                Build CPU-only wllama.wasm (smaller, disables n_gpu_layers)
  --jobs <n>                      Parallel build jobs (default: ${PARALLEL_JOBS})
  --skip-wasm-opt                 Skip Binaryen wasm-opt -Oz post-processing
  -h, --help                      Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --output-dir)
      OUTPUT_DIR="${2:-}"
      shift 2
      ;;
    --work-dir)
      WORK_DIR="${2:-}"
      shift 2
      ;;
    --threads)
      THREAD_MODE="${2:-}"
      shift 2
      ;;
    --disable-webgpu)
      ENABLE_WEBGPU="0"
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
      echo "[build-minimal-wllama-wasm] Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "${THREAD_MODE}" != "stock" && "${THREAD_MODE}" != "single" && "${THREAD_MODE}" != "multi" ]]; then
  echo "[build-minimal-wllama-wasm] Error: --threads must be 'stock', 'single', or 'multi'." >&2
  exit 1
fi

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "[build-minimal-wllama-wasm] Missing required tool: $1" >&2
    exit 1
  fi
}

require_cmd git
require_cmd python3
require_cmd cmake
require_cmd emcmake
require_cmd emmake
require_cmd emcc
require_cmd curl
require_cmd node
if [[ "${SKIP_WASM_OPT}" != "1" ]]; then
  require_cmd wasm-opt
fi

echo "[build-minimal-wllama-wasm] Locked @wllama/wllama: ${WLLAMA_VERSION} (tag ${WLLAMA_UPSTREAM_TAG})"
echo "[build-minimal-wllama-wasm] Recommended EMSDK:     ${PINNED_EMSDK_VERSION} (active: $(emcc --version | head -n 1))"
echo "[build-minimal-wllama-wasm] Thread profile:        ${THREAD_MODE}, WebGPU=${ENABLE_WEBGPU}"

mkdir -p "${WORK_DIR}" "${OUTPUT_DIR}"
WLLAMA_SRC_DIR="${WORK_DIR}/wllama"

if [[ ! -d "${WLLAMA_SRC_DIR}/.git" ]]; then
  git clone --depth 1 --branch "${WLLAMA_UPSTREAM_TAG}" --recurse-submodules --shallow-submodules \
    "${WLLAMA_UPSTREAM_REPO}" "${WLLAMA_SRC_DIR}"
else
  git -C "${WLLAMA_SRC_DIR}" fetch --depth 1 origin "refs/tags/${WLLAMA_UPSTREAM_TAG}:refs/tags/${WLLAMA_UPSTREAM_TAG}"
  git -C "${WLLAMA_SRC_DIR}" checkout --force --detach "${WLLAMA_UPSTREAM_TAG}"
  git -C "${WLLAMA_SRC_DIR}" submodule update --init --depth 1 --recursive
fi

# Reproducibly patch CMakeLists.txt & llama.cpp model registry for FluentRead:
# 1. Remove -gsource-map / --emit-symbol-map (strips debug metadata & sourceMappingURL).
# 2. Switch -O3 to -Oz for smaller code size while preserving -msimd128 and stock Emscripten import ABI.
# 3. Remove multimodal mtmd target ONLY if wllama cpp/ sources have zero mtmd references (safe link guard).
# 4. Prune unused llama.cpp architectures in BOTH src/models/CMakeLists.txt and src/llama-model.cpp
#    (replacing pruned llm_build_* calls with GGML_ABORT so linking succeeds cleanly).
python3 - "${WLLAMA_SRC_DIR}" <<'PY'
import pathlib
import re
import sys

src_dir = pathlib.Path(sys.argv[1])

cmake_path = src_dir / "CMakeLists.txt"
cmake = cmake_path.read_text(encoding="utf-8")

# 1. Remove source map & symbol map flags and switch to -Oz (preserve stock thread/WebGPU ABI)
cmake = cmake.replace("-O3 -msimd128 -DNDEBUG", "-Oz -msimd128 -DNDEBUG")
cmake = re.sub(r"^\s*-gsource-map\s*$", "", cmake, flags=re.MULTILINE)
cmake = re.sub(r"^\s*--emit-symbol-map\s*$", "", cmake, flags=re.MULTILINE)

# 2. Only strip mtmd if wllama's own cpp/ sources do not reference mtmd headers/symbols
cpp_dir = src_dir / "cpp"
cpp_uses_mtmd = any(
    "mtmd" in p.read_text(encoding="utf-8", errors="ignore")
    for p in cpp_dir.rglob("*")
    if p.is_file() and p.suffix in {".c", ".cc", ".cpp", ".h", ".hpp"}
)
if not cpp_uses_mtmd:
    cmake = cmake.replace("add_subdirectory(llama.cpp/tools/mtmd)", "# pruned mtmd (unused by cpp/)")
    cmake = cmake.replace(
        "target_link_libraries(wllama PRIVATE ggml llama mtmd ${CMAKE_THREAD_LIBS_INIT})",
        "target_link_libraries(wllama PRIVATE ggml llama ${CMAKE_THREAD_LIBS_INIT})",
    )
else:
    print("[build-minimal-wllama-wasm] Keeping mtmd target (referenced by wllama cpp/ sources)")

cmake_path.write_text(cmake, encoding="utf-8")

# 3. Prune llama.cpp/src/models/CMakeLists.txt AND patch llama-model.cpp dispatch consistently
models_dir = src_dir / "llama.cpp" / "src" / "models"
models_cmake = models_dir / "CMakeLists.txt"
llama_model_cpp = src_dir / "llama.cpp" / "src" / "llama-model.cpp"

if models_cmake.exists() and llama_model_cpp.exists():
    keep_tokens = ("hunyuan", "llama", "models.h", "CMakeLists")
    pruned_symbols: set[str] = set()
    lines = models_cmake.read_text(encoding="utf-8").splitlines()
    new_lines: list[str] = []
    for line in lines:
        stripped = line.strip()
        if stripped.endswith(".cpp") and not any(tok in stripped.lower() for tok in keep_tokens):
            rel_cpp = stripped.strip('"').strip("'")
            cpp_file = models_dir / rel_cpp
            if cpp_file.exists():
                text = cpp_file.read_text(encoding="utf-8", errors="ignore")
                for match in re.finditer(r"\b(llm_build_[A-Za-z0-9_]+)\s*::\s*\1\b", text):
                    pruned_symbols.add(match.group(1))
            new_lines.append(f"# pruned-by-fluentread: {line}")
        else:
            new_lines.append(line)

    model_src = llama_model_cpp.read_text(encoding="utf-8")
    replaced_count = 0
    for sym in sorted(pruned_symbols):
        # Replace `llm = std::make_unique<llm_build_foo>(...);` or `llm_build_foo llm(...);`
        pattern = re.compile(rf"[^\n]*\b{re.escape(sym)}\b[^\n;]*;")
        model_src, n = pattern.subn(
            f'GGML_ABORT("Architecture {sym} pruned in FluentRead minimal wllama build");',
            model_src,
        )
        replaced_count += n

    # Verify zero dangling references to pruned llm_build_* classes remain in llama-model.cpp
    dangling = [sym for sym in sorted(pruned_symbols) if re.search(rf"\b{re.escape(sym)}\b", model_src)]
    if dangling:
        print(
            f"[build-minimal-wllama-wasm] Skipping architecture pruning because llama-model.cpp still references: {dangling[:5]}",
            file=sys.stderr,
        )
    elif pruned_symbols and replaced_count > 0:
        models_cmake.write_text("\n".join(new_lines) + "\n", encoding="utf-8")
        llama_model_cpp.write_text(model_src, encoding="utf-8")
        print(
            f"[build-minimal-wllama-wasm] Pruned {len(pruned_symbols)} unused llama.cpp architectures "
            f"and patched {replaced_count} dispatch sites in llama-model.cpp"
        )
PY

BUILD_DIR="${WLLAMA_SRC_DIR}/build-minimal"
mkdir -p "${BUILD_DIR}"

CMAKE_FLAGS=(
  -DCMAKE_BUILD_TYPE=MinSizeRel
  -DWLLAMA_TEST_BACKEND=OFF
  -DGGML_LLAMAFILE=OFF
  -DGGML_OPENMP=OFF
  -DLLAMA_BUILD_TESTS=OFF
  -DLLAMA_BUILD_EXAMPLES=OFF
  -DLLAMA_BUILD_SERVER=OFF
  -DLLAMA_CURL=OFF
)

if [[ "${ENABLE_WEBGPU}" == "1" ]]; then
  EMDAWN_ROOT="${BUILD_DIR}/emdawn"
  EMDAWN_DIR="${EMDAWN_ROOT}/emdawnwebgpu_pkg"
  if [[ ! -d "${EMDAWN_DIR}" ]]; then
    mkdir -p "${EMDAWN_ROOT}"
    EMDAWN_PKG="emdawnwebgpu_pkg-${DAWN_TAG}.zip"
    echo "[build-minimal-wllama-wasm] Downloading pinned Dawn package ${EMDAWN_PKG}..."
    curl --fail --location --retry 3 --output "${EMDAWN_ROOT}/emdawn.zip" \
      "https://github.com/google/dawn/releases/download/${DAWN_TAG}/${EMDAWN_PKG}"
    python3 -c 'import sys, zipfile; zf = zipfile.ZipFile(sys.argv[1]); zf.extractall(sys.argv[2]); zf.close()' \
      "${EMDAWN_ROOT}/emdawn.zip" "${EMDAWN_ROOT}"
  fi
  CMAKE_FLAGS+=(
    -DGGML_WEBGPU=ON
    -DGGML_WEBGPU_JSPI=ON
    "-DEMDAWNWEBGPU_DIR=${EMDAWN_DIR}"
  )
else
  CMAKE_FLAGS+=(-DGGML_WEBGPU=OFF)
fi

echo "[build-minimal-wllama-wasm] Configuring and building minimal wllama.wasm..."
pushd "${BUILD_DIR}" >/dev/null
emcmake cmake .. "${CMAKE_FLAGS[@]}"
emmake make wllama -j"${PARALLEL_JOBS}"
popd >/dev/null

BUILT_WASM="${BUILD_DIR}/wllama.wasm"
if [[ ! -f "${BUILT_WASM}" ]]; then
  echo "[build-minimal-wllama-wasm] Expected build artifact missing: ${BUILT_WASM}" >&2
  exit 1
fi

WASM_NAME="wllama.wasm"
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
    --enable-memory64
    --enable-exception-handling
    --enable-reference-types
    --enable-multivalue
  )
  echo "[build-minimal-wllama-wasm] Optimizing ${WASM_NAME} with wasm-opt -Oz..."
  wasm-opt "${WASM_OPT_FLAGS[@]}" "${BUILT_WASM}" -o "${OUTPUT_DIR}/${WASM_NAME}"
fi

# Emit SHA-256 + byte comparison manifest consumed by resolveOverrideWllamaWasmPath().
node -e '
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const [outputDir, abiVersion, wasmName, projectRoot, threadMode, webgpu] = process.argv.slice(1);
const wasmBuf = fs.readFileSync(path.join(outputDir, wasmName));
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const deflate9 = (buf) => zlib.deflateRawSync(buf, {level: 9}).byteLength;

let stockComparison = null;
try {
  const stockPath = path.join(projectRoot, "node_modules/@wllama/wllama/esm/wasm/wllama.wasm");
  const stockBuf = fs.readFileSync(stockPath);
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
  target: "wllama",
  abiVersion,
  builtAt: new Date().toISOString(),
  profile: {
    threads: threadMode,
    webgpu: webgpu === "1",
    architectures: ["hunyuan-dense", "llama"],
    quantizations: ["Q4_K_M", "Q4_K", "Q6_K", "Q5_K", "Q8_0", "Q8_K", "F16", "F32"],
  },
  files: {
    [wasmName]: {sha256: sha(wasmBuf), bytes: wasmBuf.byteLength, deflate9Bytes: deflate9(wasmBuf)},
  },
  stockComparison,
};
const serialized = JSON.stringify(manifest, null, 2) + "\n";
fs.writeFileSync(path.join(outputDir, "minimal-wasm-manifest.wllama.json"), serialized);
fs.writeFileSync(path.join(outputDir, "minimal-wasm-manifest.json"), serialized);
' "${OUTPUT_DIR}" "${WLLAMA_VERSION}" "${WASM_NAME}" "${PROJECT_ROOT}" "${THREAD_MODE}" "${ENABLE_WEBGPU}"

echo "[build-minimal-wllama-wasm] Verifying built binary..."
node "${PROJECT_ROOT}/scripts/wasm/verify-minimal-wasm.mjs" \
  --target wllama \
  --strict \
  "${OUTPUT_DIR}/${WASM_NAME}"

echo "[build-minimal-wllama-wasm] Done: ${OUTPUT_DIR}/${WASM_NAME}"
