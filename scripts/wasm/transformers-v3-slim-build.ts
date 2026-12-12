/**
 * @file scripts/wasm/transformers-v3-slim-build.ts
 * 文件职责：将本地翻译与视频字幕转写两个 Worker 的 `@huggingface/transformers` 统一收口到已安装的 `@huggingface/transformers-kokoro`（4.2.0）精简运行时，彻底消除 v3.8.1 重复打包。
 * 主要内容：
 * - 严格锁定上游 `@huggingface/transformers-kokoro`（v4.2.0）版本与关键模块化源码文件，避免静默漂移；
 * - 仅将非 `@uzen/kokoro-js` 导入的 `@huggingface/transformers` 重定向到基于 v4.2.0 的精简虚拟入口，与 `kokoroTransformersBuildPlugin` 共享同一套 `env`/`Tensor`/`modeling_utils`/`backends/onnx` 单例，实现 0 字节 v3.8.1 打包；
 * - 拦截 v4.2.0 的全量桶文件（`models/models.js`、`models/registry.js`、`models/tokenizers.js`、`models/processors.js`、`models/image_processors.js`、`models/feature_extractors.js`、`pipelines/index.js`、`utils/image.js`），仅保留生产可达的 4 个模型架构（Marian、M2M100/NLLB、Whisper、StyleTextToSpeech2）、2 条流水线（`translation`、`automatic-speech-recognition`）及对应分词器与处理器；
 * - 按唯一锚点修复上游 `src/backends/onnx.js` 中 `webInferenceChain` 单次推理失败后永久毒化队列的缺陷。
 * 模块边界：纯构建期 Vite/Rolldown 插件，不修改 `node_modules`，不改变正常推理语义或 `onnxruntime-web` 共享解析。
 */
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Plugin} from 'vite';

const PROJECT_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const EXPECTED_TRANSFORMERS_V4_VERSION = '4.2.0';
/** 兼容既有测试导出名，现指向统一收口后的 v4.2.0 版本。 */
export const EXPECTED_TRANSFORMERS_V3_VERSION = EXPECTED_TRANSFORMERS_V4_VERSION;

const VIRTUAL_ENTRY_ID = '\0fluentread-transformers-v4-slim:entry';
const VIRTUAL_MODELS_ID = '\0fluentread-transformers-v4-slim:models';
const VIRTUAL_REGISTRY_ID = '\0fluentread-transformers-v4-slim:registry';
const VIRTUAL_TOKENIZERS_ID = '\0fluentread-transformers-v4-slim:tokenizers';
const VIRTUAL_PROCESSORS_ID = '\0fluentread-transformers-v4-slim:processors';
const VIRTUAL_IMAGE_PROCESSORS_ID = '\0fluentread-transformers-v4-slim:image-processors';
const VIRTUAL_FEATURE_EXTRACTORS_ID = '\0fluentread-transformers-v4-slim:feature-extractors';
const VIRTUAL_PIPELINES_INDEX_ID = '\0fluentread-transformers-v4-slim:pipelines-index';
const VIRTUAL_STUB_EMPTY = '\0fluentread-transformers-v4-slim:empty';
const VIRTUAL_STUB_STREAM = '\0fluentread-transformers-v4-slim:node-stream';
const VIRTUAL_STUB_STREAM_PROMISES = '\0fluentread-transformers-v4-slim:node-stream-promises';
const VIRTUAL_STUB_JINJA = '\0fluentread-transformers-v4-slim:jinja';
const VIRTUAL_STUB_IMAGE = '\0fluentread-transformers-v4-slim:raw-image';

