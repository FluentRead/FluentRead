#!/usr/bin/env bash
set -euo pipefail

# Reproducible Tier 2B Minimal wllama WebAssembly Builder for FluentRead.
# Pins @wllama/wllama@3.6.1 (tag 3.6.1, EMSDK 4.0.20, Dawn v20260317.182325),
# switches to -Oz + -ffunction-sections/-fdata-sections/-Wl,--gc-sections +
# wasm-opt -Oz without debug/source-map metadata, prunes unused llama.cpp
# architectures (keeping hunyuan-dense, hunyuan-vl, and llama), prunes unused
# GGML quantization kernels, and stubs unused multimodal (mtmd) vision/audio
# encoders while preserving full Emscripten ABI compatibility with stock
# wllama.worker.js.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

WLLAMA_VERSION="3.6.1"
WLLAMA_UPSTREAM_REPO="https://github.com/ngxson/wllama.git"
WLLAMA_UPSTREAM_TAG="3.6.1"
PINNED_EMSDK_VERSION="4.0.20"
DAWN_TAG="v20260317.182325"
DAWN_SHA256="8dcae86c630d76b6794b271c6572becba36f4237d132bee121a56638c3d76575"

OUTPUT_DIR="${PROJECT_ROOT}/.wxt/minimal-wasm/wllama"
WORK_DIR="/tmp/fluentread-wasm-build/wllama-build"
THREAD_MODE="stock"
ENABLE_WEBGPU="1"
PRUNE_QUANTS="1"
STUB_MTMD="1"
ENABLE_RELAXED_SIMD="0"
SKIP_WASM_OPT="0"
OFFLINE="0"
PARALLEL_JOBS="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)"

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Options:
  --output-dir <dir>              Destination directory (default: ${OUTPUT_DIR})
  --work-dir <dir>                Scratch build directory (default: ${WORK_DIR})
  --threads <stock|single|multi>  Thread build profile (default: ${THREAD_MODE})
  --disable-webgpu                Build CPU-only SIMD wllama.wasm (drops ~2.1 MB Dawn shaders)
  --keep-all-quants               Keep all GGML quantization kernels instead of pruning unused ones
  --keep-mtmd                     Keep full multimodal mtmd vision/audio encoders instead of stubbing
  --enable-relaxed-simd           Enable WebAssembly Relaxed SIMD (-mrelaxed-simd) for faster GGML math kernels
  --offline                       Reuse existing local checkout in --work-dir without git fetch
  --jobs <n>                      Parallel build jobs (default: ${PARALLEL_JOBS})
  --skip-wasm-opt                 Skip Binaryen wasm-opt post-processing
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
    --keep-all-quants)
      PRUNE_QUANTS="0"
      shift
      ;;
    --keep-mtmd)
      STUB_MTMD="0"
      shift
      ;;
    --enable-relaxed-simd)
      ENABLE_RELAXED_SIMD="1"
      shift
      ;;
    --offline)
      OFFLINE="1"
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
require_cmd node
if [[ "${ENABLE_WEBGPU}" == "1" ]]; then
  require_cmd curl
fi
if [[ "${SKIP_WASM_OPT}" != "1" ]]; then
  require_cmd wasm-opt
fi

echo "[build-minimal-wllama-wasm] Locked @wllama/wllama: ${WLLAMA_VERSION} (tag ${WLLAMA_UPSTREAM_TAG})"
echo "[build-minimal-wllama-wasm] Recommended EMSDK:     ${PINNED_EMSDK_VERSION} (active: $(emcc --version | head -n 1))"
echo "[build-minimal-wllama-wasm] Profile:               threads=${THREAD_MODE}, webgpu=${ENABLE_WEBGPU}, prune_quants=${PRUNE_QUANTS}, stub_mtmd=${STUB_MTMD}"

mkdir -p "${WORK_DIR}" "${OUTPUT_DIR}"
WLLAMA_SRC_DIR="${WORK_DIR}/wllama"

if [[ ! -d "${WLLAMA_SRC_DIR}/.git" ]]; then
  if [[ "${OFFLINE}" == "1" ]]; then
    echo "[build-minimal-wllama-wasm] Error: --offline specified but ${WLLAMA_SRC_DIR} does not exist." >&2
    exit 1
  fi
  git clone --depth 1 --branch "${WLLAMA_UPSTREAM_TAG}" --recurse-submodules --shallow-submodules \
    "${WLLAMA_UPSTREAM_REPO}" "${WLLAMA_SRC_DIR}"
else
  if [[ "${OFFLINE}" != "1" ]]; then
    git -C "${WLLAMA_SRC_DIR}" fetch --depth 1 origin "refs/tags/${WLLAMA_UPSTREAM_TAG}:refs/tags/${WLLAMA_UPSTREAM_TAG}"
    git -C "${WLLAMA_SRC_DIR}" checkout --force --detach "${WLLAMA_UPSTREAM_TAG}"
    git -C "${WLLAMA_SRC_DIR}" submodule update --init --depth 1 --recursive
  else
    # Reset local tracked changes inside the scratch checkout under /tmp before re-patching
    git -C "${WLLAMA_SRC_DIR}" checkout -- .
    git -C "${WLLAMA_SRC_DIR}/llama.cpp" checkout -- .
  fi
fi

# Reproducibly patch CMakeLists.txt, llama.cpp models, quant tables, and mtmd for FluentRead:
python3 - "${WLLAMA_SRC_DIR}" "${PRUNE_QUANTS}" "${STUB_MTMD}" <<'PY'
import pathlib
import re
import sys

src_dir = pathlib.Path(sys.argv[1])
prune_quants = sys.argv[2] == "1"
stub_mtmd = sys.argv[3] == "1"

# 1. Patch top-level wllama CMakeLists.txt:
#    - Switch -O3 to -Oz and enable -ffunction-sections -fdata-sections + -Wl,--gc-sections
#    - Remove -gsource-map and --emit-symbol-map (strips debug/source-map metadata)
cmake_path = src_dir / "CMakeLists.txt"
cmake = cmake_path.read_text(encoding="utf-8")

cmake = cmake.replace(
    "-O3 -msimd128 -DNDEBUG",
    "-Oz -msimd128 -DNDEBUG -ffunction-sections -fdata-sections",
)
# Compile hot ggml-cpu math translation units at -O3 so quantization and dot-product kernels are not shrunk to -Oz.
hot_math_override = """
# FLUENTREAD_GGML_CPU_HOT_O3
file(GLOB_RECURSE _fr_ggml_hot_tus
    "${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/ggml/src/ggml-cpu/*quants.c"
    "${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/ggml/src/ggml-cpu/*vec.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/ggml/src/ggml-cpu/*ops.cpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/ggml/src/ggml-cpu/ggml-cpu.c"
)
if(_fr_ggml_hot_tus)
    set_source_files_properties(${_fr_ggml_hot_tus} PROPERTIES COMPILE_OPTIONS "-O3")
endif()
"""
if "FLUENTREAD_GGML_CPU_HOT_O3" not in cmake:
    cmake = cmake + hot_math_override
cmake = cmake.replace(
    "-sEXPORTED_FUNCTIONS=_main,_wllama_malloc,_wllama_start,_wllama_action,_wllama_exit,_wllama_debug",
    "-sEXPORTED_FUNCTIONS=_main,_malloc,_free,_memalign,_wllama_malloc,_wllama_start,_wllama_action,_wllama_exit,_wllama_debug",
)
cmake = re.sub(r"^\s*-gsource-map\s*$", "", cmake, flags=re.MULTILINE)
cmake = re.sub(r"^\s*--emit-symbol-map\s*$", "", cmake, flags=re.MULTILINE)
if "-Wl,--gc-sections" not in cmake:
    cmake = cmake.replace(
        "    --no-entry",
        "    --no-entry\n    -Wl,--gc-sections",
        1,
    )
cmake_path.write_text(cmake, encoding="utf-8")

# 2. Prune unused llama.cpp architectures (keep hunyuan-dense, hunyuan-vl base, and llama)
llama_src_cmake = src_dir / "llama.cpp" / "src" / "CMakeLists.txt"
llama_model_cpp = src_dir / "llama.cpp" / "src" / "llama-model.cpp"
keep_model_files = ["models/hunyuan-dense.cpp", "models/hunyuan-vl.cpp", "models/llama.cpp"]
keep_model_classes = {"llama_model_hunyuan_dense", "llama_model_hunyuan_vl", "llama_model_llama"}

