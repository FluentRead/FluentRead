/** Package wllama's generated worker as a static MV3 asset. No runtime code evaluation. */
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {transformSync, version as esbuildVersion} from 'esbuild';
import ts from 'typescript';
import type {Plugin} from 'vite';

const PROJECT_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DEFAULT_WLLAMA_CACHE_DIR = resolve(PROJECT_ROOT, '.wxt/cache/wllama-worker');
let cachedPluginCodeHash: string | undefined;

function getPluginCodeHash(): string {
    if (cachedPluginCodeHash === undefined) {
        const selfBytes = fs.readFileSync(fileURLToPath(import.meta.url));
        cachedPluginCodeHash = createHash('sha256').update(selfBytes).digest('hex').slice(0, 16);
    }
    return cachedPluginCodeHash;
}

function sha256Hex(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function isEnoentError(error: unknown): boolean {
    return typeof error === 'object' && error !== null && (error as {code?: unknown}).code === 'ENOENT';
}

function writeAtomicUtf8(targetPath: string, content: string): void {
    const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
        fs.writeFileSync(tempPath, content, 'utf8');
        fs.renameSync(tempPath, targetPath);
    } catch (error) {
        fs.rmSync(tempPath, {force: true});
        throw error;
    }
}

interface WllamaWorkerCacheMeta {
    readonly codeSha256: string;
    readonly workerSha256: string;
}

function readWllamaCache(cacheDir: string, cacheKey: string): {code: string; minifiedWorker: string} | null {
    const metaPath = resolve(cacheDir, `${cacheKey}.meta.json`);
    const codePath = resolve(cacheDir, `${cacheKey}.code.js`);
    const workerPath = resolve(cacheDir, `${cacheKey}.worker.js`);
    let rawMeta: string;
    let code: string;
    let minifiedWorker: string;
    try {
        rawMeta = fs.readFileSync(metaPath, 'utf8');
        code = fs.readFileSync(codePath, 'utf8');
        minifiedWorker = fs.readFileSync(workerPath, 'utf8');
    } catch (error) {
        if (isEnoentError(error)) return null;
        throw error;
    }
    let meta: Partial<WllamaWorkerCacheMeta>;
    try {
        meta = JSON.parse(rawMeta) as Partial<WllamaWorkerCacheMeta>;
    } catch {
        return null;
    }
    if (typeof meta.codeSha256 !== 'string' || typeof meta.workerSha256 !== 'string') return null;
    if (sha256Hex(code) !== meta.codeSha256 || sha256Hex(minifiedWorker) !== meta.workerSha256) return null;
    return {code, minifiedWorker};
}

function writeWllamaCache(cacheDir: string, cacheKey: string, code: string, minifiedWorker: string): void {
    fs.mkdirSync(cacheDir, {recursive: true});
    const codePath = resolve(cacheDir, `${cacheKey}.code.js`);
    const workerPath = resolve(cacheDir, `${cacheKey}.worker.js`);
    const metaPath = resolve(cacheDir, `${cacheKey}.meta.json`);
    writeAtomicUtf8(codePath, code);
    writeAtomicUtf8(workerPath, minifiedWorker);
    const meta: WllamaWorkerCacheMeta = {
        codeSha256: sha256Hex(code),
        workerSha256: sha256Hex(minifiedWorker),
    };
    writeAtomicUtf8(metaPath, JSON.stringify(meta));
}

export interface WllamaExtensionWorkerOptions {
    readonly cacheDir?: string;
}

export interface PrepareWllamaExtensionOptions {
    readonly emscriptenGlueOverride?: string;
}