const REQUIRED_SOURCE_FILES = [
    'env.js',
    'configs.js',
    'backends/onnx.js',
    'utils/tensor.js',
    'utils/audio.js',
    'tokenization_utils.js',
    'generation/stopping_criteria.js',
    'models/modeling_utils.js',
    'models/auto/modeling_auto.js',
    'models/auto/tokenization_auto.js',
    'models/auto/processing_auto.js',
    'models/auto/feature_extraction_auto.js',
    'models/marian/modeling_marian.js',
    'models/marian/tokenization_marian.js',
    'models/m2m_100/modeling_m2m_100.js',
    'models/m2m_100/tokenization_m2m_100.js',
    'models/nllb/tokenization_nllb.js',
    'models/whisper/modeling_whisper.js',
    'models/whisper/tokenization_whisper.js',
    'models/whisper/processing_whisper.js',
    'models/whisper/feature_extraction_whisper.js',
    'models/style_text_to_speech_2/modeling_style_text_to_speech_2.js',
    'pipelines.js',
    'pipelines/_base.js',
    'pipelines/text2text-generation.js',
    'pipelines/translation.js',
    'pipelines/automatic-speech-recognition.js',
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
        throw new Error(`Missing or ambiguous @huggingface/transformers@${EXPECTED_TRANSFORMERS_V4_VERSION} anchor: ${label}`);
    }
    return first;
}

/** 校验统一后的 `@huggingface/transformers-kokoro`（v4.2.0）版本锁定并解析其 `src/` 目录及符号链接前缀。 */
export function resolveTransformersV4Src(projectRoot = PROJECT_ROOT): {
    readonly realSrcDir: string;
    readonly srcPrefixes: readonly string[];
} {
    const require = createRequire(resolve(projectRoot, 'package.json'));
    const entryPath = require.resolve('@huggingface/transformers-kokoro');
    const packageRoot = dirname(dirname(entryPath));
    const packageJsonPath = resolve(packageRoot, 'package.json');
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as {version?: unknown};
    if (packageJson.version !== EXPECTED_TRANSFORMERS_V4_VERSION) {
        throw new Error(
            `Unsupported @huggingface/transformers-kokoro version ${String(packageJson.version)} (expected ${EXPECTED_TRANSFORMERS_V4_VERSION}): review unified slim transformers v4 build plugin`,
        );
    }

    const srcDir = resolve(packageRoot, 'src');
    const realSrcDir = fs.realpathSync(srcDir);
    for (const rel of REQUIRED_SOURCE_FILES) {
        const target = resolve(realSrcDir, rel);
        if (!fs.existsSync(target)) {
            throw new Error(`Missing required @huggingface/transformers@${EXPECTED_TRANSFORMERS_V4_VERSION} source file: ${rel}`);
        }
    }

    const prefixes = new Set<string>([
        `${normalizePath(srcDir)}/`,
        `${normalizePath(realSrcDir)}/`,
    ]);
    return {realSrcDir, srcPrefixes: [...prefixes]};
}

/** 兼容既有导出名，指向统一后的 v4.2.0 源码解析。 */
export const resolveTransformersV3Src = resolveTransformersV4Src;

/** 修复 v4.2.0 `src/backends/onnx.js` 中 `webInferenceChain` 单次推理失败后永久毒化后续调用的问题。 */
export function patchTransformersV4OnnxBackendSource(rawSource: string): string {
    const source = normalizeNewlines(rawSource);
    const target = [
        'export async function runInferenceSession(session, ortFeed) {',
        '    const run = () => session.run(ortFeed);',
        '    return apis.IS_WEB_ENV ? (webInferenceChain = webInferenceChain.then(run)) : run();',
        '}',
    ].join('\n');
    const replacement = [
        'export async function runInferenceSession(session, ortFeed) {',
        '    const run = () => session.run(ortFeed);',
        '    if (!apis.IS_WEB_ENV) return await run();',
        '    const next = webInferenceChain.then(run, run);',
        '    webInferenceChain = next.catch(() => {});',
        '    return await next;',
        '}',
    ].join('\n');
    const idx = findUniqueIndex(source, target, 'backends/onnx.js runInferenceSession');
    return `${source.slice(0, idx)}${replacement}${source.slice(idx + target.length)}`;
}

/** 兼容既有导出名。 */
export const patchTransformersV3OnnxBackendSource = patchTransformersV4OnnxBackendSource;

function buildSlimModelsCode(realSrcDir: string): string {
    const srcImport = (rel: string): string => JSON.stringify(normalizePath(resolve(realSrcDir, rel)));
    return [
        `export { MarianPreTrainedModel, MarianModel, MarianMTModel } from ${srcImport('models/marian/modeling_marian.js')};`,
        `export { M2M100PreTrainedModel, M2M100Model, M2M100ForConditionalGeneration } from ${srcImport('models/m2m_100/modeling_m2m_100.js')};`,
        `export { WhisperPreTrainedModel, WhisperModel, WhisperForConditionalGeneration } from ${srcImport('models/whisper/modeling_whisper.js')};`,
        `export { StyleTextToSpeech2Model } from ${srcImport('models/style_text_to_speech_2/modeling_style_text_to_speech_2.js')};`,
        '',
    ].join('\n');
}

