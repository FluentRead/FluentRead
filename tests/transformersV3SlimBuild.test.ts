/**
 * @file tests/transformersV3SlimBuild.test.ts
 * 文件职责：验证 `scripts/wasm/transformers-v3-slim-build.ts` 对 `@huggingface/transformers@3.8.1` 的严格版本锁定、锚点裁剪、导出完整性与真实 Rolldown 瘦身收益。
 * 主要内容：
 * - 验证版本不匹配、源码缺失及裁剪锚点缺失/歧义/倒序时快速失败；
 * - 验证 `resolveId` 与 `load` 严格隔离 `@uzen/kokoro-js`、仅对 `3.8.1/src/` 注入 Node/Jinja/图像/处理器精简桩并缓存裁剪源码；
 * - 在真实 Vite/Rolldown 构建中对比基线 `@huggingface/transformers`（`dist/transformers.web.js`）与精简构建，核验 3 个生产 Worker 所需全部导出、架构注册表、运行时实例化与未使用视觉/多模态架构彻底移除，并测量原始与 DEFLATE-9 字节收益。
 * 模块边界：纯构建期与模块级单测，不访问网络、不加载真实模型权重，也不修改 `node_modules`。
 */
import fs from 'node:fs';
import os from 'node:os';
import {dirname, resolve} from 'node:path';
import zlib from 'node:zlib';
import {afterEach, describe, expect, it} from 'vitest';
import {build as viteBuild, type Plugin} from 'vite';
import {kokoroTransformersBuildPlugin} from '../scripts/wasm/kokoro-transformers-build';
import {
    EXPECTED_TRANSFORMERS_V3_VERSION,
    patchTransformersV3OnnxBackendSource,
    pruneTransformersV3ModelsSource,
    pruneTransformersV3PipelinesSource,
    pruneTransformersV3TokenizersSource,
    resolveTransformersV3Src,
    transformersV3SlimBuildPlugin,
} from '../scripts/wasm/transformers-v3-slim-build';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(resolve(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop()!, {recursive: true, force: true});
    }
});

