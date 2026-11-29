/**
 * @file scripts/wasm/transformers-v3-slim-build.ts
 * 文件职责：为本地翻译、视频字幕转写与信息高亮三个 Worker 提供按需模块化的 `@huggingface/transformers`（3.8.1）构建插件。
 * 主要内容：
 * - 严格锁定上游 `@huggingface/transformers@3.8.1` 版本与关键源码文件，避免静默漂移；
 * - 仅将非 `@uzen/kokoro-js` 导入的 `@huggingface/transformers` 重定向到精简虚拟入口，保持与 `kokoroTransformersBuildPlugin`（v4.2.0）完全隔离；
 * - 从上游 `src/models.js`、`src/pipelines.js`、`src/tokenizers.js` 按唯一锚点确定性裁剪出 3 个 Worker 实际可达的架构（Marian、M2M100/NLLB、Whisper、Qwen2/Qwen3/Llama/Gemma/Gemma2/Gemma3/SmolLM3）、两条流水线（`translation`、`automatic-speech-recognition`）及对应分词器与处理器，剔除 200+ 个视觉/多模态模型、60+ 个图像/视频/音频处理器、`RawImage` 与 `@huggingface/jinja` 模板引擎；
 * - 按唯一锚点修复上游 `src/backends/onnx.js` 中 `webInferenceChain` 单次推理失败后永久毒化队列的缺陷。
 * 模块边界：纯构建期 Vite/Rolldown 插件，不修改 `node_modules`，不改变正常推理语义或 `onnxruntime-web` 共享解析。
 */
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Plugin} from 'vite';

const PROJECT_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const EXPECTED_TRANSFORMERS_V3_VERSION = '3.8.1';

const VIRTUAL_ENTRY_ID = '\0fluentread-transformers-v3-slim:entry';
const VIRTUAL_PROCESSORS_ID = '\0fluentread-transformers-v3-slim:processors';
const VIRTUAL_IMAGE_PROCESSORS_ID = '\0fluentread-transformers-v3-slim:image-processors';
const VIRTUAL_FEATURE_EXTRACTORS_ID = '\0fluentread-transformers-v3-slim:feature-extractors';
const VIRTUAL_STUB_EMPTY = '\0fluentread-transformers-v3-slim:empty';
const VIRTUAL_STUB_JINJA = '\0fluentread-transformers-v3-slim:jinja';
const VIRTUAL_STUB_IMAGE = '\0fluentread-transformers-v3-slim:raw-image';

const REQUIRED_SOURCE_FILES = [
    'env.js',
    'configs.js',
    'models.js',
    'pipelines.js',
    'tokenizers.js',
    'backends/onnx.js',
    'utils/tensor.js',
    'generation/stopping_criteria.js',
    'models/auto/processing_auto.js',
    'models/auto/feature_extraction_auto.js',
    'models/whisper/processing_whisper.js',
    'models/whisper/feature_extraction_whisper.js',
    'models/whisper/common_whisper.js',
    'models/whisper/generation_whisper.js',
] as const;

const EMPTY_STUB_SPECIFIERS = new Set([
    'node:fs',
    'node:path',
    'node:url',
    'onnxruntime-node',
    'sharp',
]);

function normalizePath(filePath: string): string {
    return filePath.split('?')[0]!.replace(/\\/g, '/');
}

function normalizeNewlines(source: string): string {
    return source.replace(/\r\n/g, '\n');
}

function isKokoroJsImporter(importer: string | undefined): boolean {
    if (!importer) return false;
    const normalized = normalizePath(importer);
    return normalized.includes('/@uzen/kokoro-js/') || normalized.includes('/@uzen+kokoro-js@');
}

function findUniqueIndex(source: string, anchor: string, label: string): number {
    const first = source.indexOf(anchor);
    if (first === -1 || source.indexOf(anchor, first + 1) !== -1) {
        throw new Error(`Missing or ambiguous @huggingface/transformers@3.8.1 anchor: ${label}`);
    }
    return first;
}

function sliceBetween(source: string, startAnchor: string, endAnchor: string, label: string): string {
    const start = findUniqueIndex(source, startAnchor, `${label} (start)`);
    const end = findUniqueIndex(source, endAnchor, `${label} (end)`);
    if (end <= start) {
        throw new Error(`Invalid @huggingface/transformers@3.8.1 anchor order: ${label}`);
    }
    return source.slice(start, end);
}