function buildSlimRegistryCode(realSrcDir: string): string {
    const srcImport = (rel: string): string => JSON.stringify(normalizePath(resolve(realSrcDir, rel)));
    return [
        `import {`,
        `    MODEL_TYPES,`,
        `    MODEL_TYPE_MAPPING,`,
        `    MODEL_NAME_TO_CLASS_MAPPING,`,
        `    MODEL_CLASS_TO_NAME_MAPPING,`,
        `    PreTrainedModel,`,
        `    registerTaskMappings,`,
        `} from ${srcImport('models/modeling_utils.js')};`,
        `import * as ALL_MODEL_FILES from ${srcImport('models/models.js')};`,
        '',
        `const EMPTY_MAP = new Map();`,
        `const MODEL_MAPPING_NAMES_ENCODER_ONLY = new Map([`,
        `    ['style_text_to_speech_2', 'StyleTextToSpeech2Model'],`,
        `]);`,
        `const MODEL_MAPPING_NAMES_ENCODER_DECODER = new Map([`,
        `    ['marian', 'MarianModel'],`,
        `    ['whisper', 'WhisperModel'],`,
        `    ['m2m_100', 'M2M100Model'],`,
        `]);`,
        `const MODEL_FOR_SEQ_TO_SEQ_CAUSAL_LM_MAPPING_NAMES = new Map([`,
        `    ['marian', 'MarianMTModel'],`,
        `    ['m2m_100', 'M2M100ForConditionalGeneration'],`,
        `]);`,
        `const MODEL_FOR_SPEECH_SEQ_2_SEQ_MAPPING_NAMES = new Map([`,
        `    ['whisper', 'WhisperForConditionalGeneration'],`,
        `]);`,
        `export const CUSTOM_ARCHITECTURES = new Map();`,
        `export const MODEL_CLASS_TYPE_MAPPING = [`,
        `    [MODEL_MAPPING_NAMES_ENCODER_ONLY, MODEL_TYPES.EncoderOnly],`,
        `    [MODEL_MAPPING_NAMES_ENCODER_DECODER, MODEL_TYPES.EncoderDecoder],`,
        `    [MODEL_FOR_SEQ_TO_SEQ_CAUSAL_LM_MAPPING_NAMES, MODEL_TYPES.Seq2Seq],`,
        `    [MODEL_FOR_SPEECH_SEQ_2_SEQ_MAPPING_NAMES, MODEL_TYPES.Seq2Seq],`,
        `];`,
        `for (const [mappings, type] of MODEL_CLASS_TYPE_MAPPING) {`,
        `    for (const name of mappings.values()) {`,
        `        const model = ALL_MODEL_FILES[name];`,
        `        MODEL_TYPE_MAPPING.set(name, type);`,
        `        MODEL_CLASS_TO_NAME_MAPPING.set(model, name);`,
        `        MODEL_NAME_TO_CLASS_MAPPING.set(name, model);`,
        `    }`,
        `}`,
        `MODEL_TYPE_MAPPING.set('PreTrainedModel', MODEL_TYPES.EncoderOnly);`,
        `MODEL_CLASS_TO_NAME_MAPPING.set(PreTrainedModel, 'PreTrainedModel');`,
        `export const MODEL_MAPPINGS = {`,
        `    MODEL_MAPPING_NAMES_ENCODER_ONLY,`,
        `    MODEL_MAPPING_NAMES_ENCODER_DECODER,`,
        `    MODEL_FOR_SEQUENCE_CLASSIFICATION_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_TOKEN_CLASSIFICATION_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_TEXT_TO_SPECTROGRAM_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_TEXT_TO_WAVEFORM_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_MASKED_LM_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_QUESTION_ANSWERING_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_IMAGE_CLASSIFICATION_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_IMAGE_SEGMENTATION_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_SEMANTIC_SEGMENTATION_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_UNIVERSAL_SEGMENTATION_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_OBJECT_DETECTION_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_ZERO_SHOT_OBJECT_DETECTION_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_MASK_GENERATION_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_CTC_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_AUDIO_CLASSIFICATION_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_AUDIO_XVECTOR_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_AUDIO_FRAME_CLASSIFICATION_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_DOCUMENT_QUESTION_ANSWERING_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_IMAGE_MATTING_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_IMAGE_TO_IMAGE_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_DEPTH_ESTIMATION_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_NORMAL_ESTIMATION_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_POSE_ESTIMATION_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_IMAGE_FEATURE_EXTRACTION_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_IMAGE_TEXT_TO_TEXT_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_AUDIO_TEXT_TO_TEXT_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_SEQ_TO_SEQ_CAUSAL_LM_MAPPING_NAMES,`,
        `    MODEL_FOR_SPEECH_SEQ_2_SEQ_MAPPING_NAMES,`,
        `    MODEL_FOR_CAUSAL_LM_MAPPING_NAMES: EMPTY_MAP,`,
        `    MODEL_FOR_VISION_2_SEQ_MAPPING_NAMES: EMPTY_MAP,`,
        `};`,
        `registerTaskMappings(MODEL_MAPPINGS);`,
        '',
    ].join('\n');
}