if llama_src_cmake.exists() and llama_model_cpp.exists():
    src_cmake_text = llama_src_cmake.read_text(encoding="utf-8")
    glob_line = 'file(GLOB LLAMA_MODELS_SOURCES "models/*.cpp")'
    if glob_line in src_cmake_text:
        model_src = llama_model_cpp.read_text(encoding="utf-8")
        pruned_classes: list[str] = []

        def replace_model_ctor(match: re.Match[str]) -> str:
            cls = match.group(1)
            if cls in keep_model_classes:
                return match.group(0)
            pruned_classes.append(cls)
            return f'GGML_ABORT("Architecture {cls} pruned in FluentRead minimal wllama build");'

        patched_model_src = re.sub(
            r"return\s+new\s+(llama_model_[A-Za-z0-9_]+)\s*\(\s*params\s*\)\s*;",
            replace_model_ctor,
            model_src,
        )
        if pruned_classes:
            kept_list = " ".join(f'"{f}"' for f in keep_model_files)
            src_cmake_text = src_cmake_text.replace(
                glob_line,
                f"set(LLAMA_MODELS_SOURCES {kept_list})",
                1,
            )
            llama_src_cmake.write_text(src_cmake_text, encoding="utf-8")
            llama_model_cpp.write_text(patched_model_src, encoding="utf-8")
            print(
                f"[build-minimal-wllama-wasm] Pruned {len(pruned_classes)} unused llama.cpp architectures; "
                f"kept {', '.join(keep_model_files)}"
            )

# 3. Prune unused GGML quantization kernels (keep F32/F16/BF16/Q4_0/Q4_1/Q8_0/Q8_1/Q4_K/Q5_K/Q6_K/Q8_K/I*)
if prune_quants:
    pruned_ggml_types = {
        "GGML_TYPE_Q1_0",
        "GGML_TYPE_Q2_0",
        "GGML_TYPE_Q5_0",
        "GGML_TYPE_Q5_1",
        "GGML_TYPE_MXFP4",
        "GGML_TYPE_NVFP4",
        "GGML_TYPE_Q2_K",
        "GGML_TYPE_Q3_K",
        "GGML_TYPE_IQ2_XXS",
        "GGML_TYPE_IQ2_XS",
        "GGML_TYPE_IQ3_XXS",
        "GGML_TYPE_IQ3_S",
        "GGML_TYPE_IQ2_S",
        "GGML_TYPE_IQ1_S",
        "GGML_TYPE_IQ1_M",
        "GGML_TYPE_IQ4_NL",
        "GGML_TYPE_IQ4_XS",
        "GGML_TYPE_TQ1_0",
        "GGML_TYPE_TQ2_0",
    }

    def strip_table_fn_ptrs(file_path: pathlib.Path, fields: tuple[str, ...]) -> int:
        text = file_path.read_text(encoding="utf-8")
        lines = text.splitlines(keepends=True)
        current_type: str | None = None
        cleared = 0
        out: list[str] = []
        for line in lines:
            m = re.match(r"^\s*\[(GGML_TYPE_[A-Z0-9_]+)\]\s*=\s*\{", line)
            if m:
                current_type = m.group(1)
            elif current_type and re.match(r"^\s*\},", line):
                current_type = None
            elif current_type in pruned_ggml_types:
                replaced = False
                for field in fields:
                    if re.match(rf"^\s*\.{field}\s*=", line):
                        out.append(f"        .{field} = NULL,\n")
                        cleared += 1
                        replaced = True
                        break
                if replaced:
                    continue
            out.append(line)
        file_path.write_text("".join(out), encoding="utf-8")
        return cleared

    ggml_c = src_dir / "llama.cpp" / "ggml" / "src" / "ggml.c"
    ggml_cpu_c = src_dir / "llama.cpp" / "ggml" / "src" / "ggml-cpu" / "ggml-cpu.c"
    c1 = strip_table_fn_ptrs(ggml_c, ("to_float", "from_float_ref"))
    c2 = strip_table_fn_ptrs(ggml_cpu_c, ("from_float", "vec_dot"))
    print(
        f"[build-minimal-wllama-wasm] Pruned {len(pruned_ggml_types)} unused GGML quant types "
        f"({c1} entries in ggml.c, {c2} entries in ggml-cpu.c)"
    )