function removeUnique(source: string, target: string, label: string): string {
    const idx = findUniqueIndex(source, target, label);
    return `${source.slice(0, idx)}${source.slice(idx + target.length)}`;
}

/** 校验 `@huggingface/transformers` 版本锁定为 3.8.1 并解析其 `src/` 目录及符号链接前缀。 */
export function resolveTransformersV3Src(projectRoot = PROJECT_ROOT): {
    readonly realSrcDir: string;
    readonly srcPrefixes: readonly string[];
} {
    const require = createRequire(resolve(projectRoot, 'package.json'));
    const entryPath = require.resolve('@huggingface/transformers');
    const packageRoot = dirname(dirname(entryPath));
    const packageJsonPath = resolve(packageRoot, 'package.json');
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as {version?: unknown};
    if (packageJson.version !== EXPECTED_TRANSFORMERS_V3_VERSION) {
        throw new Error(
            `Unsupported @huggingface/transformers version ${String(packageJson.version)} (expected ${EXPECTED_TRANSFORMERS_V3_VERSION}): review slim transformers v3 build plugin`,
        );
    }

    const srcDir = resolve(packageRoot, 'src');
    const realSrcDir = fs.realpathSync(srcDir);
    for (const rel of REQUIRED_SOURCE_FILES) {
        const target = resolve(realSrcDir, rel);
        if (!fs.existsSync(target)) {
            throw new Error(`Missing required @huggingface/transformers@${EXPECTED_TRANSFORMERS_V3_VERSION} source file: ${rel}`);
        }
    }

    const prefixes = new Set<string>([
        `${normalizePath(srcDir)}/`,
        `${normalizePath(realSrcDir)}/`,
    ]);
    return {realSrcDir, srcPrefixes: [...prefixes]};
}