function buildSlimTokenizersCode(realSrcDir: string): string {
    const srcImport = (rel: string): string => JSON.stringify(normalizePath(resolve(realSrcDir, rel)));
    return [
        `export { PreTrainedTokenizer } from ${srcImport('tokenization_utils.js')};`,
        `export { MarianTokenizer } from ${srcImport('models/marian/tokenization_marian.js')};`,
        `export { M2M100Tokenizer } from ${srcImport('models/m2m_100/tokenization_m2m_100.js')};`,
        `export { NllbTokenizer } from ${srcImport('models/nllb/tokenization_nllb.js')};`,
        `export { WhisperTokenizer } from ${srcImport('models/whisper/tokenization_whisper.js')};`,
        '',
    ].join('\n');
}

function buildSlimPipelinesIndexCode(realSrcDir: string): string {
    const srcImport = (rel: string): string => JSON.stringify(normalizePath(resolve(realSrcDir, rel)));
    const unusedPipelines = [
        'TextClassificationPipeline',
        'TokenClassificationPipeline',
        'QuestionAnsweringPipeline',
        'FillMaskPipeline',
        'SummarizationPipeline',
        'TextGenerationPipeline',
        'ZeroShotClassificationPipeline',
        'AudioClassificationPipeline',
        'ZeroShotAudioClassificationPipeline',
        'TextToAudioPipeline',
        'ImageToTextPipeline',
        'ImageClassificationPipeline',
        'ImageSegmentationPipeline',
        'BackgroundRemovalPipeline',
        'ZeroShotImageClassificationPipeline',
        'ObjectDetectionPipeline',
        'ZeroShotObjectDetectionPipeline',
        'DocumentQuestionAnsweringPipeline',
        'ImageToImagePipeline',
        'DepthEstimationPipeline',
        'FeatureExtractionPipeline',
        'ImageFeatureExtractionPipeline',
    ];
    return [
        `import { AutoModelForSeq2SeqLM, AutoModelForSpeechSeq2Seq } from ${srcImport('models/auto/modeling_auto.js')};`,
        `import { Pipeline } from ${srcImport('pipelines/_base.js')};`,
        `import { Text2TextGenerationPipeline } from ${srcImport('pipelines/text2text-generation.js')};`,
        `import { TranslationPipeline } from ${srcImport('pipelines/translation.js')};`,
        `import { AutomaticSpeechRecognitionPipeline } from ${srcImport('pipelines/automatic-speech-recognition.js')};`,
        `export const SUPPORTED_TASKS = Object.freeze({`,
        `    translation: {`,
        `        pipeline: TranslationPipeline,`,
        `        model: AutoModelForSeq2SeqLM,`,
        `        default: { model: 'Xenova/t5-small' },`,
        `        type: 'text',`,
        `    },`,
        `    'automatic-speech-recognition': {`,
        `        pipeline: AutomaticSpeechRecognitionPipeline,`,
        `        model: [AutoModelForSpeechSeq2Seq],`,
        `        default: { model: 'Xenova/whisper-tiny.en' },`,
        `        type: 'multimodal',`,
        `    },`,
        `});`,
        `export const TASK_ALIASES = Object.freeze({ asr: 'automatic-speech-recognition' });`,
        `export { Pipeline, Text2TextGenerationPipeline, TranslationPipeline, AutomaticSpeechRecognitionPipeline };`,
        ...unusedPipelines.map((name) => `export const ${name} = undefined;`),
        '',
    ].join('\n');
}