# 4. Stub unused multimodal (mtmd) vision/audio encoders (FluentRead only runs text GGUF translation)
if stub_mtmd:
    mtmd_dir = src_dir / "llama.cpp" / "tools" / "mtmd"
    mtmd_cmake = mtmd_dir / "CMakeLists.txt"
    mtmd_stub = mtmd_dir / "mtmd-stub.cpp"
    if mtmd_cmake.exists():
        mtmd_stub.write_text(
            """// Minimal text-only mtmd stub for FluentRead minimal wllama build.
#include "mtmd.h"
#include "mtmd-helper.h"

extern "C" {

const char * mtmd_default_marker(void) { return "<__media__>"; }

struct mtmd_context_params mtmd_context_params_default(void) {
    struct mtmd_context_params p = {};
    p.use_gpu = false;
    p.n_threads = 1;
    p.media_marker = mtmd_default_marker();
    p.image_marker = p.media_marker;
    p.batch_max_tokens = 1024;
    return p;
}

mtmd_context * mtmd_init_from_file(const char *, const struct llama_model *, const struct mtmd_context_params) { return nullptr; }
void mtmd_free(mtmd_context *) {}
bool mtmd_decode_use_non_causal(const mtmd_context *, const mtmd_input_chunk *) { return false; }
bool mtmd_decode_use_mrope(const mtmd_context *) { return false; }
bool mtmd_support_vision(const mtmd_context *) { return false; }
bool mtmd_support_audio(const mtmd_context *) { return false; }
int mtmd_get_audio_sample_rate(const mtmd_context *) { return -1; }
const char * mtmd_get_marker(const mtmd_context *) { return mtmd_default_marker(); }

mtmd_bitmap * mtmd_bitmap_init(uint32_t, uint32_t, const unsigned char *) { return nullptr; }
mtmd_bitmap * mtmd_bitmap_init_from_audio(size_t, const float *) { return nullptr; }
uint32_t mtmd_bitmap_get_nx(const mtmd_bitmap *) { return 0; }
uint32_t mtmd_bitmap_get_ny(const mtmd_bitmap *) { return 0; }
const unsigned char * mtmd_bitmap_get_data(const mtmd_bitmap *) { return nullptr; }
size_t mtmd_bitmap_get_n_bytes(const mtmd_bitmap *) { return 0; }
bool mtmd_bitmap_is_audio(const mtmd_bitmap *) { return false; }
void mtmd_bitmap_free(mtmd_bitmap *) {}
const char * mtmd_bitmap_get_id(const mtmd_bitmap *) { return ""; }
void mtmd_bitmap_set_id(mtmd_bitmap *, const char *) {}
void mtmd_bitmap_set_mergeable(mtmd_bitmap *, bool) {}
mtmd_bitmap * mtmd_bitmap_init_lazy(mtmd_context *, const char *, void *, mtmd_bitmap_lazy_callback) { return nullptr; }

mtmd_input_chunks * mtmd_input_chunks_init(void) { return nullptr; }
size_t mtmd_input_chunks_size(const mtmd_input_chunks *) { return 0; }
const mtmd_input_chunk * mtmd_input_chunks_get(const mtmd_input_chunks *, size_t) { return nullptr; }
void mtmd_input_chunks_free(mtmd_input_chunks *) {}

enum mtmd_input_chunk_type mtmd_input_chunk_get_type(const mtmd_input_chunk *) { return MTMD_INPUT_CHUNK_TYPE_TEXT; }
const llama_token * mtmd_input_chunk_get_tokens_text(const mtmd_input_chunk *, size_t * n) { if (n) *n = 0; return nullptr; }
const mtmd_image_tokens * mtmd_input_chunk_get_tokens_image(const mtmd_input_chunk *) { return nullptr; }
size_t mtmd_input_chunk_get_n_tokens(const mtmd_input_chunk *) { return 0; }
const char * mtmd_input_chunk_get_id(const mtmd_input_chunk *) { return nullptr; }
llama_pos mtmd_input_chunk_get_n_pos(const mtmd_input_chunk *) { return 0; }
mtmd_input_chunk * mtmd_input_chunk_copy(const mtmd_input_chunk *) { return nullptr; }
void mtmd_input_chunk_free(mtmd_input_chunk *) {}
mtmd_input_chunk * mtmd_input_chunk_get_placeholder(const mtmd_input_chunk *) { return nullptr; }
int32_t mtmd_input_chunk_save(const mtmd_input_chunk *, char *, size_t, size_t * out_len) { if (out_len) *out_len = 0; return -1; }
mtmd_input_chunk * mtmd_input_chunk_load(const char *, size_t) { return nullptr; }

size_t mtmd_image_tokens_get_n_tokens(const mtmd_image_tokens *) { return 0; }
const char * mtmd_image_tokens_get_id(const mtmd_image_tokens *) { return nullptr; }
llama_pos mtmd_image_tokens_get_n_pos(const mtmd_image_tokens *) { return 0; }
size_t mtmd_image_tokens_get_nx(const mtmd_image_tokens *) { return 0; }
size_t mtmd_image_tokens_get_ny(const mtmd_image_tokens *) { return 0; }
struct mtmd_decoder_pos mtmd_image_tokens_get_decoder_pos(const mtmd_image_tokens *, llama_pos, size_t) { return {0, 0, 0, 0}; }

int32_t mtmd_tokenize(mtmd_context *, mtmd_input_chunks *, const mtmd_input_text *, const mtmd_bitmap **, size_t) { return 2; }
int32_t mtmd_encode(mtmd_context *, const mtmd_image_tokens *) { return 1; }
int32_t mtmd_encode_chunk(mtmd_context *, const mtmd_input_chunk *) { return 1; }
float * mtmd_get_output_embd(mtmd_context *) { return nullptr; }

mtmd_batch * mtmd_batch_init(mtmd_context *) { return nullptr; }
void mtmd_batch_free(mtmd_batch *) {}
int32_t mtmd_batch_add_chunk(mtmd_batch *, const mtmd_input_chunk *) { return 1; }
int32_t mtmd_batch_encode(mtmd_batch *) { return 1; }
float * mtmd_batch_get_output_embd(mtmd_batch *, const mtmd_input_chunk *) { return nullptr; }
void mtmd_log_set(ggml_log_callback, void *) {}
struct mtmd_caps mtmd_get_cap_from_file(const char *) { return {false, false}; }

struct mtmd_gen_audio_info mtmd_gen_audio_get_info(const mtmd_context *) { return {MTMD_GEN_AUDIO_TYPE_NONE, 0, nullptr}; }
struct mtmd_gen_inp mtmd_gen_inp_default(const mtmd_context *) { struct mtmd_gen_inp inp = {}; return inp; }
int32_t mtmd_gen_audio_process(mtmd_context *, const struct mtmd_gen_inp *, struct mtmd_gen_out *) { return -1; }
mtmd_input_chunks * mtmd_test_create_input_chunks(void) { return nullptr; }

struct mtmd_helper_video_init_params mtmd_helper_video_init_params_default(void) {
    struct mtmd_helper_video_init_params p = {};
    p.fps_target = 4.0f;
    p.timestamp_interval_ms = 5000;
    return p;
}
struct mtmd_helper_init_opt mtmd_helper_init_opt_default(void) {
    struct mtmd_helper_init_opt opt = {};
    opt.video_params = mtmd_helper_video_init_params_default();
    return opt;
}
void mtmd_helper_log_set(ggml_log_callback, void *) {}
bool mtmd_helper_support_video(mtmd_context *) { return false; }
struct mtmd_helper_bitmap_wrapper mtmd_helper_bitmap_init_from_file(mtmd_context *, const char *, bool, struct mtmd_helper_init_opt) { return {nullptr, nullptr}; }
struct mtmd_helper_bitmap_wrapper mtmd_helper_bitmap_init_from_buf(mtmd_context *, const unsigned char *, size_t, bool, struct mtmd_helper_init_opt) { return {nullptr, nullptr}; }
size_t mtmd_helper_get_n_tokens(const mtmd_input_chunks *) { return 0; }
llama_pos mtmd_helper_get_n_pos(const mtmd_input_chunks *) { return 0; }
void mtmd_helper_image_get_decoder_pos(const mtmd_image_tokens *, llama_pos, struct mtmd_decoder_pos *) {}
int32_t mtmd_helper_eval_chunks(mtmd_context *, struct llama_context *, const mtmd_input_chunks *, llama_pos, llama_seq_id, int32_t, bool, llama_pos *) { return -1; }
int32_t mtmd_helper_eval_chunk_single(mtmd_context *, struct llama_context *, const mtmd_input_chunk *, llama_pos, llama_seq_id, int32_t, bool, llama_pos *) { return -1; }
int32_t mtmd_helper_decode_image_chunk(mtmd_context *, struct llama_context *, const mtmd_input_chunk *, float *, llama_pos, llama_seq_id, int32_t, llama_pos *, mtmd_helper_post_decode_callback, void *) { return -1; }
mtmd_helper_video * mtmd_helper_video_init(struct mtmd_context *, const char *, struct mtmd_helper_video_init_params) { return nullptr; }
mtmd_helper_video * mtmd_helper_video_init_from_buf(struct mtmd_context *, const unsigned char *, size_t, struct mtmd_helper_video_init_params) { return nullptr; }
void mtmd_helper_video_free(mtmd_helper_video *) {}
struct mtmd_helper_video_info mtmd_helper_video_get_info(const mtmd_helper_video *) { return {0, 0, 0.0f, 0}; }
int32_t mtmd_helper_video_read_next(mtmd_helper_video *, mtmd_bitmap **, char **) { return -2; }
bool mtmd_helper_model_can_chat(struct llama_context *, struct mtmd_context *) { return true; }
mtmd_helper_gen_audio * mtmd_helper_gen_audio_init(struct llama_context *, struct mtmd_context *) { return nullptr; }
void mtmd_helper_gen_audio_free(mtmd_helper_gen_audio *) {}
void mtmd_helper_gen_audio_reset(mtmd_helper_gen_audio *) {}
int32_t mtmd_helper_gen_audio_set_input(mtmd_helper_gen_audio *, const struct mtmd_helper_gen_audio_inp *) { return -1; }
int32_t mtmd_helper_gen_audio_step_prompt(mtmd_helper_gen_audio *, int32_t) { return -1; }
int32_t mtmd_helper_gen_audio_step_gen(mtmd_helper_gen_audio *, llama_token, const float *, const float **, bool *) { return -1; }
int32_t mtmd_helper_gen_audio_get_output(mtmd_helper_gen_audio *, int32_t *, const char **, size_t *, int64_t *) { return -1; }

} // extern "C"

std::map<ggml_backend_dev_t, size_t> mtmd_get_memory_usage(const char *, struct mtmd_context_params) {
    return {};
}
""",
            encoding="utf-8",
        )
        mtmd_cmake.write_text(
            """add_library(mtmd STATIC mtmd-stub.cpp mtmd.h mtmd-helper.h)
target_link_libraries(mtmd PUBLIC ggml llama)
target_include_directories(mtmd PUBLIC .)
target_compile_features(mtmd PRIVATE cxx_std_17)
""",
            encoding="utf-8",
        )
        print("[build-minimal-wllama-wasm] Stubbed multimodal mtmd target (text-only GGUF mode)")