/** 裁剪 `src/models.js`，仅保留 `PreTrainedModel` 核心及 3 个 Worker 可达的翻译/语音/因果语言模型架构。 */
export function pruneTransformersV3ModelsSource(rawSource: string): string {
    const source = normalizeNewlines(rawSource);
    const bertAnchor = '// Bert models\nexport class BertPreTrainedModel extends PreTrainedModel { }';
    const coreEnd = findUniqueIndex(source, bertAnchor, 'models.js core end');
    const core = removeUnique(
        source.slice(0, coreEnd),
        "import { RawImage } from './utils/image.js';\n",
        'models.js RawImage import',
    );

    const whisperSection = sliceBetween(
        source,
        '// Whisper models\nexport class WhisperPreTrainedModel extends PreTrainedModel {',
        'export class LiteWhisperForConditionalGeneration extends WhisperForConditionalGeneration { }',
        'models.js Whisper models',
    );

    const pretrainedMixin = sliceBetween(
        source,
        'export class PretrainedMixin {',
        'const MODEL_MAPPING_NAMES_ENCODER_ONLY = new Map([',
        'models.js PretrainedMixin',
    );

    const slimTail = [
        '// Slimmed CausalLM architectures (information-highlight & compact local LLMs)',
        'export class Qwen2PreTrainedModel extends PreTrainedModel {}',
        'export class Qwen2Model extends Qwen2PreTrainedModel {}',
        'export class Qwen2ForCausalLM extends Qwen2PreTrainedModel {}',
        'export class Qwen3PreTrainedModel extends PreTrainedModel {}',
        'export class Qwen3Model extends Qwen3PreTrainedModel {}',
        'export class Qwen3ForCausalLM extends Qwen3PreTrainedModel {}',
        'export class LlamaPreTrainedModel extends PreTrainedModel {}',
        'export class LlamaModel extends LlamaPreTrainedModel {}',
        'export class LlamaForCausalLM extends LlamaPreTrainedModel {}',
        'export class GemmaPreTrainedModel extends PreTrainedModel {}',
        'export class GemmaModel extends GemmaPreTrainedModel {}',
        'export class GemmaForCausalLM extends GemmaPreTrainedModel {}',
        'export class Gemma2PreTrainedModel extends PreTrainedModel {}',
        'export class Gemma2Model extends Gemma2PreTrainedModel {}',
        'export class Gemma2ForCausalLM extends Gemma2PreTrainedModel {}',
        'export class Gemma3PreTrainedModel extends PreTrainedModel {}',
        'export class Gemma3Model extends Gemma3PreTrainedModel {}',
        'export class Gemma3ForCausalLM extends Gemma3PreTrainedModel {}',
        'export class SmolLM3PreTrainedModel extends PreTrainedModel {}',
        'export class SmolLM3Model extends SmolLM3PreTrainedModel {}',
        'export class SmolLM3ForCausalLM extends SmolLM3PreTrainedModel {}',
        '',
        '// Slimmed Seq2Seq translation architectures (OPUS-MT Marian, M2M100, NLLB-200)',
        'export class MarianPreTrainedModel extends PreTrainedModel {}',
        'export class MarianModel extends MarianPreTrainedModel {}',
        'export class MarianMTModel extends MarianPreTrainedModel {}',
        'export class M2M100PreTrainedModel extends PreTrainedModel {}',
        'export class M2M100Model extends M2M100PreTrainedModel {}',
        'export class M2M100ForConditionalGeneration extends M2M100PreTrainedModel {}',
        '',
        pretrainedMixin,
        'const MODEL_MAPPING_NAMES_ENCODER_ONLY = new Map();',
        'const MODEL_MAPPING_NAMES_ENCODER_DECODER = new Map([',
        "    ['marian', ['MarianModel', MarianModel]],",
        "    ['whisper', ['WhisperModel', WhisperModel]],",
        "    ['m2m_100', ['M2M100Model', M2M100Model]],",
        ']);',
        'const MODEL_MAPPING_NAMES_DECODER_ONLY = new Map([',
        "    ['llama', ['LlamaModel', LlamaModel]],",
        "    ['smollm3', ['SmolLM3Model', SmolLM3Model]],",
        "    ['gemma', ['GemmaModel', GemmaModel]],",
        "    ['gemma2', ['Gemma2Model', Gemma2Model]],",
        "    ['gemma3_text', ['Gemma3Model', Gemma3Model]],",
        "    ['qwen2', ['Qwen2Model', Qwen2Model]],",
        "    ['qwen3', ['Qwen3Model', Qwen3Model]],",
        ']);',
        'const MODEL_FOR_SPEECH_SEQ_2_SEQ_MAPPING_NAMES = new Map([',
        "    ['whisper', ['WhisperForConditionalGeneration', WhisperForConditionalGeneration]],",
        ']);',
        'const MODEL_FOR_SEQ_TO_SEQ_CAUSAL_LM_MAPPING_NAMES = new Map([',
        "    ['marian', ['MarianMTModel', MarianMTModel]],",
        "    ['m2m_100', ['M2M100ForConditionalGeneration', M2M100ForConditionalGeneration]],",
        ']);',
        'const MODEL_FOR_CAUSAL_LM_MAPPING_NAMES = new Map([',
        "    ['llama', ['LlamaForCausalLM', LlamaForCausalLM]],",
        "    ['smollm3', ['SmolLM3ForCausalLM', SmolLM3ForCausalLM]],",
        "    ['gemma', ['GemmaForCausalLM', GemmaForCausalLM]],",
        "    ['gemma2', ['Gemma2ForCausalLM', Gemma2ForCausalLM]],",
        "    ['gemma3_text', ['Gemma3ForCausalLM', Gemma3ForCausalLM]],",
        "    ['qwen2', ['Qwen2ForCausalLM', Qwen2ForCausalLM]],",
        "    ['qwen3', ['Qwen3ForCausalLM', Qwen3ForCausalLM]],",
        ']);',
        'const MODEL_FOR_VISION_2_SEQ_MAPPING_NAMES = new Map();',
        'const CUSTOM_ARCHITECTURES = new Map();',
        '',
        'const MODEL_CLASS_TYPE_MAPPING = [',
        '    [MODEL_MAPPING_NAMES_ENCODER_ONLY, MODEL_TYPES.EncoderOnly],',
        '    [MODEL_MAPPING_NAMES_ENCODER_DECODER, MODEL_TYPES.EncoderDecoder],',
        '    [MODEL_MAPPING_NAMES_DECODER_ONLY, MODEL_TYPES.DecoderOnly],',
        '    [MODEL_FOR_SEQ_TO_SEQ_CAUSAL_LM_MAPPING_NAMES, MODEL_TYPES.Seq2Seq],',
        '    [MODEL_FOR_SPEECH_SEQ_2_SEQ_MAPPING_NAMES, MODEL_TYPES.Seq2Seq],',
        '    [MODEL_FOR_CAUSAL_LM_MAPPING_NAMES, MODEL_TYPES.DecoderOnly],',
        '];',
        'for (const [mappings, type] of MODEL_CLASS_TYPE_MAPPING) {',
        '    for (const [name, model] of mappings.values()) {',
        '        MODEL_TYPE_MAPPING.set(name, type);',
        '        MODEL_CLASS_TO_NAME_MAPPING.set(model, name);',
        '        MODEL_NAME_TO_CLASS_MAPPING.set(name, model);',
        '    }',
        '}',
        '',
        'export class AutoModel extends PretrainedMixin {',
        '    static MODEL_CLASS_MAPPINGS = MODEL_CLASS_TYPE_MAPPING.map(x => x[0]);',
        '    static BASE_IF_FAIL = true;',
        '}',
        'export class AutoModelForSeq2SeqLM extends PretrainedMixin {',
        '    static MODEL_CLASS_MAPPINGS = [MODEL_FOR_SEQ_TO_SEQ_CAUSAL_LM_MAPPING_NAMES];',
        '}',
        'export class AutoModelForSpeechSeq2Seq extends PretrainedMixin {',
        '    static MODEL_CLASS_MAPPINGS = [MODEL_FOR_SPEECH_SEQ_2_SEQ_MAPPING_NAMES];',
        '}',
        'export class AutoModelForCausalLM extends PretrainedMixin {',
        '    static MODEL_CLASS_MAPPINGS = [MODEL_FOR_CAUSAL_LM_MAPPING_NAMES];',
        '}',
        '',
    ].join('\n');

    return `${core}\n${whisperSection}\n${slimTail}`;
}