describe('transformers v3 slim build plugin', () => {
    it('校验严格版本锁定、必需源码文件与裁剪锚点校验', () => {
        const fakeRootWrongVersion = makeTempDir('fr-tf3-ver-');
        fs.writeFileSync(resolve(fakeRootWrongVersion, 'package.json'), JSON.stringify({name: 'tmp'}));
        const fakePkgDir = resolve(fakeRootWrongVersion, 'node_modules/@huggingface/transformers');
        fs.mkdirSync(resolve(fakePkgDir, 'dist'), {recursive: true});
        fs.mkdirSync(resolve(fakePkgDir, 'src'), {recursive: true});
        fs.writeFileSync(resolve(fakePkgDir, 'dist/index.js'), 'module.exports = {};');
        fs.writeFileSync(resolve(fakePkgDir, 'package.json'), JSON.stringify({name: '@huggingface/transformers', version: '3.9.0', main: './dist/index.js'}));
        expect(() => resolveTransformersV3Src(fakeRootWrongVersion)).toThrow(/Unsupported @huggingface\/transformers version 3\.9\.0 \(expected 3\.8\.1\)/u);

        const fakeRootMissingSrc = makeTempDir('fr-tf3-missing-');
        fs.writeFileSync(resolve(fakeRootMissingSrc, 'package.json'), JSON.stringify({name: 'tmp'}));
        const fakePkgDir2 = resolve(fakeRootMissingSrc, 'node_modules/@huggingface/transformers');
        fs.mkdirSync(resolve(fakePkgDir2, 'dist'), {recursive: true});
        fs.mkdirSync(resolve(fakePkgDir2, 'src'), {recursive: true});
        fs.writeFileSync(resolve(fakePkgDir2, 'dist/index.js'), 'module.exports = {};');
        fs.writeFileSync(resolve(fakePkgDir2, 'package.json'), JSON.stringify({name: '@huggingface/transformers', version: EXPECTED_TRANSFORMERS_V3_VERSION, main: './dist/index.js'}));
        expect(() => resolveTransformersV3Src(fakeRootMissingSrc)).toThrow(/Missing required @huggingface\/transformers@3\.8\.1 source file/u);

        // Anchor missing / ambiguous / reversed order errors
        expect(() => pruneTransformersV3ModelsSource('export class Empty {}')).toThrow(/Missing or ambiguous @huggingface\/transformers@3\.8\.1 anchor/u);
        const dupAnchor = '// Bert models\nexport class BertPreTrainedModel extends PreTrainedModel { }\n'.repeat(2);
        expect(() => pruneTransformersV3ModelsSource(dupAnchor)).toThrow(/Missing or ambiguous @huggingface\/transformers@3\.8\.1 anchor/u);

        const reversedAnchors = [
            "import { RawImage } from './utils/image.js';",
            '// Bert models',
            'export class BertPreTrainedModel extends PreTrainedModel { }',
            'export class LiteWhisperForConditionalGeneration extends WhisperForConditionalGeneration { }',
            '// Whisper models',
            'export class WhisperPreTrainedModel extends PreTrainedModel {',
        ].join('\n');
        expect(() => pruneTransformersV3ModelsSource(reversedAnchors)).toThrow(/Invalid @huggingface\/transformers@3\.8\.1 anchor order/u);

        expect(() => pruneTransformersV3PipelinesSource('export const x = 1;')).toThrow(/Missing or ambiguous @huggingface\/transformers@3\.8\.1 anchor/u);
        expect(() => pruneTransformersV3TokenizersSource('export const x = 1;')).toThrow(/Missing or ambiguous @huggingface\/transformers@3\.8\.1 anchor/u);
        expect(() => patchTransformersV3OnnxBackendSource('export async function runInferenceSession() {}')).toThrow(/Missing or ambiguous @huggingface\/transformers@3\.8\.1 anchor: backends\/onnx\.js runInferenceSession/u);
    });

    it('仅拦截非 Kokoro 导入的 @huggingface/transformers 并为 3.8.1/src 提供完整桩与确定性裁剪', () => {
        const {realSrcDir} = resolveTransformersV3Src();
        const plugin = transformersV3SlimBuildPlugin();
        expect(plugin.name).toBe('fluentread-transformers-v3-slim');

        const resolveId = plugin.resolveId as (source: string, importer?: string) => string | null;
        const load = plugin.load as (id: string) => string | null;

        // Kokoro importers must NOT be intercepted by v3 slim plugin
        expect(resolveId('@huggingface/transformers', '/repo/node_modules/@uzen/kokoro-js/dist/kokoro.js')).toBeNull();
        expect(resolveId('@huggingface/transformers', '/repo/node_modules/.pnpm/@uzen+kokoro-js@1.2.4/node_modules/@uzen/kokoro-js/dist/kokoro.js')).toBeNull();

        // Worker and entry importers ARE intercepted
        const entryId = resolveId('@huggingface/transformers', '/repo/src/features/local-translation/offscreen/translation.worker.ts');
        const entryIdNoImporter = resolveId('@huggingface/transformers', undefined);
        expect(entryId).toBeTruthy();
        expect(entryIdNoImporter).toBe(entryId);
        expect(load(entryId!)).toContain('AutoModelForCausalLM');

        // Unrelated importers / specifiers return null
        expect(resolveId('node:fs', '/repo/src/unrelated.ts')).toBeNull();
        expect(resolveId('node:fs', undefined)).toBeNull();

        const modelsImporter = resolve(realSrcDir, 'models.js');
        const autoProcImporter = resolve(realSrcDir, 'models/auto/processing_auto.js');

        // Inside transformers v3 src: Node/sharp/onnxruntime-node/jinja/image/processors stubs
        const emptyId = resolveId('node:fs', modelsImporter);
        expect(emptyId).toBeTruthy();
        expect(resolveId('onnxruntime-node', modelsImporter)).toBe(emptyId);
        expect(load(emptyId!)).toBe('export default {};\n');

        const jinjaId = resolveId('@huggingface/jinja', resolve(realSrcDir, 'tokenizers.js'));
        expect(jinjaId).toBeTruthy();
        expect(load(jinjaId!)).toContain('export class Template');

        const imageId = resolveId('./utils/image.js', modelsImporter);
        expect(imageId).toBeTruthy();
        expect(load(imageId!)).toContain('export class RawImage');

        const procId = resolveId('../processors.js', autoProcImporter);
        const imgProcId = resolveId('../image_processors.js', autoProcImporter);
        const featId = resolveId('../feature_extractors.js', autoProcImporter);
        expect(procId).toBeTruthy();
        expect(imgProcId).toBeTruthy();
        expect(featId).toBeTruthy();
        expect(load(procId!)).toContain('WhisperProcessor');
        expect(load(imgProcId!)).toBe('export {};\n');
        expect(load(featId!)).toContain('WhisperFeatureExtractor');

        // Relative imports inside src that are NOT intercepted return null
        expect(resolveId('./configs.js', modelsImporter)).toBeNull();
        expect(resolveId('onnxruntime-web', resolve(realSrcDir, 'backends/onnx.js'))).toBeNull();

        // Pruned models.js / pipelines.js / tokenizers.js are deterministic and cached
        const models1 = load(modelsImporter);
        const models2 = load(modelsImporter);
        expect(models1).toBeTruthy();
        expect(models2).toBe(models1);
        expect(models1).toContain('WhisperForConditionalGeneration');
        expect(models1).toContain('MarianMTModel');
        expect(models1).toContain('M2M100ForConditionalGeneration');
        expect(models1).toContain('Qwen2ForCausalLM');
        expect(models1).not.toContain('CLIPModel');

        const pipelines1 = load(resolve(realSrcDir, 'pipelines.js'));
        const pipelines2 = load(resolve(realSrcDir, 'pipelines.js'));
        expect(pipelines1).toBeTruthy();
        expect(pipelines2).toBe(pipelines1);
        expect(pipelines1).toContain('TranslationPipeline');
        expect(pipelines1).toContain('AutomaticSpeechRecognitionPipeline');
        expect(pipelines1).not.toContain('ObjectDetectionPipeline');

        const tokenizers1 = load(resolve(realSrcDir, 'tokenizers.js'));
        const tokenizers2 = load(resolve(realSrcDir, 'tokenizers.js'));
        expect(tokenizers1).toBeTruthy();
        expect(tokenizers2).toBe(tokenizers1);
        expect(tokenizers1).toContain('WhisperTokenizer');
        expect(tokenizers1).toContain('MarianTokenizer');
        expect(tokenizers1).toContain('NllbTokenizer');
        expect(tokenizers1).toContain('M2M100Tokenizer');
        expect(tokenizers1).toContain('Qwen2Tokenizer');
        expect(tokenizers1).not.toContain('class BertTokenizer');

        const onnxBackend1 = load(resolve(realSrcDir, 'backends/onnx.js'));
        const onnxBackend2 = load(resolve(realSrcDir, 'backends/onnx.js'));
        expect(onnxBackend1).toBeTruthy();
        expect(onnxBackend2).toBe(onnxBackend1);
        expect(onnxBackend1).toContain('const next = webInferenceChain.then(run, run);');
        expect(onnxBackend1).toContain('webInferenceChain = next.catch(() => {});');

        expect(load(resolve(realSrcDir, 'env.js'))).toBeNull();
        expect(load('\0unrelated-virtual-id')).toBeNull();
    });

    it('修复后的 backends/onnx.js 在单次推理失败后不毒化 webInferenceChain 且保持串行执行', async () => {
        const {realSrcDir} = resolveTransformersV3Src();
        const patched = patchTransformersV3OnnxBackendSource(
            fs.readFileSync(resolve(realSrcDir, 'backends/onnx.js'), 'utf8'),
        );
        const fnStart = patched.indexOf('export async function runInferenceSession(');
        const fnEnd = patched.indexOf('\n\n/**\n * Check if an object is an ONNX tensor.');
        expect(fnStart).toBeGreaterThan(0);
        expect(fnEnd).toBeGreaterThan(fnStart);
        const fnSource = patched.slice(fnStart, fnEnd).replace('export ', '');
        const buildRunner = (isWebEnv: boolean) => new Function(
            'IS_WEB_ENV',
            `let webInferenceChain = Promise.resolve();\n${fnSource}\nreturn runInferenceSession;`,
        )(isWebEnv) as (session: {run(feed: unknown): Promise<unknown>}, feed: unknown) => Promise<unknown>;

        // Web/Worker 环境：首次推理失败后，后续推理仍能正常执行且保持 FIFO 串行。
        const webRun = buildRunner(true);
        const order: string[] = [];
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((resolveGate) => { releaseFirst = resolveGate; });
        const failingSession = {
            run: async () => {
                order.push('fail-start');
                await firstGate;
                order.push('fail-end');
                throw new Error('transient ORT error');
            },
        };
        const healthySession = {
            run: async (feed: unknown) => {
                order.push(`ok:${String(feed)}`);
                return {ok: feed};
            },
        };
        const p1 = webRun(failingSession, 'f1');
        const p2 = webRun(healthySession, 'f2');
        const p3 = webRun(healthySession, 'f3');
        releaseFirst();
        await expect(p1).rejects.toThrow('transient ORT error');
        await expect(p2).resolves.toEqual({ok: 'f2'});
        await expect(p3).resolves.toEqual({ok: 'f3'});
        expect(order).toEqual(['fail-start', 'fail-end', 'ok:f2', 'ok:f3']);

        // 非 Web 环境直接执行 session.run。
        const nodeRun = buildRunner(false);
        await expect(nodeRun(healthySession, 'direct')).resolves.toEqual({ok: 'direct'});
    });

    it('在真实 Vite/Rolldown 构建中大幅瘦身共享 transformers chunk 并保留全部 3 个 Worker 所需导出与运行时契约', async () => {
        const virtualEntry = '\0test-transformers-v3-workers-entry';
        const virtualOrt = '\0test-transformers-v3-ort';
        const virtualOrtCommon = '\0test-transformers-v3-ort-common';

        const workerExportsCode = [
            'export {',
            '    env,',
            '    Tensor,',
            '    AutoConfig,',
            '    AutoModelForCausalLM,',
            '    AutoModelForSeq2SeqLM,',
            '    AutoModelForSpeechSeq2Seq,',
            '    AutoTokenizer,',
            '    AutoProcessor,',
            '    PreTrainedModel,',
            '    WhisperFeatureExtractor,',
            '    InterruptableStoppingCriteria,',
            '    pipeline,',
            '} from "@huggingface/transformers";',
        ].join('\n');

        const makeHarness = (): Plugin => ({
            name: 'test-transformers-v3-harness',
            enforce: 'pre',
            resolveId(id) {
                if (id === virtualEntry) return id;
                if (id === 'onnxruntime-web' || id === 'onnxruntime-web/webgpu') return virtualOrt;
                if (id === 'onnxruntime-common') return virtualOrtCommon;
                return null;
            },
            load(id) {
                if (id === virtualEntry) return workerExportsCode;
                if (id === virtualOrtCommon) {
                    return 'export class Tensor { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } dispose() {} }';
                }
                if (id === virtualOrt) {
                    return [
                        'import {Tensor} from "onnxruntime-common";',
                        'export {Tensor};',
                        'export const env = {wasm: {numThreads: 1}, webgpu: {}, logLevel: "warning"};',
                        'export const InferenceSession = { async create() { return { inputNames: [], outputNames: [], async run() { return {}; }, async release() {} }; } };',
                        'export default {env, InferenceSession, Tensor};',
                    ].join('\n');
                }
                return null;
            },
        });

        const bundleWith = async (extraPlugins: Plugin[]): Promise<string> => {
            const result = await viteBuild({
                configFile: false,
                logLevel: 'error',
                plugins: [makeHarness(), ...extraPlugins],
                build: {
                    write: false,
                    target: 'chrome137',
                    minify: true,
                    rolldownOptions: {
                        input: virtualEntry,
                        preserveEntrySignatures: 'strict',
                        output: {format: 'es', codeSplitting: false},
                    },
                },
            });
            const first = Array.isArray(result) ? result[0]! : result;
            if (!('output' in first)) throw new Error('Expected RollupOutput from viteBuild');
            const chunk = first.output.find((item): item is Extract<typeof item, {type: 'chunk'}> => item.type === 'chunk');
            if (!chunk) throw new Error('Missing entry chunk from viteBuild');
            return chunk.code;
        };

        const baselineCode = await bundleWith([]);
        const slimCode = await bundleWith([kokoroTransformersBuildPlugin(), transformersV3SlimBuildPlugin()]);

        const baselineRaw = Buffer.byteLength(baselineCode, 'utf8');
        const slimRaw = Buffer.byteLength(slimCode, 'utf8');
        const baselineDeflate = zlib.deflateRawSync(Buffer.from(baselineCode, 'utf8'), {level: 9}).length;
        const slimDeflate = zlib.deflateRawSync(Buffer.from(slimCode, 'utf8'), {level: 9}).length;

        // Substantial real raw + DEFLATE-9 savings
        expect(baselineRaw - slimRaw).toBeGreaterThan(200_000);
        expect(baselineDeflate - slimDeflate).toBeGreaterThan(55_000);

        // Unused vision / multimodal architectures and pipelines are absent
        for (const forbidden of [
            'CLIPModel',
            'DetrForObjectDetection',
            'SamModel',
            'ViTModel',
            'Florence2ForConditionalGeneration',
            'ObjectDetectionPipeline',
            'DepthEstimationPipeline',
            'DocumentQuestionAnsweringPipeline',
        ]) {
            expect(slimCode, `slim bundle should omit ${forbidden}`).not.toContain(forbidden);
        }

        // Dynamically import the real bundled ESM output (with browser-mode ORT hook in Node) and verify all runtime contracts!
        const ortSymbol = Symbol.for('onnxruntime');
        const g = globalThis as Record<PropertyKey, unknown>;
        const prevOrt = g[ortSymbol];
        class MockOrtTensor {
            constructor(public type: string, public data: ArrayBufferView, public dims: number[]) {}
            dispose() {}
        }
        g[ortSymbol] = {
            Tensor: MockOrtTensor,
            env: {wasm: {numThreads: 1}, webgpu: {}, logLevel: 'warning'},
            InferenceSession: {async create() { return {inputNames: [], outputNames: [], async run() { return {}; }, async release() {}}; }},
        };
        const modUrl = `data:text/javascript;base64,${Buffer.from(slimCode, 'utf8').toString('base64')}`;
        let mod: {
            env: {version: string; backends: {onnx: {wasm?: unknown}}};
            Tensor: new (type: string, data: ArrayBufferView, dims: number[]) => {dims: number[]; type: string};
            AutoConfig: {from_pretrained: unknown};
            AutoModelForCausalLM: {MODEL_CLASS_MAPPINGS: Map<string, [string, unknown]>[]; from_pretrained: unknown};
            AutoModelForSeq2SeqLM: {MODEL_CLASS_MAPPINGS: Map<string, [string, unknown]>[]; from_pretrained: unknown};
            AutoModelForSpeechSeq2Seq: {MODEL_CLASS_MAPPINGS: Map<string, [string, unknown]>[]; from_pretrained: unknown};
            AutoTokenizer: {TOKENIZER_CLASS_MAPPING: Record<string, unknown>; from_pretrained: unknown};
            AutoProcessor: {from_pretrained: unknown};
            PreTrainedModel: unknown;
            WhisperFeatureExtractor: unknown;
            InterruptableStoppingCriteria: new () => {interrupted: boolean; interrupt: () => void; reset: () => void};
            pipeline: (task: string) => Promise<unknown>;
        };
        try {
            mod = await import(/* @vite-ignore */ modUrl) as typeof mod;
        } finally {
            if (prevOrt === undefined) delete g[ortSymbol];
            else g[ortSymbol] = prevOrt;
        }

        expect(mod.env.version).toBe('3.8.1');
        expect(typeof mod.AutoConfig.from_pretrained).toBe('function');
        expect(typeof mod.AutoModelForCausalLM.from_pretrained).toBe('function');
        expect(typeof mod.AutoModelForSeq2SeqLM.from_pretrained).toBe('function');
        expect(typeof mod.AutoModelForSpeechSeq2Seq.from_pretrained).toBe('function');
        expect(typeof mod.AutoTokenizer.from_pretrained).toBe('function');
        expect(typeof mod.AutoProcessor.from_pretrained).toBe('function');
        expect(typeof mod.PreTrainedModel).toBe('function');
        expect(typeof mod.WhisperFeatureExtractor).toBe('function');
        expect(typeof mod.pipeline).toBe('function');

        const stop = new mod.InterruptableStoppingCriteria();
        expect(stop.interrupted).toBe(false);
        stop.interrupt();
        expect(stop.interrupted).toBe(true);
        stop.reset();
        expect(stop.interrupted).toBe(false);

        const tensor = new mod.Tensor('int64', BigInt64Array.from([1n, 2n]), [1, 2]);
        expect(tensor.dims).toEqual([1, 2]);

        // Verify all required architectures are registered in their AutoModel mappings
        const causalMap = mod.AutoModelForCausalLM.MODEL_CLASS_MAPPINGS[0]!;
        for (const arch of ['qwen2', 'qwen3', 'llama', 'gemma', 'gemma2', 'gemma3_text', 'smollm3']) {
            expect(causalMap.has(arch), `CausalLM mapping must include ${arch}`).toBe(true);
        }

        const seq2seqMap = mod.AutoModelForSeq2SeqLM.MODEL_CLASS_MAPPINGS[0]!;
        expect(seq2seqMap.has('marian')).toBe(true);
        expect(seq2seqMap.has('m2m_100')).toBe(true);

        const speechMap = mod.AutoModelForSpeechSeq2Seq.MODEL_CLASS_MAPPINGS[0]!;
        expect(speechMap.has('whisper')).toBe(true);

        // Verify all required tokenizers are registered in AutoTokenizer
        for (const tokName of [
            'WhisperTokenizer',
            'MarianTokenizer',
            'NllbTokenizer',
            'M2M100Tokenizer',
            'Qwen2Tokenizer',
            'LlamaTokenizer',
            'GemmaTokenizer',
            'PreTrainedTokenizer',
        ]) {
            expect(mod.AutoTokenizer.TOKENIZER_CLASS_MAPPING[tokName], `AutoTokenizer must include ${tokName}`).toBeTruthy();
        }

        // Unsupported pipeline fails loudly
        await expect(mod.pipeline('object-detection')).rejects.toThrow(/Unsupported pipeline: object-detection/u);

        // Verify directory resolution helper doesn't drift
        expect(dirname(resolveTransformersV3Src().realSrcDir)).toContain('@huggingface');
    }, 30_000);
});