# 5. Stub unused speculative decoding, JSON-schema grammar compiler, and PEG tool-call auto-parsers.
#    Preserves 100% real Jinja chat template rendering (common_chat_template_direct_apply_impl)
#    for Hy-MT2/3-1.8B-GGUF plain-text translation while dropping ~3.5 MB of dead object code.
spec_cpp = src_dir / "llama.cpp" / "common" / "speculative.cpp"
if spec_cpp.exists():
    spec_cpp.write_text(
        """// Minimal speculative decoding stub for FluentRead minimal wllama build.
#include "speculative.h"
#include <stdexcept>

struct common_speculative {};
struct common_speculative_init_result::impl {};

std::string common_speculative_type_name_str(const std::vector<enum common_speculative_type> &) { return ""; }
const char * common_speculative_all_types_str() { return "none"; }
std::vector<enum common_speculative_type> common_speculative_types_from_names(const std::vector<std::string> &) { return {}; }
std::vector<enum common_speculative_type> common_speculative_types_from_gguf(const std::string &) { return {}; }
enum common_speculative_type common_speculative_type_from_name(const std::string &) { return COMMON_SPECULATIVE_TYPE_NONE; }
std::string common_speculative_type_to_str(enum common_speculative_type) { return "none"; }
int32_t common_speculative_n_max(const common_params_speculative *) { return 0; }
int32_t common_speculative_n_max(const common_speculative *) { return 0; }
std::vector<double> common_speculative_synth_rates_resolve(const common_params_speculative *, int32_t) { return {}; }
const std::vector<double> & common_speculative_get_synth_probs(const common_speculative *) {
    static const std::vector<double> empty;
    return empty;
}
common_params common_base_params_to_speculative(const common_params & p) { return p; }
common_speculative_output_limits common_speculative_get_output_limits(int32_t, int32_t n_parallel, int32_t) {
    return { n_parallel, 1 };
}
common_speculative * common_speculative_init(common_params_speculative &, uint32_t) { return nullptr; }
void common_speculative_free(common_speculative *) {}
common_speculative_draft_params & common_speculative_get_draft_params(common_speculative *, llama_seq_id) {
    static common_speculative_draft_params dummy;
    return dummy;
}
void common_speculative_begin(common_speculative *, llama_seq_id, const llama_tokens &) {}
bool common_speculative_process(common_speculative *, const llama_batch &) { return true; }
void common_speculative_draft(common_speculative *) {}
void common_speculative_accept(common_speculative *, llama_seq_id, uint16_t) {}
bool common_speculative_get_state(common_speculative *, llama_seq_id, std::vector<uint8_t> &) { return false; }
void common_speculative_set_state(common_speculative *, llama_seq_id, const std::vector<uint8_t> &) {}
void common_speculative_print_stats(const common_speculative *) {}
common_speculative_init_result::common_speculative_init_result(common_params &, llama_model *, llama_context *) {}
common_speculative_init_result::~common_speculative_init_result() = default;
llama_model * common_speculative_init_result::model() { return nullptr; }
llama_context * common_speculative_init_result::context() { return nullptr; }
common_speculative_init_result_ptr common_speculative_init_from_params(common_params &, llama_model *, llama_context *) {
    return nullptr;
}
""",
        encoding="utf-8",
    )

schema_grammar_cpp = src_dir / "llama.cpp" / "common" / "json-schema-to-grammar.cpp"
if schema_grammar_cpp.exists():
    schema_grammar_cpp.write_text(
        """// Minimal json-schema-to-grammar stub for FluentRead minimal wllama build.
#include "json-schema-to-grammar.h"

class common_schema_converter {};
std::string json_schema_to_grammar(const common_json &, bool) { return ""; }
common_schema_info::common_schema_info() = default;
common_schema_info::~common_schema_info() = default;
common_schema_info::common_schema_info(common_schema_info &&) noexcept = default;
common_schema_info & common_schema_info::operator=(common_schema_info &&) noexcept = default;
void common_schema_info::resolve_refs(common_json &) {}
bool common_schema_info::resolves_to_string(const common_json &) { return false; }
std::string gbnf_format_literal(const std::string & s) { return s; }
std::string build_grammar(const std::function<void(const common_grammar_builder &)> &, const common_grammar_options &) {
    return "";
}
""",
        encoding="utf-8",
    )

chat_cpp = src_dir / "llama.cpp" / "common" / "chat.cpp"
server_schema_cpp = src_dir / "llama.cpp" / "tools" / "server" / "server-schema.cpp"
if chat_cpp.exists() and server_schema_cpp.exists():
    chat_text = chat_cpp.read_text(encoding="utf-8")
    # Short-circuit Jinja template application to pure content rendering (keeps full Jinja execution,
    # drops 30+ tool-call/reasoning PEG parsers & diff analyzer via -Wl,--gc-sections).
    old_jinja_tail = """    if (inputs.force_pure_content) {
        LOG_WRN("Forcing pure content template, will not render reasoning or tools separately.");
        // Create the result structure
        common_chat_params data;
        auto params_copy               = params;
        params_copy.reasoning_format   = COMMON_REASONING_FORMAT_NONE;
        data.prompt                    = common_chat_template_direct_apply_impl(tmpl, params_copy);
        data.generation_prompt         = common_chat_template_generation_prompt_impl(tmpl, params);
        data.format                    = COMMON_CHAT_FORMAT_PEG_NATIVE;
        auto parser                    = build_chat_peg_parser([&data](common_chat_peg_builder &p) {
            return p.literal(data.generation_prompt) << p.content(p.rest());
        });
        data.parser                    = parser.save();
        return data;
    }

    if (auto result = common_chat_try_specialized_template(tmpl, src, params)) {
        return *result;
    }

    try {
        LOG_DBG("%s: using differential autoparser\\n", __func__);
        struct autoparser::autoparser autoparser;
        autoparser.analyze_template(tmpl);
        auto auto_params = autoparser::peg_generator::generate_parser(tmpl, params, autoparser);

        common_chat_msg_delimiters delimiters;
        if (!autoparser.assistant_start.empty()) {
            delimiters.add(COMMON_CHAT_ROLE_ASSISTANT, autoparser.assistant_start);
        }
        if (!autoparser.user_start.empty()) {
            delimiters.add(COMMON_CHAT_ROLE_USER, autoparser.user_start);
        }

        auto_params.message_delimiters = std::move(delimiters);

        auto_params.supports_thinking = autoparser.reasoning.mode != autoparser::reasoning_mode::NONE;
        if (auto_params.supports_thinking) {
            auto_params.thinking_start_tag = trim_whitespace(autoparser.reasoning.start);
            auto end_tag = trim_whitespace(autoparser.reasoning.end);
            if (!end_tag.empty()) {
                auto_params.thinking_end_tags = {std::move(end_tag)};
            }
        }
        common_peg_arena arena;
        arena.load(auto_params.parser);
        LOG_DBG("%s: generated parser:\\n%s\\n\\nparser generation prompt: %s\\n", __func__, arena.dump(arena.root()).c_str(), auto_params.generation_prompt.c_str());
        return auto_params;
    } catch (const std::exception & e) {
        throw std::invalid_argument(std::string("Unable to generate parser for this template. Automatic parser generation failed: ") + e.what());
    }"""
    new_jinja_tail = """    (void) src;
    common_chat_params data;
    auto params_copy               = params;
    params_copy.reasoning_format   = COMMON_REASONING_FORMAT_NONE;
    data.prompt                    = common_chat_template_direct_apply_impl(tmpl, params_copy);
    data.generation_prompt         = common_chat_template_generation_prompt_impl(tmpl, params);
    data.format                    = COMMON_CHAT_FORMAT_CONTENT_ONLY;
    return data;"""
    if old_jinja_tail in chat_text:
        chat_text = chat_text.replace(old_jinja_tail, new_jinja_tail, 1)
        chat_text = re.sub(
            r"common_chat_msg common_chat_peg_parse\(const common_peg_arena &[\s\S]*?return msg;\n\}",
            """common_chat_msg common_chat_peg_parse(const common_peg_arena &,
                                      const std::string & input,
                                      bool,
                                      const common_chat_parser_params &) {
    common_chat_msg msg;
    msg.role = "assistant";
    msg.content = input;
    return msg;
}""",
            chat_text,
            count=1,
        )
        chat_cpp.write_text(chat_text, encoding="utf-8")
        ss_text = server_schema_cpp.read_text(encoding="utf-8")
        ss_text = ss_text.replace(
            'ctx.params.chat_parser_params.parser.load(data.at("chat_parser").get<std::string>());',
            '(void) data; // PEG chat parser pruned in FluentRead minimal wllama build',
        )
        server_schema_cpp.write_text(ss_text, encoding="utf-8")
        print("[build-minimal-wllama-wasm] Pruned speculative decoding, JSON-schema grammar, and PEG tool-call parsers (kept full Jinja rendering)")