function buildSlimEntryCode(realSrcDir: string): string {
    const srcImport = (rel: string): string => JSON.stringify(normalizePath(resolve(realSrcDir, rel)));
    return [
        `export { env } from ${srcImport('env.js')};`,
        `export { AutoConfig, PretrainedConfig } from ${srcImport('configs.js')};`,
        `export { PreTrainedModel } from ${srcImport('models/modeling_utils.js')};`,
        `export { AutoModel, AutoModelForSeq2SeqLM, AutoModelForSpeechSeq2Seq } from ${srcImport('models/auto/modeling_auto.js')};`,
        `export {`,
        `    MarianModel,`,
        `    MarianMTModel,`,
        `    M2M100Model,`,
        `    M2M100ForConditionalGeneration,`,
        `    WhisperModel,`,
        `    WhisperForConditionalGeneration,`,
        `    StyleTextToSpeech2Model,`,
        `} from ${srcImport('models/models.js')};`,
        `export { AutoTokenizer } from ${srcImport('models/auto/tokenization_auto.js')};`,
        `export {`,
        `    PreTrainedTokenizer,`,
        `    MarianTokenizer,`,
        `    M2M100Tokenizer,`,
        `    NllbTokenizer,`,
        `    WhisperTokenizer,`,
        `} from ${srcImport('models/tokenizers.js')};`,
        `export {`,
        `    Pipeline,`,
        `    Text2TextGenerationPipeline,`,
        `    TranslationPipeline,`,
        `    AutomaticSpeechRecognitionPipeline,`,
        `} from ${srcImport('pipelines/index.js')};`,
        `export { pipeline } from ${srcImport('pipelines.js')};`,
        `export { AutoProcessor } from ${srcImport('models/auto/processing_auto.js')};`,
        `export { AutoFeatureExtractor } from ${srcImport('models/auto/feature_extraction_auto.js')};`,
        `export { WhisperProcessor } from ${srcImport('models/whisper/processing_whisper.js')};`,
        `export { WhisperFeatureExtractor } from ${srcImport('models/whisper/feature_extraction_whisper.js')};`,
        `export { Tensor } from ${srcImport('utils/tensor.js')};`,
        `export { RawAudio } from ${srcImport('utils/audio.js')};`,
        `export { InterruptableStoppingCriteria, StoppingCriteria, StoppingCriteriaList } from ${srcImport('generation/stopping_criteria.js')};`,
        '',
    ].join('\n');
}

/**
 * 为本地翻译与视频字幕转写 Worker 注入统一后的 `@huggingface/transformers@4.2.0`（`@huggingface/transformers-kokoro`）精简构建入口，
 * 彻底消除 v3.8.1 运行时重复打包，并剔除无关 CausalLM/视觉/多模态架构、图像处理器、其余流水线与 `@huggingface/jinja` 模板引擎。
 */