export function prepareWllamaExtensionModule(code: string, options: PrepareWllamaExtensionOptions = {}) {
    const ast = ts.createSourceFile('wllama.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const literals = new Map<string, {text: string; start: number; end: number}>();
    let workerCall: ts.CallExpression | undefined;
    let sourceMapInit: {start: number; end: number} | undefined;
    function visit(node: ts.Node): void {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
            if (ts.isStringLiteral(node.initializer) || ts.isNoSubstitutionTemplateLiteral(node.initializer)) {
                literals.set(node.name.text, {
                    text: node.initializer.text,
                    start: node.initializer.getStart(ast),
                    end: node.initializer.end,
                });
            } else if (node.name.text === 'WASM_SOURCE_MAP' && ts.isObjectLiteralExpression(node.initializer)) {
                sourceMapInit = {
                    start: node.initializer.getStart(ast),
                    end: node.initializer.end,
                };
            }
        }
        if (ts.isCallExpression(node) && node.expression.getText(ast) === 'createWorker'
            && node.arguments[0]?.getText(ast) === 'completeCode') workerCall = node;
        ts.forEachChild(node, visit);
    }
    visit(ast);
    const glue = literals.get('WLLAMA_EMSCRIPTEN_CODE');
    const worker = literals.get('LLAMA_CPP_WORKER_CODE');
    const stub = literals.get('JSPI_STUB');
    if (!workerCall || !glue || !worker || !stub || !glue.text.startsWith('var Module=')) {
        throw new Error('Unsupported wllama build: review static worker packaging before upgrading.');
    }
    const activeGlueText = options.emscriptenGlueOverride ?? glue.text;
    if (!activeGlueText.startsWith('var Module=')) {
        throw new Error('Unsupported wllama build: review static worker packaging before upgrading.');
    }
    const patchedWorker = worker.text.replace(
        'var argMainScriptBlob = _argMainScriptBlob;',
        'var argMainScriptBlob = self.location.href;',
    );
    if (patchedWorker === worker.text) {
        throw new Error('Unsupported wllama build: review static worker packaging before upgrading.');
    }
    const source = `// Generated from @wllama/wllama 3.6.1 (MIT). See third-party notices.
if (self.name && self.name.startsWith('em-pthread')) {
    ${stub.text + activeGlueText}
} else {
    self.addEventListener('message', function bootstrap(event) {
        const RUN_OPTIONS = event.data;
        if (RUN_OPTIONS.compat) throw new Error('Unsupported extension worker mode');
        if (RUN_OPTIONS.noWebGPU) Object.defineProperty(WorkerNavigator.prototype, 'gpu', {get: () => ({requestAdapter: async () => null})});
        function wModuleInit() { ${stub.text + activeGlueText.replace('var Module', 'var ___Module')}; return Module; }
        ${patchedWorker}
    }, {once: true});
}
`;
    const replacement = `(() => {
        const worker = new Worker(new URL('fluent-read-ai/wllama.worker.js', self.location.href), {type: 'module'});
        worker.postMessage({...runOptions, noWebGPU: this.resources.noWebGPU});
        return worker;
    })()`;
    // 静态 worker 已独立输出至 fluent-read-ai/wllama.worker.js；清空三段死内联源码字面量及 C++ 崩溃堆栈调试符号表（WASM_SOURCE_MAP，~114 KB base64-gzip），避免随 localTranslationWorker.js 打包。
    const edits = [
        {start: glue.start, end: glue.end, text: '""'},
        {start: worker.start, end: worker.end, text: '""'},
        {start: stub.start, end: stub.end, text: '""'},
        ...(sourceMapInit ? [{start: sourceMapInit.start, end: sourceMapInit.end, text: '{}'}] : []),
        {start: workerCall.getStart(ast), end: workerCall.end, text: replacement},
    ].sort((left, right) => right.start - left.start);
    let transformed = code;
    for (const edit of edits) {
        transformed = transformed.slice(0, edit.start) + edit.text + transformed.slice(edit.end);
    }
    return {source, code: transformed};
}

export function wllamaExtensionWorker(
    target: string | string[] = ['chrome137', 'firefox140', 'safari26'],
    options: WllamaExtensionWorkerOptions = {},
): Plugin {
    const cacheDir = options.cacheDir ?? DEFAULT_WLLAMA_CACHE_DIR;
    const targetKey = JSON.stringify(target);
    return {
        name: 'wllama-static-extension-worker',
        enforce: 'pre',
        transform(code, id) {
            if (!id.replaceAll('\\', '/').endsWith('/@wllama/wllama/esm/index.js')) return;
            const sourceSha256 = sha256Hex(code);
            const cacheKey = createHash('sha256')
                .update(sourceSha256)
                .update('\0')
                .update(targetKey)
                .update('\0')
                .update(esbuildVersion)
                .update('\0')
                .update(getPluginCodeHash())
                .digest('hex')
                .slice(0, 24);
            const cached = readWllamaCache(cacheDir, cacheKey);
            if (cached) {
                this.emitFile({type: 'asset', fileName: 'fluent-read-ai/wllama.worker.js', source: cached.minifiedWorker});
                return {code: cached.code, map: null};
            }
            const result = prepareWllamaExtensionModule(code);
            const minifiedWorker = transformSync(result.source, {
                loader: 'js',
                minify: true,
                target,
                legalComments: 'none',
            }).code;
            writeWllamaCache(cacheDir, cacheKey, result.code, minifiedWorker);
            this.emitFile({type: 'asset', fileName: 'fluent-read-ai/wllama.worker.js', source: minifiedWorker});
            return {code: result.code, map: null};
        },
    };
}