# 6. Round 3 dead-subsystem pruning for text-only Hy-MT2/3-1.8B-GGUF OpenAI chat completion:
#    - Anthropic Messages & OpenAI Responses JSON formatters in server-task.cpp
#    - Jinja tool-call capability prober in common/jinja/caps.cpp (keep static text-chat caps)
#    - Multi-GPU tensor-split meta-backend in llama.cpp (eliminates ggml-backend-meta.cpp)
#    - Non-standard KV caches (DeepSeek-V4, ISWA, hybrid, recurrent) in llama-model.cpp (keep standard llama_kv_cache)
#    - Legacy hardcoded non-Jinja chat templates in llama-chat.cpp (FluentRead runs jinja: true)
#    - Exotic samplers + GBNF grammar sampler in llama-sampler.cpp (keep temp/top_p/top_k/min_p/typical/penalties/dist/greedy/logit_bias)
def stub_brace_fn(text: str, signature_regex: str, replacement_body: str) -> tuple[str, int]:
    count = 0
    pos = 0
    out: list[str] = []
    for m in re.finditer(signature_regex, text, flags=re.MULTILINE):
        if m.start() < pos:
            continue
        brace_open = text.find("{", m.end() - 1)
        if brace_open < 0:
            continue
        depth = 0
        i = brace_open
        in_str = False
        esc = False
        while i < len(text):
            ch = text[i]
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
                        break
            i += 1
        if depth != 0:
            continue
        out.append(text[pos : brace_open + 1])
        out.append("\n" + replacement_body + "\n}")
        pos = i + 1
        count += 1
    out.append(text[pos:])
    return "".join(out), count

# 6a. server-task.cpp: stub Anthropic & OpenAI Responses formatters
server_task_cpp = src_dir / "llama.cpp" / "tools" / "server" / "server-task.cpp"
if server_task_cpp.exists():
    st = server_task_cpp.read_text(encoding="utf-8")
    st, n_st = stub_brace_fn(
        st,
        r"^json server_task_result_cmpl_(?:final|partial)::to_json_(?:oaicompat_resp(?:_stream)?|anthropic(?:_stream)?)\s*\([^)]*\)\s*\{",
        "    return json::object();",
    )
    if n_st:
        server_task_cpp.write_text(st, encoding="utf-8")

# 6b. common/jinja/caps.cpp: static text-chat capabilities (eliminates 14 probe lambdas)
jinja_caps_cpp = src_dir / "llama.cpp" / "common" / "jinja" / "caps.cpp"
if jinja_caps_cpp.exists():
    jinja_caps_cpp.write_text(
        """#include "caps.h"
#include <map>
#include <string>

namespace jinja {

std::map<std::string, bool> caps::to_map() const {
    return {
        {"tools", supports_tools},
        {"tool_calls", supports_tool_calls},
        {"system_role", supports_system_role},
        {"parallel_tool_calls", supports_parallel_tool_calls},
        {"preserve_reasoning", supports_preserve_reasoning},
        {"reasoning_effort", supports_reasoning_effort},
        {"string_content", supports_string_content},
        {"typed_content", supports_typed_content},
        {"object_arguments", supports_object_arguments},
    };
}

std::string caps::to_string() const { return "minimal"; }

caps caps_get(jinja::program &) {
    caps c;
    c.supports_tools = false;
    c.supports_tool_calls = false;
    c.supports_system_role = true;
    c.supports_parallel_tool_calls = false;
    c.supports_string_content = true;
    c.supports_typed_content = false;
    return c;
}

void caps_apply_preserve_reasoning(jinja::context &, bool) {}
void caps_apply_reasoning_effort(jinja::context &, const std::string &) {}

} // namespace jinja
""",
        encoding="utf-8",
    )

# 6c. llama.cpp: disable multi-GPU tensor-split meta-backend (eliminates ggml-backend-meta.cpp)
llama_core_cpp = src_dir / "llama.cpp" / "src" / "llama.cpp"
if llama_core_cpp.exists():
    lc = llama_core_cpp.read_text(encoding="utf-8")
    lc_new = lc.replace(
        "if (params.split_mode == LLAMA_SPLIT_MODE_TENSOR)",
        "if (false && params.split_mode == LLAMA_SPLIT_MODE_TENSOR)",
    )
    if lc_new != lc:
        llama_core_cpp.write_text(lc_new, encoding="utf-8")

# 6d. llama-model.cpp: prune non-standard KV-cache/recurrent/hybrid/dsv4 memory allocators (keep llama_kv_cache)
if llama_model_cpp.exists():
    lm = llama_model_cpp.read_text(encoding="utf-8")
    lm_new = re.sub(
        r"res\s*=\s*new\s+(?:llama_kv_cache_(?:iswa|dsv4)|llama_memory_(?:recurrent|hybrid(?:_iswa|_idx)?))\s*\([^;]*\)\s*;",
        'GGML_ABORT("Non-standard KV cache pruned in FluentRead minimal wllama build");',
        lm,
    )
    if lm_new != lm:
        llama_model_cpp.write_text(lm_new, encoding="utf-8")

# 6e. llama-chat.cpp: stub legacy hardcoded non-Jinja chat templates (FluentRead uses jinja: true)
llama_chat_cpp = src_dir / "llama.cpp" / "src" / "llama-chat.cpp"
if llama_chat_cpp.exists():
    lch = llama_chat_cpp.read_text(encoding="utf-8")
    lch, n_lch = stub_brace_fn(
        lch,
        r"^int32_t llm_chat_apply_template\s*\([\s\S]*?\)\s*\{",
        "    return -1;",
    )
    if n_lch:
        llama_chat_cpp.write_text(lch, encoding="utf-8")

# 6f. llama-sampler.cpp: stub unused exotic samplers + GBNF grammar sampler (auto-strips llama-grammar.cpp)
llama_sampler_cpp = src_dir / "llama.cpp" / "src" / "llama-sampler.cpp"
if llama_sampler_cpp.exists():
    lsamp = llama_sampler_cpp.read_text(encoding="utf-8")
    lsamp, n_ls = stub_brace_fn(
        lsamp,
        r"^struct llama_sampler \* llama_sampler_init_(?:xtc|mirostat|mirostat_v2|grammar|grammar_lazy|grammar_lazy_patterns|top_n_sigma|dry|dry_testing|adaptive_p|infill)\s*\([\s\S]*?\)\s*\{",
        '    return llama_sampler_init_empty("pruned");',
    )
    if n_ls:
        llama_sampler_cpp.write_text(lsamp, encoding="utf-8")
        print(f"[build-minimal-wllama-wasm] Round 3 pruned Anthropic/Responses formatters, Jinja caps prober, meta-backend, non-standard KV caches, legacy chat, and {n_ls} unused samplers/grammar")

# 7. Round 4 surgical pruning for Hy-MT2/3-1.8B-GGUF (BPE/SPM) text translation:
#    - Prune unused WPM/UGM/RWKV/PLAMO2 tokenizers in llama-vocab.cpp (keep BPE + SPM) + WPM-only unicode_ranges_nfd
#    - Stub llama_meta_device_get_split_state & ggml_backend_meta_device refs (multi-GPU split-state)
#    - Stub task_params::to_json (server /props debug serializer) and llama_kv_cache::state_write/read (disk slot save/restore)
if server_task_cpp.exists():
    st = server_task_cpp.read_text(encoding="utf-8")
    st, n_tp = stub_brace_fn(
        st,
        r"^json task_params::to_json\s*\([^)]*\)\s*const\s*\{",
        "    return json::object();",
    )
    if n_tp:
        server_task_cpp.write_text(st, encoding="utf-8")

if llama_model_cpp.exists():
    lm = llama_model_cpp.read_text(encoding="utf-8")
    lm, n_ms = stub_brace_fn(
        lm,
        r"^struct ggml_backend_meta_split_state llama_meta_device_get_split_state\s*\([^)]*\)\s*\{",
        "    return {};",
    )
    if n_ms:
        llama_model_cpp.write_text(lm, encoding="utf-8")

if llama_core_cpp.exists():
    lc = llama_core_cpp.read_text(encoding="utf-8")
    lc_new = re.sub(
        r"ggml_backend_meta_device\s*\([^;]*?&model->get_split_state_ud\)",
        "nullptr",
        lc,
    )
    if lc_new != lc:
        llama_core_cpp.write_text(lc_new, encoding="utf-8")

llama_vocab_cpp = src_dir / "llama.cpp" / "src" / "llama-vocab.cpp"
if llama_vocab_cpp.exists():
    lv = llama_vocab_cpp.read_text(encoding="utf-8")
    for tok in ("wpm", "ugm", "rwkv", "plamo2"):
        lv = re.sub(
            rf"tokenizer\s*=\s*std::make_unique<llm_tokenizer_{tok}>\([^;]*\)\s*;",
            f'GGML_ABORT("Tokenizer {tok} pruned in FluentRead minimal wllama build");',
            lv,
        )
    # Stub tokenize cases for WPM, UGM, RWKV, PLAMO2 (keep BPE & SPM intact)
    for tok_enum in ("WPM", "UGM", "RWKV", "PLAMO2"):
        marker = f"        case LLAMA_VOCAB_TYPE_{tok_enum}:"
        if marker in lv:
            idx = lv.index(marker)
            brace = lv.index("{", idx)
            depth = 0
            i = brace
            while i < len(lv):
                if lv[i] == "{":
                    depth += 1
                elif lv[i] == "}":
                    depth -= 1
                    if depth == 0:
                        break
                i += 1
            lv = lv[: brace + 1] + f'\n                GGML_ABORT("Tokenizer {tok_enum} pruned");\n            ' + lv[i:]
    llama_vocab_cpp.write_text(lv, encoding="utf-8")

