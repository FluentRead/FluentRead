/** Package wllama's generated worker as a static MV3 asset. No runtime code evaluation. */
import {transformSync} from 'esbuild';
import ts from 'typescript';
import type {Plugin} from 'vite';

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
    const source = `// Generated from @wllama/wllama 3.6.1 (MIT). See third-party notices.
self.addEventListener('message', function bootstrap(event) {
    const RUN_OPTIONS = event.data;
    if (RUN_OPTIONS.nbThread > 1 || RUN_OPTIONS.compat) throw new Error('Unsupported extension worker mode');
    if (RUN_OPTIONS.noWebGPU) Object.defineProperty(WorkerNavigator.prototype, 'gpu', {get: () => ({requestAdapter: async () => null})});
    function wModuleInit() { ${stub.text + activeGlueText.replace('var Module', 'var ___Module')}; return Module; }
    ${worker.text}
}, {once: true});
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

export function wllamaExtensionWorker(target: string | string[] = ['chrome137', 'firefox140', 'safari26']): Plugin {
    return {
        name: 'wllama-static-extension-worker',
        enforce: 'pre',
        transform(code, id) {
            if (!id.replaceAll('\\', '/').endsWith('/@wllama/wllama/esm/index.js')) return;
            const result = prepareWllamaExtensionModule(code);
            const minifiedWorker = transformSync(result.source, {
                loader: 'js',
                minify: true,
                target,
                legalComments: 'none',
            }).code;
            this.emitFile({type: 'asset', fileName: 'fluent-read-ai/wllama.worker.js', source: minifiedWorker});
            return {code: result.code, map: null};
        },
    };
}