/** 裁剪 `src/pipelines.js`，仅保留 `translation` 与 `automatic-speech-recognition` 两条生产流水线。 */
export function pruneTransformersV3PipelinesSource(rawSource: string): string {
    const source = normalizeNewlines(rawSource);
    const prepareAudios = sliceBetween(
        source,
        'async function prepareAudios(audios, sampling_rate) {',
        'function get_bounding_box(box, asInteger) {',
        'pipelines.js prepareAudios',
    );
    const basePipeline = sliceBetween(
        source,
        'export class Pipeline extends Callable {',
        'export class TextClassificationPipeline extends',
        'pipelines.js Pipeline',
    );
    const text2TextPipeline = sliceBetween(
        source,
        'export class Text2TextGenerationPipeline extends',
        'export class SummarizationPipeline extends',
        'pipelines.js Text2TextGenerationPipeline',
    );
    const translationPipeline = sliceBetween(
        source,
        'export class TranslationPipeline extends',
        'function isChat(x) {',
        'pipelines.js TranslationPipeline',
    );
    const asrPipeline = sliceBetween(
        source,
        'export class AutomaticSpeechRecognitionPipeline extends',
        'export class ImageToTextPipeline extends',
        'pipelines.js AutomaticSpeechRecognitionPipeline',
    );
    const pipelineFactoryStart = findUniqueIndex(source, 'export async function pipeline(', 'pipelines.js pipeline factory');
    const pipelineFactory = source.slice(pipelineFactoryStart);

    return [
        "import { AutoTokenizer, PreTrainedTokenizer } from './tokenizers.js';",
        "import { AutoModelForSeq2SeqLM, AutoModelForSpeechSeq2Seq, PreTrainedModel } from './models.js';",
        "import { AutoProcessor } from './models/auto/processing_auto.js';",
        "import { Processor } from './base/processing_utils.js';",
        "import { Callable } from './utils/generic.js';",
        "import { dispatchCallback } from './utils/core.js';",
        "import { max, round } from './utils/maths.js';",
        "import { read_audio } from './utils/audio.js';",
        "import { Tensor } from './utils/tensor.js';",
        '',
        prepareAudios,
        basePipeline,
        text2TextPipeline,
        translationPipeline,
        asrPipeline,
        'const SUPPORTED_TASKS = Object.freeze({',
        '    "translation": {',
        '        "tokenizer": AutoTokenizer,',
        '        "pipeline": TranslationPipeline,',
        '        "model": AutoModelForSeq2SeqLM,',
        '        "default": { "model": "Xenova/t5-small" },',
        '        "type": "text",',
        '    },',
        '    "automatic-speech-recognition": {',
        '        "tokenizer": AutoTokenizer,',
        '        "pipeline": AutomaticSpeechRecognitionPipeline,',
        '        "model": [AutoModelForSpeechSeq2Seq],',
        '        "processor": AutoProcessor,',
        '        "default": { "model": "Xenova/whisper-tiny.en" },',
        '        "type": "multimodal",',
        '    },',
        '});',
        'const TASK_ALIASES = Object.freeze({',
        '    "asr": "automatic-speech-recognition",',
        '});',
        '',
        pipelineFactory,
    ].join('\n');
}