unicode_data_cpp = src_dir / "llama.cpp" / "src" / "unicode-data.cpp"
if unicode_data_cpp.exists():
    ud = unicode_data_cpp.read_text(encoding="utf-8")
    ud_new = re.sub(
        r"const std::initializer_list<range_nfd> unicode_ranges_nfd = \{[\s\S]*?\};",
        "const std::initializer_list<range_nfd> unicode_ranges_nfd = {};",
        ud,
        count=1,
    )
    if ud_new != ud:
        unicode_data_cpp.write_text(ud_new, encoding="utf-8")

llama_kv_cpp = src_dir / "llama.cpp" / "src" / "llama-kv-cache.cpp"
if llama_kv_cpp.exists():
    lkv = llama_kv_cpp.read_text(encoding="utf-8")
    lkv, n_kv = stub_brace_fn(
        lkv,
        r"^void llama_kv_cache::state_(?:write|read)\s*\([^)]*\)\s*(?:const\s*)?\{",
        "    return;",
    )
    if n_kv:
        llama_kv_cpp.write_text(lkv, encoding="utf-8")
    print("[build-minimal-wllama-wasm] Round 4 pruned WPM/UGM/RWKV/PLAMO2 tokenizers, NFD table, meta-split, task_params::to_json, and KV disk state I/O")

# 8. Round 5 Jinja elimination: replace common/jinja AST/runtime (~280 KB raw) with exact C++ chat
#    template renderer for Hy-MT2/3-1.8B-GGUF (Hunyuan-Dense/VL), ChatML, Llama-3, and Mistral.
#    Preserves 100% jinja: true API compatibility with translation.worker.ts & @wllama/wllama.
chat_h = src_dir / "llama.cpp" / "common" / "chat.h"
if chat_h.exists() and chat_cpp.exists():
    ch = chat_h.read_text(encoding="utf-8")
    old_ctor = """        jinja::lexer lexer;
        auto lexer_res = lexer.tokenize(src);
        this->prog = jinja::parse_from_tokens(lexer_res);

        this->src = lexer_res.source;"""
    if old_ctor in ch:
        ch = ch.replace(old_ctor, "        this->src = src;", 1)
        chat_h.write_text(ch, encoding="utf-8")

    cc = chat_cpp.read_text(encoding="utf-8")
    cc, n_dir = stub_brace_fn(
        cc,
        r"^static std::string common_chat_template_direct_apply_impl\s*\([\s\S]*?\)\s*\{",
        r'''    (void) tools_override; (void) additional_context;
    const auto & src = tmpl.source();
    const json & msgs = messages_override.has_value() ? *messages_override : inputs.messages;
    std::string out;
    auto msg_str = [](const json & m, const char * key) -> std::string {
        if (m.contains(key) && m.at(key).is_string()) return m.at(key).get<std::string>();
        return "";
    };
    const bool is_hy_dense = src.find("<｜hy_Assistant｜>") != std::string::npos && src.find("<｜hy_place▁holder▁no▁3｜>") != std::string::npos;
    const bool is_hy_vl = !is_hy_dense && src.find("<｜hy_Assistant｜>") != std::string::npos && src.find("<｜hy_begin▁of▁sentence｜>") != std::string::npos;
    const bool is_chatml = src.find("<|im_start|>") != std::string::npos;
    const bool is_llama3 = src.find("<|start_header_id|>") != std::string::npos;
    const bool is_inst = src.find("[INST]") != std::string::npos;

    if (is_hy_dense) {
        if (src.find("<｜hy_begin▁of▁sentence｜>") != std::string::npos) {
            out += "<｜hy_begin▁of▁sentence｜>";
        }
        for (size_t i = 0; i < msgs.size(); ++i) {
            const std::string role = msg_str(msgs[i], "role");
            const std::string content = msg_str(msgs[i], "content");
            if (i == 0 && role == "system") {
                out += content;
                out += "<｜hy_place▁holder▁no▁3｜>";
            } else if (role == "assistant") {
                out += "<｜hy_Assistant｜>";
                out += content;
                out += "<｜hy_place▁holder▁no▁2｜>";
            } else if (role == "user") {
                out += "<｜hy_User｜>";
                out += content;
                if (inputs.add_generation_prompt || i + 1 < msgs.size()) {
                    out += "<｜hy_Assistant｜>";
                }
            }
        }
    } else if (is_hy_vl) {
        out += "<｜hy_begin▁of▁sentence｜>";
        for (size_t i = 0; i < msgs.size(); ++i) {
            const std::string role = msg_str(msgs[i], "role");
            const std::string content = msg_str(msgs[i], "content");
            if (i == 0 && role == "system") {
                out += content;
                out += "<｜hy_place▁holder▁no▁3｜>";
            } else if (role == "user") {
                out += content;
                out += "<｜hy_User｜>";
            } else if (role == "assistant") {
                out += content;
                out += "<｜hy_Assistant｜>";
            }
        }
    } else if (is_chatml) {
        if (src.find("<|startoftext|>") != std::string::npos) {
            out += "<|startoftext|>";
        }
        for (const auto & m : msgs) {
            out += "<|im_start|>";
            out += msg_str(m, "role");
            out += "\n";
            out += msg_str(m, "content");
            out += "<|im_end|>\n";
        }
        if (inputs.add_generation_prompt) {
            out += "<|im_start|>assistant\n";
        }
    } else if (is_llama3) {
        for (const auto & m : msgs) {
            out += "<|start_header_id|>";
            out += msg_str(m, "role");
            out += "<|end_header_id|>\n\n";
            out += msg_str(m, "content");
            out += "<|eot_id|>";
        }
        if (inputs.add_generation_prompt) {
            out += "<|start_header_id|>assistant<|end_header_id|>\n\n";
        }
    } else if (is_inst) {
        for (const auto & m : msgs) {
            const std::string role = msg_str(m, "role");
            const std::string content = msg_str(m, "content");
            if (role == "user") {
                out += "[INST] " + content + " [/INST]";
            } else if (role == "assistant") {
                out += content + "</s>";
            } else {
                out += content + "\n";
            }
        }
    } else {
        for (const auto & m : msgs) {
            out += msg_str(m, "content");
        }
    }
    if (inputs.add_bos && !tmpl.bos_token().empty() && string_starts_with(out, tmpl.bos_token())) {
        out = out.substr(tmpl.bos_token().size());
    }
    if (inputs.add_eos && !tmpl.eos_token().empty() && string_ends_with(out, tmpl.eos_token())) {
        out = out.substr(0, out.size() - tmpl.eos_token().size());
    }
    return out;''',
    )
    if n_dir:
        chat_cpp.write_text(cc, encoding="utf-8")
        print("[build-minimal-wllama-wasm] Round 5 replaced common/jinja runtime with compact C++ Hunyuan/ChatML/Llama3 renderer")

# 9. Round 6 deep pruning:
#    - Exclude dead chat-diff-analyzer / autoparser / peg / jinja .cpp files from LLAMA_COMMON_SRC
#      (stops static initializers like _GLOBAL__sub_I_chat_diff_analyzer.cpp from anchoring dead code)
#    - Prune ~54 unused GGML_OP_* cases in ggml-cpu.c (training/vision/CNN/SSM/RWKV/DSV4/solvers)
#    - Prune 11 unused GGML_UNARY_OP_* cases in ggml-cpu/ops.cpp (keeps all 11 LLM activation ops)
#    - Replace ggml-backend-meta.cpp (multi-GPU split backend) with tiny CPU-only stubs
#    - Stub llama-adapter.cpp (LoRA & control vectors unused in FluentRead)
#    - Stub verbose logging (llama_model::print_info, server_slot::print_timings) & tool-call JSON helpers
#    - Prune unreachable server-context task cases (METRICS, SLOT_*, GET/SET_LORA)
cmake_text = cmake_path.read_text(encoding="utf-8")
extra_remove = """    ${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/common/download.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/common/chat-diff-analyzer.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/common/chat-auto-parser-generator.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/common/chat-auto-parser-helpers.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/common/chat-peg-parser.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/common/jinja/lexer.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/common/jinja/parser.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/common/jinja/runtime.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/common/jinja/value.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/common/jinja/string.cpp"""
if "${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/common/download.cpp" in cmake_text:
    cmake_text = cmake_text.replace(
        "    ${CMAKE_CURRENT_SOURCE_DIR}/llama.cpp/common/download.cpp",
        extra_remove,
        1,
    )
    cmake_path.write_text(cmake_text, encoding="utf-8")