export function transformersV3SlimBuildPlugin(projectRoot = PROJECT_ROOT): Plugin {
    const {realSrcDir, srcPrefixes} = resolveTransformersV4Src(projectRoot);
    const entryCode = buildSlimEntryCode(realSrcDir);
    const slimModelsCode = buildSlimModelsCode(realSrcDir);
    const slimRegistryCode = buildSlimRegistryCode(realSrcDir);
    const slimTokenizersCode = buildSlimTokenizersCode(realSrcDir);
    const slimPipelinesIndexCode = buildSlimPipelinesIndexCode(realSrcDir);
    const slimProcessorsCode = `export { WhisperProcessor } from ${JSON.stringify(normalizePath(resolve(realSrcDir, 'models/whisper/processing_whisper.js')))};\n`;
    const slimFeatureExtractorsCode = `export { WhisperFeatureExtractor } from ${JSON.stringify(normalizePath(resolve(realSrcDir, 'models/whisper/feature_extraction_whisper.js')))};\n`;

    let cachedOnnxBackend: string | undefined;
    const getPatchedOnnxBackend = (): string => (
        cachedOnnxBackend ??= patchTransformersV4OnnxBackendSource(fs.readFileSync(resolve(realSrcDir, 'backends/onnx.js'), 'utf8'))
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
            const resolvedDirect = matchSrcRelative(source);
            if (resolvedDirect === 'models/models.js') return VIRTUAL_MODELS_ID;
            if (resolvedDirect === 'models/registry.js') return VIRTUAL_REGISTRY_ID;
            if (resolvedDirect === 'models/tokenizers.js') return VIRTUAL_TOKENIZERS_ID;
            if (resolvedDirect === 'pipelines/index.js') return VIRTUAL_PIPELINES_INDEX_ID;

            const importerRel = matchSrcRelative(importer);
            if (importerRel === null) return null;

            if (EMPTY_STUB_SPECIFIERS.has(source)) return VIRTUAL_STUB_EMPTY;
            if (source === 'node:stream') return VIRTUAL_STUB_STREAM;
            if (source === 'node:stream/promises') return VIRTUAL_STUB_STREAM_PROMISES;
            if (source === '@huggingface/jinja') return VIRTUAL_STUB_JINJA;

            if (source.startsWith('.')) {
                const resolvedRel = matchSrcRelative(resolve(dirname(normalizePath(importer!)), source));
                if (resolvedRel === 'models/models.js') return VIRTUAL_MODELS_ID;
                if (resolvedRel === 'models/registry.js') return VIRTUAL_REGISTRY_ID;
                if (resolvedRel === 'models/tokenizers.js') return VIRTUAL_TOKENIZERS_ID;
                if (resolvedRel === 'models/processors.js') return VIRTUAL_PROCESSORS_ID;
                if (resolvedRel === 'models/image_processors.js') return VIRTUAL_IMAGE_PROCESSORS_ID;
                if (resolvedRel === 'models/feature_extractors.js') return VIRTUAL_FEATURE_EXTRACTORS_ID;
                if (resolvedRel === 'pipelines/index.js') return VIRTUAL_PIPELINES_INDEX_ID;
                if (resolvedRel === 'utils/image.js') return VIRTUAL_STUB_IMAGE;
            }
            return null;
        },
        load(id) {
            if (id === VIRTUAL_ENTRY_ID) return entryCode;
            if (id === VIRTUAL_MODELS_ID) return slimModelsCode;
            if (id === VIRTUAL_REGISTRY_ID) return slimRegistryCode;
            if (id === VIRTUAL_TOKENIZERS_ID) return slimTokenizersCode;
            if (id === VIRTUAL_PIPELINES_INDEX_ID) return slimPipelinesIndexCode;
            if (id === VIRTUAL_PROCESSORS_ID) return slimProcessorsCode;
            if (id === VIRTUAL_IMAGE_PROCESSORS_ID) return 'export {};\n';
            if (id === VIRTUAL_FEATURE_EXTRACTORS_ID) return slimFeatureExtractorsCode;
            if (id === VIRTUAL_STUB_EMPTY) return 'export default {};\n';
            if (id === VIRTUAL_STUB_STREAM) {
                return 'const noop = () => {};\nexport const Readable = {fromWeb: noop};\nexport default {Readable};\n';
            }
            if (id === VIRTUAL_STUB_STREAM_PROMISES) {
                return 'const noop = () => {};\nexport const pipeline = noop;\nexport default {pipeline};\n';
            }
            if (id === VIRTUAL_STUB_JINJA) {
                return 'export class Template { constructor() { throw new Error("Chat templates are not bundled in the slim transformers v4 runtime."); } }\n';
            }
            if (id === VIRTUAL_STUB_IMAGE) {
                return 'export class RawImage { constructor() { throw new Error("Image processing is not bundled in the slim transformers v4 runtime."); } static async read() { throw new Error("Image processing is not bundled in the slim transformers v4 runtime."); } static fromTensor() { throw new Error("Image processing is not bundled in the slim transformers v4 runtime."); } }\n';
            }

            const rel = matchSrcRelative(id);
            if (rel === 'backends/onnx.js') return getPatchedOnnxBackend();
            return null;
        },
    };
}