/** 裁剪 `src/tokenizers.js`，保留 `PreTrainedTokenizer` 核心与 Marian/M2M100/NLLB/Whisper/Qwen2/Llama/Gemma 分词器子类。 */
export function pruneTransformersV3TokenizersSource(rawSource: string): string {
    const source = normalizeNewlines(rawSource);
    const coreEnd = findUniqueIndex(
        source,
        'export class BertTokenizer extends PreTrainedTokenizer {',
        'tokenizers.js core end',
    );
    const core = source.slice(0, coreEnd);

    const llamaSection = sliceBetween(
        source,
        'const SPIECE_UNDERLINE = "▁";\n\nexport class LlamaTokenizer extends PreTrainedTokenizer {',
        'export class CodeLlamaTokenizer extends PreTrainedTokenizer { }',
        'tokenizers.js LlamaTokenizer',
    );
    const translationAndWhisperSection = sliceBetween(
        source,
        'function _build_translation_inputs(self, raw_inputs, tokenizer_options, generate_kwargs) {',
        'export class CodeGenTokenizer extends PreTrainedTokenizer { }',
        'tokenizers.js NLLB/M2M100/Whisper tokenizers',
    );
    const marianSection = sliceBetween(
        source,
        'export class MarianTokenizer extends PreTrainedTokenizer {',
        'export class Wav2Vec2CTCTokenizer extends PreTrainedTokenizer { }',
        'tokenizers.js MarianTokenizer',
    );

    const autoStart = findUniqueIndex(source, 'export class AutoTokenizer {', 'tokenizers.js AutoTokenizer');
    const autoTail = source.slice(autoStart);
    const fromPretrainedStart = findUniqueIndex(
        autoTail,
        '    static async from_pretrained(pretrained_model_name_or_path, {',
        'tokenizers.js AutoTokenizer.from_pretrained',
    );
    const autoFromPretrained = autoTail.slice(fromPretrainedStart);

    return [
        core,
        llamaSection,
        'export class Qwen2Tokenizer extends PreTrainedTokenizer {}',
        'export class GemmaTokenizer extends PreTrainedTokenizer {}',
        '',
        translationAndWhisperSection,
        marianSection,
        'export class AutoTokenizer {',
        '    static TOKENIZER_CLASS_MAPPING = {',
        '        WhisperTokenizer,',
        '        MarianTokenizer,',
        '        NllbTokenizer,',
        '        M2M100Tokenizer,',
        '        Qwen2Tokenizer,',
        '        LlamaTokenizer,',
        '        GemmaTokenizer,',
        '        PreTrainedTokenizer,',
        '    };',
        '',
        autoFromPretrained,
    ].join('\n');
}