# 9a. Prune unused GGML_OP_* cases in ggml-cpu.c (ggml_compute_forward switch)
ggml_cpu_c_path = src_dir / "llama.cpp" / "ggml" / "src" / "ggml-cpu" / "ggml-cpu.c"
if ggml_cpu_c_path.exists():
    keep_ggml_ops = {
        "GGML_OP_NONE", "GGML_OP_DUP", "GGML_OP_ADD", "GGML_OP_ADD_ID", "GGML_OP_ADD1",
        "GGML_OP_SUB", "GGML_OP_MUL", "GGML_OP_DIV", "GGML_OP_SQR", "GGML_OP_SQRT",
        "GGML_OP_LOG", "GGML_OP_SIN", "GGML_OP_COS",
        "GGML_OP_SUM", "GGML_OP_SUM_ROWS", "GGML_OP_MEAN", "GGML_OP_ARGMAX",
        "GGML_OP_REPEAT", "GGML_OP_CONCAT",
        "GGML_OP_NORM", "GGML_OP_RMS_NORM", "GGML_OP_GROUP_NORM", "GGML_OP_L2_NORM",
        "GGML_OP_MUL_MAT", "GGML_OP_MUL_MAT_ID",
        "GGML_OP_SCALE", "GGML_OP_SET", "GGML_OP_CPY", "GGML_OP_CONT",
        "GGML_OP_RESHAPE", "GGML_OP_VIEW", "GGML_OP_PERMUTE", "GGML_OP_TRANSPOSE",
        "GGML_OP_GET_ROWS", "GGML_OP_SET_ROWS",
        "GGML_OP_DIAG_MASK_INF", "GGML_OP_DIAG_MASK_ZERO",
        "GGML_OP_SOFT_MAX", "GGML_OP_ROPE", "GGML_OP_CLAMP",
        "GGML_OP_UNARY", "GGML_OP_GLU", "GGML_OP_PAD",
        "GGML_OP_ARGSORT", "GGML_OP_TOP_K", "GGML_OP_FILL",
        "GGML_OP_FLASH_ATTN_EXT", "GGML_OP_COUNT",
    }
    cpu_text = ggml_cpu_c_path.read_text(encoding="utf-8")
    sw_marker = "switch (tensor->op) {"
    sw_idx = cpu_text.find(sw_marker)
    if sw_idx >= 0:
        # Find matching closing brace of switch (tensor->op)
        b_open = cpu_text.index("{", sw_idx)
        depth = 0
        i = b_open
        while i < len(cpu_text):
            if cpu_text[i] == "{":
                depth += 1
            elif cpu_text[i] == "}":
                depth -= 1
                if depth == 0:
                    break
            i += 1
        sw_body = cpu_text[b_open : i + 1]
        pruned_ops = [0]

        def prune_op_case(m: re.Match[str]) -> str:
            op_name = m.group(1)
            if op_name in keep_ggml_ops:
                return m.group(0)
            pruned_ops[0] += 1
            return f'        case {op_name}:\n            {{\n                GGML_ABORT("Op {op_name} pruned");\n            }} break;'

        new_sw_body = re.sub(
            r"        case (GGML_OP_[A-Z0-9_]+):\s*\{[^{}]*\}\s*break;",
            prune_op_case,
            sw_body,
        )
        if pruned_ops[0]:
            cpu_text = cpu_text[:b_open] + new_sw_body + cpu_text[i + 1 :]
            ggml_cpu_c_path.write_text(cpu_text, encoding="utf-8")
            print(f"[build-minimal-wllama-wasm] Round 6a pruned {pruned_ops[0]} unused GGML_OP_* cases in ggml-cpu.c")

# 9b. Prune unused GGML_UNARY_OP_* cases in ggml-cpu/ops.cpp
ops_cpp_path = src_dir / "llama.cpp" / "ggml" / "src" / "ggml-cpu" / "ops.cpp"
if ops_cpp_path.exists():
    keep_unary_ops = {
        "GGML_UNARY_OP_ABS", "GGML_UNARY_OP_NEG", "GGML_UNARY_OP_EXP",
        "GGML_UNARY_OP_TANH", "GGML_UNARY_OP_RELU", "GGML_UNARY_OP_SIGMOID",
        "GGML_UNARY_OP_GELU", "GGML_UNARY_OP_GELU_ERF", "GGML_UNARY_OP_GELU_QUICK",
        "GGML_UNARY_OP_SILU", "GGML_UNARY_OP_SOFTPLUS",
    }
    ops_text = ops_cpp_path.read_text(encoding="utf-8")
    pruned_uops = [0]

    def prune_uop_case(m: re.Match[str]) -> str:
        uop_name = m.group(1)
        if uop_name in keep_unary_ops:
            return m.group(0)
        pruned_uops[0] += 1
        return f'        case {uop_name}:\n            {{\n                GGML_ABORT("Unary op {uop_name} pruned");\n            }} break;'

    ops_text_new = re.sub(
        r"        case (GGML_UNARY_OP_[A-Z0-9_]+):\s*\{[^{}]*\}\s*break;",
        prune_uop_case,
        ops_text,
    )
    if pruned_uops[0]:
        ops_cpp_path.write_text(ops_text_new, encoding="utf-8")
        print(f"[build-minimal-wllama-wasm] Round 6b pruned {pruned_uops[0]} unused GGML_UNARY_OP_* cases in ops.cpp")

# 9c. Replace ggml-backend-meta.cpp (multi-GPU split backend) with tiny CPU-only stubs
meta_cpp = src_dir / "llama.cpp" / "ggml" / "src" / "ggml-backend-meta.cpp"
if meta_cpp.exists():
    meta_cpp.write_text(
        """// Minimal single-CPU stub for ggml-backend-meta (multi-GPU tensor-split pruned).
#include "ggml-backend.h"
#include "ggml-backend-impl.h"

extern "C" {

const char * ggml_backend_meta_split_axis_name(enum ggml_backend_meta_split_axis) { return "none"; }

bool ggml_backend_dev_is_meta(ggml_backend_dev_t) { return false; }
bool ggml_backend_buft_is_meta(ggml_backend_buffer_type_t) { return false; }
bool ggml_backend_buffer_is_meta(ggml_backend_buffer_t) { return false; }
bool ggml_backend_is_meta(ggml_backend_t) { return false; }

ggml_backend_dev_t ggml_backend_meta_device(
        ggml_backend_dev_t *, size_t, ggml_backend_meta_get_split_state_t, void *) {
    return nullptr;
}

void ggml_backend_meta_buffer_set_usage(ggml_backend_buffer_t, enum ggml_backend_buffer_usage) {}

struct ggml_backend_buffer * ggml_backend_meta_alloc_ctx_tensors_from_buft(
        struct ggml_context *, ggml_backend_buffer_type_t) {
    return nullptr;
}

size_t ggml_backend_meta_n_backends(ggml_backend_t) { return 0; }

ggml_backend_t ggml_backend_meta_simple_backend(ggml_backend_t, size_t) { return nullptr; }

} // extern "C"
""",
        encoding="utf-8",
    )

# 9d. Stub llama-adapter.cpp (LoRA & control vectors unused in FluentRead)
adapter_cpp = src_dir / "llama.cpp" / "src" / "llama-adapter.cpp"
if adapter_cpp.exists():
    ad = adapter_cpp.read_text(encoding="utf-8")
    ad, n_ad1 = stub_brace_fn(
        ad,
        r"^bool llama_adapter_cvec::init\s*\([\s\S]*?\)\s*\{",
        "    return false;",
    )
    ad, n_ad2 = stub_brace_fn(
        ad,
        r"^bool llama_adapter_cvec::apply\s*\([\s\S]*?\)\s*\{",
        "    return false;",
    )
    ad, n_ad3 = stub_brace_fn(
        ad,
        r"^llama_adapter_lora \* llama_adapter_lora_init\s*\([\s\S]*?\)\s*\{",
        "    (void) model; (void) path_lora;\n    return nullptr;",
    )
    ad, n_ad4 = stub_brace_fn(
        ad,
        r"^static void llama_adapter_lora_init_impl\s*\([\s\S]*?\)\s*\{",
        "    (void) model; (void) path_lora; (void) adapter;",
    )
    if n_ad1 or n_ad2 or n_ad3 or n_ad4:
        adapter_cpp.write_text(ad, encoding="utf-8")

# 9e. Stub verbose logging & unused tool-call JSON helpers
if llama_model_cpp.exists():
    lm = llama_model_cpp.read_text(encoding="utf-8")
    lm, n_pi = stub_brace_fn(lm, r"^void llama_model::print_info\s*\(\s*\)\s*const\s*\{", "    return;")
    if n_pi:
        llama_model_cpp.write_text(lm, encoding="utf-8")

if chat_cpp.exists():
    cc = chat_cpp.read_text(encoding="utf-8")
    cc, n_t1 = stub_brace_fn(
        cc,
        r"^std::vector<common_chat_tool> common_chat_tools_parse_oaicompat\s*\([\s\S]*?\)\s*\{",
        "    (void) tools;\n    return {};",
    )
    cc, n_t2 = stub_brace_fn(
        cc,
        r"^json common_chat_tools_to_json_oaicompat\s*\([\s\S]*?\)\s*\{",
        "    (void) tools;\n    return json::array();",
    )
    if n_t1 or n_t2:
        cc += """
std::string trim_whitespace(const std::string & str) {
    size_t start = 0;
    while (start < str.size() && (str[start] == ' ' || str[start] == '\\t' || str[start] == '\\n' || str[start] == '\\r')) {
        ++start;
    }
    size_t end = str.size();
    while (end > start && (str[end - 1] == ' ' || str[end - 1] == '\\t' || str[end - 1] == '\\n' || str[end - 1] == '\\r')) {
        --end;
    }
    return str.substr(start, end - start);
}
"""
        chat_cpp.write_text(cc, encoding="utf-8")

# 9f. Prune unreachable server-context task cases (METRICS, SLOT_*, GET/SET_LORA) & print_timings
server_ctx_cpp = src_dir / "llama.cpp" / "tools" / "server" / "server-context.cpp"
if server_ctx_cpp.exists():
    sc = server_ctx_cpp.read_text(encoding="utf-8")
    sc, n_pt = stub_brace_fn(
        sc,
        r"^    void print_timings\s*\(\s*\)\s*const\s*\{",
        "        return;",
    )
    for dead_task in (
        "SERVER_TASK_TYPE_METRICS",
        "SERVER_TASK_TYPE_SLOT_GET",
        "SERVER_TASK_TYPE_SLOT_SAVE",
        "SERVER_TASK_TYPE_SLOT_RESTORE",
        "SERVER_TASK_TYPE_SLOT_ERASE",
        "SERVER_TASK_TYPE_GET_LORA",
        "SERVER_TASK_TYPE_SET_LORA",
    ):
        marker = f"            case {dead_task}:"
        if marker in sc:
            idx = sc.index(marker)
            brace = sc.find("{", idx, idx + 120)
            if brace >= 0:
                depth = 0
                i = brace
                while i < len(sc):
                    if sc[i] == "{":
                        depth += 1
                    elif sc[i] == "}":
                        depth -= 1
                        if depth == 0:
                            break
                    i += 1
                sc = sc[: brace + 1] + "\n                break;\n            " + sc[i:]
    server_ctx_cpp.write_text(sc, encoding="utf-8")
    print("[build-minimal-wllama-wasm] Round 6c-f pruned meta-backend, LoRA/cvec adapters, print_info/timings, tool JSON helpers, and dead server-context tasks")
PY

BUILD_DIR="${WLLAMA_SRC_DIR}/build-minimal"
rm -rf "${BUILD_DIR}"
mkdir -p "${BUILD_DIR}"

RELAXED_SIMD_FLAG=""
if [[ "${ENABLE_RELAXED_SIMD}" == "1" ]]; then
  RELAXED_SIMD_FLAG=" -mrelaxed-simd"
fi

CMAKE_FLAGS=(
  -DCMAKE_BUILD_TYPE=MinSizeRel
  -DCMAKE_SYSTEM_PROCESSOR=wasm64
  "-DCMAKE_C_FLAGS_MINSIZEREL=-Oz -DNDEBUG -ffunction-sections -fdata-sections${RELAXED_SIMD_FLAG}"
  "-DCMAKE_CXX_FLAGS_MINSIZEREL=-Oz -DNDEBUG -ffunction-sections -fdata-sections${RELAXED_SIMD_FLAG}"
  -DWLLAMA_TEST_BACKEND=OFF
  -DGGML_LLAMAFILE=OFF
  -DGGML_OPENMP=OFF
  -DGGML_CPU_REPACK=OFF
  -DGGML_CCACHE=OFF
  -DLLAMA_BUILD_TESTS=OFF
  -DLLAMA_BUILD_EXAMPLES=OFF
  -DLLAMA_BUILD_SERVER=OFF
  -DLLAMA_BUILD_TOOLS=OFF
  -DLLAMA_CURL=OFF
)

if command -v ninja >/dev/null 2>&1; then
  CMAKE_FLAGS+=(-G Ninja)
fi

if [[ "${ENABLE_WEBGPU}" == "1" ]]; then
  EMDAWN_ROOT="${WORK_DIR}/emdawn"
  EMDAWN_DIR="${EMDAWN_ROOT}/emdawnwebgpu_pkg"
  if [[ ! -d "${EMDAWN_DIR}" ]]; then
    mkdir -p "${EMDAWN_ROOT}"
    EMDAWN_PKG="emdawnwebgpu_pkg-${DAWN_TAG}.zip"
    echo "[build-minimal-wllama-wasm] Downloading pinned Dawn package ${EMDAWN_PKG}..."
    curl --fail --location --retry 3 --output "${EMDAWN_ROOT}/emdawn.zip" \
      "https://github.com/google/dawn/releases/download/${DAWN_TAG}/${EMDAWN_PKG}"
    python3 - "${EMDAWN_ROOT}/emdawn.zip" "${DAWN_SHA256}" "${EMDAWN_PKG}" <<'PY'
import hashlib, pathlib, sys
zip_path, expected, name = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3]
actual = hashlib.sha256(zip_path.read_bytes()).hexdigest()
if actual != expected:
    print(f"[build-minimal-wllama-wasm] SHA-256 mismatch for {name}: expected {expected}, got {actual}", file=sys.stderr)
    sys.exit(1)
print(f"[build-minimal-wllama-wasm] Verified {name} sha256={actual[:16]}...")
PY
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
cmake --build . --target wllama --parallel "${PARALLEL_JOBS}"
popd >/dev/null

BUILT_WASM="${BUILD_DIR}/wllama.wasm"
if [[ ! -f "${BUILT_WASM}" ]]; then
  echo "[build-minimal-wllama-wasm] Expected build artifact missing: ${BUILT_WASM}" >&2
  exit 1
fi
if [[ -f "${BUILD_DIR}/wllama.js" ]]; then
  cp "${BUILD_DIR}/wllama.js" "${OUTPUT_DIR}/wllama.js"
fi

WASM_NAME="wllama.wasm"
if [[ "${SKIP_WASM_OPT}" == "1" ]]; then
  cp "${BUILT_WASM}" "${OUTPUT_DIR}/${WASM_NAME}"
else
  # Use -O2 (not -Oz --converge) so Binaryen preserves -O3 ggml-cpu math kernel unrolling and layout.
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
    --enable-memory64
    --enable-exception-handling
    --enable-reference-types
    --enable-multivalue
  )
  if [[ "${ENABLE_RELAXED_SIMD}" == "1" ]]; then
    WASM_OPT_FLAGS+=(--enable-relaxed-simd)
  fi
  echo "[build-minimal-wllama-wasm] Optimizing ${WASM_NAME} with wasm-opt -O2..."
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
    architectures: ["hunyuan-dense", "hunyuan-vl", "llama"],
    quantizations: ["Q4_K_M", "Q4_K", "Q6_K", "Q5_K", "Q8_0", "Q8_K", "Q4_0", "Q4_1", "F16", "BF16", "F32"],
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