/** 修复 `src/backends/onnx.js` 中 `webInferenceChain` 单次推理失败后永久毒化后续调用的问题。 */
export function patchTransformersV3OnnxBackendSource(rawSource: string): string {
    const source = normalizeNewlines(rawSource);
    const target = [
        'export async function runInferenceSession(session, ortFeed) {',
        '    const run = () => session.run(ortFeed);',
        '    const output = await (IS_WEB_ENV',
        '        ? (webInferenceChain = webInferenceChain.then(run))',
        '        : run()',
        '    );',
        '    return output;',
        '}',
    ].join('\n');
    const replacement = [
        'export async function runInferenceSession(session, ortFeed) {',
        '    const run = () => session.run(ortFeed);',
        '    if (!IS_WEB_ENV) return await run();',
        '    const next = webInferenceChain.then(run, run);',
        '    webInferenceChain = next.catch(() => {});',
        '    return await next;',
        '}',
    ].join('\n');
    const idx = findUniqueIndex(source, target, 'backends/onnx.js runInferenceSession');
    return `${source.slice(0, idx)}${replacement}${source.slice(idx + target.length)}`;
}

function buildSlimEntryCode(realSrcDir: string): string {
    const srcImport = (rel: string): string => JSON.stringify(normalizePath(resolve(realSrcDir, rel)));
    return [
        `export { env } from ${srcImport('env.js')};`,
        `export { AutoConfig, PretrainedConfig } from ${srcImport('configs.js')};`,
        `export {`,
        `    PreTrainedModel,`,
        `    AutoModel,`,
        `    AutoModelForCausalLM,`,
        `    AutoModelForSeq2SeqLM,`,
        `    AutoModelForSpeechSeq2Seq,`,
        `    MarianModel,`,
        `    MarianMTModel,`,
        `    M2M100Model,`,
        `    M2M100ForConditionalGeneration,`,
        `    WhisperModel,`,
        `    WhisperForConditionalGeneration,`,
        `    Qwen2Model,`,
        `    Qwen2ForCausalLM,`,
        `    Qwen3Model,`,
        `    Qwen3ForCausalLM,`,
        `    LlamaModel,`,
        `    LlamaForCausalLM,`,
        `    GemmaModel,`,
        `    GemmaForCausalLM,`,
        `    Gemma2Model,`,
        `    Gemma2ForCausalLM,`,
        `    Gemma3Model,`,
        `    Gemma3ForCausalLM,`,
        `    SmolLM3Model,`,
        `    SmolLM3ForCausalLM,`,
        `} from ${srcImport('models.js')};`,
        `export {`,
        `    AutoTokenizer,`,
        `    PreTrainedTokenizer,`,
        `    MarianTokenizer,`,
        `    M2M100Tokenizer,`,
        `    NllbTokenizer,`,
        `    WhisperTokenizer,`,
        `    Qwen2Tokenizer,`,
        `    LlamaTokenizer,`,
        `    GemmaTokenizer,`,
        `} from ${srcImport('tokenizers.js')};`,
        `export {`,
        `    Pipeline,`,
        `    Text2TextGenerationPipeline,`,
        `    TranslationPipeline,`,
        `    AutomaticSpeechRecognitionPipeline,`,
        `    pipeline,`,
        `} from ${srcImport('pipelines.js')};`,
        `export { AutoProcessor } from ${srcImport('models/auto/processing_auto.js')};`,
        `export { AutoFeatureExtractor } from ${srcImport('models/auto/feature_extraction_auto.js')};`,
        `export { WhisperProcessor } from ${srcImport('models/whisper/processing_whisper.js')};`,
        `export { WhisperFeatureExtractor } from ${srcImport('models/whisper/feature_extraction_whisper.js')};`,
        `export { Tensor } from ${srcImport('utils/tensor.js')};`,
        `export { InterruptableStoppingCriteria, StoppingCriteria, StoppingCriteriaList } from ${srcImport('generation/stopping_criteria.js')};`,
        '',
    ].join('\n');
}

/**
 * 为本地翻译、视频字幕转写与信息高亮 Worker 注入精简版 `@huggingface/transformers`（3.8.1）构建入口，
 * 剔除无关视觉/多模态架构、图像处理器、其余 23 条流水线与 `@huggingface/jinja` 模板引擎。
 */
export function transformersV3SlimBuildPlugin(projectRoot = PROJECT_ROOT): Plugin {
    const {realSrcDir, srcPrefixes} = resolveTransformersV3Src(projectRoot);
    const entryCode = buildSlimEntryCode(realSrcDir);
    const slimProcessorsCode = `export { WhisperProcessor } from ${JSON.stringify(normalizePath(resolve(realSrcDir, 'models/whisper/processing_whisper.js')))};\n`;
    const slimFeatureExtractorsCode = `export { WhisperFeatureExtractor } from ${JSON.stringify(normalizePath(resolve(realSrcDir, 'models/whisper/feature_extraction_whisper.js')))};\n`;

    let cachedModels: string | undefined;
    let cachedPipelines: string | undefined;
    let cachedTokenizers: string | undefined;
    let cachedOnnxBackend: string | undefined;

    const getPrunedModels = (): string => (
        cachedModels ??= pruneTransformersV3ModelsSource(fs.readFileSync(resolve(realSrcDir, 'models.js'), 'utf8'))
    );
    const getPrunedPipelines = (): string => (
        cachedPipelines ??= pruneTransformersV3PipelinesSource(fs.readFileSync(resolve(realSrcDir, 'pipelines.js'), 'utf8'))
    );
    const getPrunedTokenizers = (): string => (
        cachedTokenizers ??= pruneTransformersV3TokenizersSource(fs.readFileSync(resolve(realSrcDir, 'tokenizers.js'), 'utf8'))
    );
    const getPatchedOnnxBackend = (): string => (
        cachedOnnxBackend ??= patchTransformersV3OnnxBackendSource(fs.readFileSync(resolve(realSrcDir, 'backends/onnx.js'), 'utf8'))
    );

    const matchSrcRelative = (filePath: string | undefined): string | null => {
        if (!filePath) return null;
        const normalized = normalizePath(filePath);
        for (const prefix of srcPrefixes) {
            if (normalized.startsWith(prefix)) {
                return normalized.slice(prefix.length);
            }
        }
        return null;
    };

    return {
        name: 'fluentread-transformers-v3-slim',
        enforce: 'pre',
        resolveId(source, importer) {
            if (source === '@huggingface/transformers') {
                if (isKokoroJsImporter(importer)) return null;
                return VIRTUAL_ENTRY_ID;
            }
            const importerRel = matchSrcRelative(importer);
            if (importerRel === null) return null;

            if (EMPTY_STUB_SPECIFIERS.has(source)) return VIRTUAL_STUB_EMPTY;
            if (source === '@huggingface/jinja') return VIRTUAL_STUB_JINJA;

            if (source.startsWith('.')) {
                const resolvedRel = matchSrcRelative(resolve(dirname(normalizePath(importer!)), source));
                if (resolvedRel === 'models/processors.js') return VIRTUAL_PROCESSORS_ID;
                if (resolvedRel === 'models/image_processors.js') return VIRTUAL_IMAGE_PROCESSORS_ID;
                if (resolvedRel === 'models/feature_extractors.js') return VIRTUAL_FEATURE_EXTRACTORS_ID;
                if (resolvedRel === 'utils/image.js') return VIRTUAL_STUB_IMAGE;
            }
            return null;
        },
        load(id) {
            if (id === VIRTUAL_ENTRY_ID) return entryCode;
            if (id === VIRTUAL_PROCESSORS_ID) return slimProcessorsCode;
            if (id === VIRTUAL_IMAGE_PROCESSORS_ID) return 'export {};\n';
            if (id === VIRTUAL_FEATURE_EXTRACTORS_ID) return slimFeatureExtractorsCode;
            if (id === VIRTUAL_STUB_EMPTY) return 'export default {};\n';
            if (id === VIRTUAL_STUB_JINJA) {
                return 'export class Template { constructor() { throw new Error("Chat templates are not bundled in the slim transformers v3 runtime."); } }\n';
            }
            if (id === VIRTUAL_STUB_IMAGE) {
                return 'export class RawImage { constructor() { throw new Error("Image processing is not bundled in the slim transformers v3 runtime."); } static async read() { throw new Error("Image processing is not bundled in the slim transformers v3 runtime."); } static fromTensor() { throw new Error("Image processing is not bundled in the slim transformers v3 runtime."); } }\n';
            }

            const rel = matchSrcRelative(id);
            if (rel === 'models.js') return getPrunedModels();
            if (rel === 'pipelines.js') return getPrunedPipelines();
            if (rel === 'tokenizers.js') return getPrunedTokenizers();
            if (rel === 'backends/onnx.js') return getPatchedOnnxBackend();
            return null;
        },
    };
}
