import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
    BUNDLE_LIMITS,
    checkBuiltBundle,
    checkImageTranslationRatchets,
    checkNativeShimsAndHygiene,
    checkSharedChunkNamedImports,
    checkVideoSubtitleRatchets,
    checkZeroCallerHelpers,
    MAX_REC_OUTPUT_BYTES,
    parseArgs,
    REQUIRED_HELPERS,
    RETIRED_IMAGE_FILES,
    runRatchet,
    stripComments,
    VIDEO_RATCHET_LIMITS,
} from '../scripts/testing/perf-system-ratchet.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

async function makeTempDir(t, prefix) {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    t.after(() => rm(dir, {recursive: true, force: true}));
    return dir;
}

async function writeFixtureFiles(root, files) {
    for (const [rel, contents] of Object.entries(files)) {
        const abs = path.join(root, rel);
        await mkdir(path.dirname(abs), {recursive: true});
        await writeFile(abs, contents, 'utf8');
    }
}

function makePassingSourceFixture() {
    return {
        'src/shared/onnx/resources.ts': [
            'export function localCooperativePacerOptions(x) { return x; }',
            'export function compileSharedWasmModule(x) { return x; }',
            'export function localHighThroughputWasmThreads(x) { return x; }',
        ].join('\n'),
        'src/features/worker.ts': [
            'import {localCooperativePacerOptions, compileSharedWasmModule, localHighThroughputWasmThreads} from "../shared/onnx/resources";',
            'export function createWhisperAutoLanguageLock() { return 1; }',
            'export function installLocalMediaBinaryChannel() { return 2; }',
            'export async function preparePreprocessedOcrInputAsync() { return 3; }',
            'export function createNeuralLamaPort() { return 4; }',
            'export async function encodeVisionUploadJpeg() { return 5; }',
            'export function selectRecognitionModel() { return 6; }',
            'export function synthesizeCompositeCanvas() { return 7; }',
            'const a = localCooperativePacerOptions(true);',
            'const b = compileSharedWasmModule(a);',
            'const c = localHighThroughputWasmThreads(b);',
            'const d = createWhisperAutoLanguageLock();',
            'installLocalMediaBinaryChannel();',
            'void preparePreprocessedOcrInputAsync();',
            'const e = createNeuralLamaPort();',
            'void encodeVisionUploadJpeg();',
            'const f = selectRecognitionModel();',
            'synthesizeCompositeCanvas(e, f);',
            'pool.runStrip(c, d);',
            '// comment mentioning crypto-js and @ctrl/tinycolor and x-fetch',
        ].join('\n'),
        'src/features/image-translation/background/handlers.ts': [
            'export const r = {renderSkipped: false};',
            '// renderSkipped: true ignored',
            'export const h = [{',
            '  type: IMAGE_CANCEL_MESSAGE_TYPE,',
            '  async handle(message) {',
            '    return dependencies.cancelOperation(message.requestId);',
            '  },',
            '}];',
        ].join('\n'),
        'src/features/image-translation/background/offscreenAdapter.ts': [
            'export function createImageMirrorStateSync(client) {',
            '  let lastSyncedDigest;',
            '  return async (digest) => {',
            '    const key = `${client.getDocumentEpoch?.() ?? 0}:${digest}`;',
            '    if (key === lastSyncedDigest) return;',
            '    await client.send({type: "EDGE_AI_SYNC_MIRROR_STATE"});',
            '    lastSyncedDigest = key;',
            '  };',
            '}',
            'export function createImageTranslationOffscreenAdapter(client) {',
            '  return {',
            '    async cancelOperation(requestId) {',
            '      const res = await client.sendIfPresent({type: OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE, requestId});',
            '      return res?.cancelled === true;',
            '    },',
            '  };',
            '}',
        ].join('\n'),
        'src/features/image-translation/ocr/modelRouter.ts': [
            'export const DEFAULT_REC_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;',
            'export function computeSafeRecBatchSize() { return 1; }',
        ].join('\n'),
        'src/features/image-translation/rendering/renderPlan.ts': [
            'const PATCH_ENCODE_CONCURRENCY = 4;',
            'async function encodeTexturePatches(boxes, src) {',
            '  const workers = Array.from({length: Math.min(PATCH_ENCODE_CONCURRENCY, boxes.length)}, async () => encodeDirtyRectPatchPng(src, boxes[0]));',
            '  await Promise.all(workers);',
            '}',
        ].join('\n'),
        'src/features/image-translation/ocr/mangaOcrDetection.ts': 'export const ok = true;\n',
        'src/features/image-translation/ocr/mangaOcr.ts': [
            'import {computeSafeRecBatchSize} from "./modelRouter";',
            'import {ok} from "./mangaOcrDetection";',
            '// import type {X} from "../area-translation/protocol";',
            'export const batch = computeSafeRecBatchSize() + (ok ? 0 : 1);',
        ].join('\n'),
        'src/providers/translation/gemini.ts': '// JSON.parse( ignored in comment\nexport function parse(s) { return s; }\n',
        'src/ui/components/UiSelectLite.vue': '<template><div class="s">ok</div></template><style>.s{color:var(--fr-text);background:url(#grad);}</style>',
        'src/app/popup/PopupDrawer.ts': 'export default {name: "PopupDrawer"};\n',
        'src/app/popup/PopupLanguageSelect.vue': '<script setup lang="ts">import UiSelectLite from "@/src/ui/components/UiSelectLite.vue";</script><template><UiSelectLite /></template>',
        'src/app/sidepanel/index.ts': 'export const ok = true;\n',
        'src/features/translation-center/ui/TranslationCenter.vue': '<script setup lang="ts">import UiSelectLite from "@/src/ui/components/UiSelectLite.vue";</script><template><UiSelectLite /></template>',
        'src/ui/components/GlossaryLibrarySelect.vue': '<script setup lang="ts">import UiSelectLite from "@/src/ui/components/UiSelectLite.vue";</script><template><UiSelectLite /></template>',
        'src/app/document-translation/DocumentApp.vue': '<!-- element-plus mentioned in comment only -->\n<script setup lang="ts">export const ok = true;</script>',
        'src/features/document-translation/ui/PdfReader.vue': '<script setup lang="ts">export const ok = true;</script>',
        'src/features/video-subtitle/content/bilibiliAiSource.ts': 'export class BilibiliAiSource { part = ""; sync(key: string, part = key) { this.part = part; } run() { const cid = 1; this.getCid(this.part); return `bilibili:${this.part}:${cid}`; } getCid(_p: string) {} }\n',
        'src/features/video-subtitle/content/youtubeTrackHelpers.ts': 'export const ok = true;\n',
        'src/features/video-subtitle/content/youtubeHumanCaptions.ts': 'import {ok} from "./youtubeTrackHelpers"; export const y = ok;\n',
        'src/features/video-subtitle/content/runtime.ts': 'import {ok} from "./youtubeTrackHelpers"; import {h} from "./trackCacheHydration"; export const load = () => import("./platformRuntimeLoader"); export const r = ok && h;\n',
        'src/features/video-subtitle/content/platformRuntimeLoader.ts': 'export const l = () => import("./platformRuntime");\n',
        'src/features/video-subtitle/content/bilibiliAiLauncher.ts': 'export const b = true;\n',
        'src/features/video-subtitle/content/videoAiCaptureFactory.ts': 'export const f = true;\n',
        'src/features/video-subtitle/content/runtimeAiController.ts': 'import type {X} from "./video-ai/fullCapture"; export type T = X; export const load = () => import("./videoAiCaptureFactory");\n',
        'src/features/video-subtitle/content/platformControlMenu.ts': 'export const m = true;\n',
        'src/features/video-subtitle/content/platformCaptionOverlay.ts': 'export const o = true;\n',
        'src/features/video-subtitle/content/platformMediaDiscovery.ts': 'export const d = true;\n',
        'src/features/video-subtitle/content/videoBatchTranslate.ts': 'export const VIDEO_LLM_BATCH_SIZE = 20;\nexport const VIDEO_MT_BATCH_SIZE = 24;\nexport function f() { return translateTextBatchStreaming ? translateVideoTextBatch() : null; }\n',
        'src/features/video-subtitle/content/liveCaptionDebounce.ts': 'export const LIVE_CAPTION_SETTLE_MS = 280;\nexport const LIVE_CAPTION_MAX_WAIT_MS = 650;\nexport function resolveCaptionStabilityDelay() { return 0; }\n',
        'src/features/video-subtitle/content/trackCacheHydration.ts': 'export const VIDEO_TRACK_HYDRATION_CHUNK_SIZE = 2_048;\nexport const h = bulkLookupVideoTranslationCache;\n',
        'src/features/video-subtitle/content/video-ai/cueTimeline.ts': 'export const VIDEO_AI_MAX_CUE_COUNT = 12_000;\nexport function clamp(xs: unknown[]) { return xs.slice(-VIDEO_AI_MAX_CUE_COUNT); }\n',
        'src/features/video-subtitle/content/platformCaptionLifecycle.ts': 'export function createPlatformCaptionObserver(rootObserver: MutationObserver, el: Element) { rootObserver.observe(el, {childList: true, subtree: true}); }\n',
        'src/features/video-subtitle/content/platformRuntime.ts': 'import {createPlatformCaptionObserver} from "./platformCaptionLifecycle"; import {m} from "./platformControlMenu"; import {o} from "./platformCaptionOverlay"; import {d} from "./platformMediaDiscovery"; export const p = [createPlatformCaptionObserver, m, o, d];\n',
        'src/features/video-subtitle/offscreen/transcription.ts': 'async function assertWhisperSmallReadyForSenseVoiceFallback() { return readCachedVideoAiModelState([\'small\']); }\nexport const t = assertWhisperSmallReadyForSenseVoiceFallback;\n',
        'src/features/video-subtitle/offscreen/transcription.worker.ts': 'async function assertWhisperSmallReadyForSenseVoiceFallback() { return readCachedVideoAiModelState(["small"]); }\nfunction shiftSenseVoiceWords() { return []; }\nexport const w = [assertWhisperSmallReadyForSenseVoiceFallback, shiftSenseVoiceWords];\n',
        'src/features/video-subtitle/offscreen/senseVoiceRunner.ts': 'const OPENING_PUNCTUATION_PATTERN = /[/u;\nexport function d(lfrWindowShift: number, segWords: unknown[]) { return {ms: lfrWindowShift * 10, words: segWords}; }\n',
        'src/features/video-subtitle/content/karaokeLogic.ts': '// import from "../offscreen/ignored"\nfunction normalizeMonotonicWordTimings() { return []; }\nexport function locateVideoKaraokeWordPosition() { return normalizeMonotonicWordTimings(); }\n',
        'entrypoints/content.ts': 'export default {};\n',
    };
}

function makePassingBundleFixture() {
    return {
        'popup.html': '<!doctype html><script type="module" src="/chunks/popup-abc.js"></script>',
        'sidepanel.html': '<!doctype html><script type="module" src="/chunks/sidepanel-abc.js"></script>',
        'document.html': '<!doctype html><script type="module" src="/chunks/document-abc.js"></script>',
        'options.html': '<!doctype html><script type="module" src="/chunks/options-abc.js"></script>',
        'background.js': 'console.log("bg");',
        'chunks/popup-abc.js': 'import "./shared-123.js";',
        'chunks/sidepanel-abc.js': 'import "./shared-123.js";',
        'chunks/document-abc.js': 'import "./shared-123.js";',
        'chunks/options-abc.js': 'import "./vendor-element-plus-xyz.js";',
        'chunks/shared-123.js': 'export const s = 1;',
        'chunks/vendor-element-plus-xyz.js': 'export const ep = 1;',
        'chunks/vendor-jszip-xyz.js': 'export const z = 1;',
        'chunks/vendor-saxes-xyz.js': 'export const sx = 1;',
        'chunks/pdfPageClassifier-xyz.js': 'export const pc = 1;',
        'chunks/pdfParse-xyz.js': 'export const pp = 1;',
        'chunks/workspaceApi-xyz.js': 'export const wa = 1;',
        'chunks/PopupApp-111.js': 'import "./shared-123.js";',
        'chunks/SidepanelApp-111.js': 'import "./shared-123.js";',
        'chunks/DocumentLanding-111.js': 'import "./shared-123.js";',
        'chunks/DocumentWorkspace-111.js': 'import "./shared-123.js";',
        'chunks/DocumentSegmentEditor-111.js': 'import "./shared-123.js";',
        'chunks/DocumentConfigPopover-111.js': 'import "./shared-123.js";',
        'chunks/PopupDrawer-222.js': 'export default function Drawer() {}',
        'content-scripts/chunks/content.esm.js': 'import "./gate-helper.js";export function __fluentReadBoot(){}',
        'content-scripts/chunks/gate-helper.js': 'export const g = 1;',
        'content-scripts/chunks/runtime-main.js': 'import "./cs-core.js";export function startContentApp(){return Promise.all([import("./FloatingBall-aaa.js"),import("./WritingPanel-bbb.js"),import("./editors-ccc.js")]);}',
        'content-scripts/chunks/cs-core.js': 'export const core = 1;',
        'content-scripts/chunks/FloatingBall-aaa.js': 'export default {};',
        'content-scripts/chunks/WritingPanel-bbb.js': 'export default {};',
        'content-scripts/chunks/editors-ccc.js': 'export default {};',
        'fluent-read-ai/wllama.wasm': 'wasm',
    };
}

test('parseArgs handles flags and rejects invalid input', () => {
    const parsed = parseArgs(['--json', '--output-dir=.output/edge-mv3', '--root', '/tmp/demo']);
    assert.equal(parsed.json, true);
    assert.equal(parsed.outputDir, '.output/edge-mv3');
    assert.equal(parsed.explicitOutputDir, true);
    assert.equal(parsed.root, path.resolve('/tmp/demo'));
    assert.throws(() => parseArgs(['--unknown-flag']));
    assert.throws(() => parseArgs(['--output-dir']));
    assert.throws(() => parseArgs(['--root=']));
});

test('stripComments strips JS/CSS/HTML comments without corrupting URLs or string literals', () => {
    const sample = 'const u = "https://example.com//not-comment"; // trailing\n/* block */ <!-- html --> const x = 1;';
    const stripped = stripComments(sample, true);
    assert.ok(stripped.includes('"https://example.com//not-comment"'));
    assert.ok(!stripped.includes('trailing'));
    assert.ok(!stripped.includes('block'));
    assert.ok(!stripped.includes('html'));
    assert.ok(stripped.includes('const x = 1;'));
});

test('checkZeroCallerHelpers passes when all 11 helpers have callers and fails on zero callers', async (t) => {
    const root = await makeTempDir(t, 'fr-ratchet-helpers-');
    await writeFixtureFiles(root, makePassingSourceFixture());
    const okChecks = checkZeroCallerHelpers(root);
    assert.equal(okChecks.length, REQUIRED_HELPERS.length);
    assert.ok(okChecks.every(c => c.passed), JSON.stringify(okChecks));

    // Break eight helpers: declaration only, zero callers.
    await writeFixtureFiles(root, {
        'src/features/worker.ts': [
            'export function createWhisperAutoLanguageLock() { return 1; }',
            'export function installLocalMediaBinaryChannel() { return 2; }',
            'export async function preparePreprocessedOcrInputAsync() { return 3; }',
            'export function createNeuralLamaPort() { return 4; }',
            'export async function encodeVisionUploadJpeg() { return 5; }',
            'export function selectRecognitionModel() { return 6; }',
            'export function synthesizeCompositeCanvas() { return 7; }',
            'installLocalMediaBinaryChannel();',
            'void preparePreprocessedOcrInputAsync();',
            'pool.runStrip();',
        ].join('\n'),
    });
    const badChecks = checkZeroCallerHelpers(root);
    const failedIds = badChecks.filter(c => !c.passed).map(c => c.id);
    assert.ok(failedIds.includes('helper:createWhisperAutoLanguageLock'));
    assert.ok(failedIds.includes('helper:localCooperativePacerOptions'));
    assert.ok(failedIds.includes('helper:compileSharedWasmModule'));
    assert.ok(failedIds.includes('helper:localHighThroughputWasmThreads'));
    assert.ok(failedIds.includes('helper:createNeuralLamaPort'));
    assert.ok(failedIds.includes('helper:encodeVisionUploadJpeg'));
    assert.ok(failedIds.includes('helper:selectRecognitionModel'));
    assert.ok(failedIds.includes('helper:synthesizeCompositeCanvas'));
});

test('checkNativeShimsAndHygiene catches forbidden packages, JSON.parse, raw hex, and element-plus leaks', async (t) => {
    const root = await makeTempDir(t, 'fr-ratchet-hygiene-');
    await writeFixtureFiles(root, makePassingSourceFixture());
    const okChecks = checkNativeShimsAndHygiene(root);
    assert.ok(okChecks.every(c => c.passed), JSON.stringify(okChecks));

    await writeFixtureFiles(root, {
        'src/bad-colors.ts': 'import {rgbToHex} from "@ctrl/tinycolor"; export const c = rgbToHex;',
        'src/bad-fetch.ts': 'export {isXFetchError} from "x-fetch";',
        'entrypoints/bad-crypto.ts': 'import CryptoJS from "crypto-js"; export const h = CryptoJS;',
        'src/providers/translation/gemini.ts': 'export function parse(s) { return JSON.parse(s); }',
        'src/ui/components/UiSelectLite.vue': '<style>.x{color:#ff00aa;}</style>',
        'src/app/popup/PopupDrawer.ts': 'import {ElDrawer} from "element-plus"; export default ElDrawer;',
        'src/app/popup/PopupLanguageSelect.vue': '<script setup>import "element-plus/es/components/select/style/css";</script>',
        'src/app/sidepanel/index.ts': 'import "element-plus/es/components/base/style/css";',
        'src/features/translation-center/ui/TranslationCenter.vue': '<script setup>import {ElOption} from "element-plus";</script>',
        'src/ui/components/GlossaryLibrarySelect.vue': '<script setup>import {ElSelect} from "element-plus";</script>',
        'src/app/document-translation/sub/BadDoc.vue': '<script setup>import {ElButton} from "element-plus";</script>',
        'src/features/document-translation/ui/BadReader.vue': '<script setup>import "element-plus/es/components/dialog/style/css";</script>',
    });
    const badChecks = checkNativeShimsAndHygiene(root);
    const failed = badChecks.filter(c => !c.passed).map(c => c.id).sort();
    assert.deepEqual(failed, [
        'hygiene:gemini-no-json-parse',
        'hygiene:ui-select-lite-no-raw-hex',
        'no-element-plus-dir:src/app/document-translation',
        'no-element-plus-dir:src/features/document-translation/ui',
        'no-element-plus:src/app/popup/PopupDrawer.ts',
        'no-element-plus:src/app/popup/PopupLanguageSelect.vue',
        'no-element-plus:src/app/sidepanel/index.ts',
        'no-element-plus:src/features/translation-center/ui/TranslationCenter.vue',
        'no-element-plus:src/ui/components/GlossaryLibrarySelect.vue',
        'no-import:@ctrl/tinycolor',
        'no-import:crypto-js',
        'no-import:x-fetch',
    ]);
});

test('checkBuiltBundle passes on clean fixture and catches every bundle regression', async (t) => {
    const root = await makeTempDir(t, 'fr-ratchet-bundle-');
    const outDir = path.join(root, '.output/chrome-mv3');
    await writeFixtureFiles(outDir, makePassingBundleFixture());
    const ok = checkBuiltBundle(outDir);
    assert.ok(ok.checks.every(c => c.passed), JSON.stringify(ok.checks));
    assert.ok(ok.telemetry.contentEsmClosureBytes < BUNDLE_LIMITS.contentEsmMaxBytes);
    assert.ok(ok.telemetry.popupDrawerBytes < BUNDLE_LIMITS.popupDrawerMaxBytes);
    assert.ok(ok.telemetry['document.htmlStaticJsBytes'] < BUNDLE_LIMITS.documentHtmlMaxBytes);
    assert.equal(ok.telemetry['document.htmlStaticChunkCount'], 2);

    // Inject every single regression simultaneously.
    await writeFixtureFiles(outDir, {
        'content-scripts/content.css': '.bad{}',
        'content-scripts/neteaseMailFrame.css': '.bad{}',
        'content-scripts/chunks/content.esm.js': 'import "./gate-helper.js";' + 'x'.repeat(BUNDLE_LIMITS.contentEsmMaxBytes + 10),
        'chunks/PopupApp-111.js': 'import "./vendor-element-plus-xyz.js";',
        'chunks/SidepanelApp-111.js': 'import "./vendor-element-plus-xyz.js";',
        'chunks/DocumentWorkspace-111.js': 'import "./vendor-element-plus-xyz.js";',
        'chunks/document-abc.js': [
            'import "./shared-123.js";',
            'import "./vendor-jszip-xyz.js";',
            'import "./vendor-saxes-xyz.js";',
            'import "./pdfPageClassifier-xyz.js";',
            'import "./pdfParse-xyz.js";',
            'import "./DocumentWorkspace-111.js";',
            'import "./workspaceApi-xyz.js";',
            'x'.repeat(BUNDLE_LIMITS.documentHtmlMaxBytes + 10),
        ].join(''),
        'chunks/PopupDrawer-222.js': 'x'.repeat(BUNDLE_LIMITS.popupDrawerMaxBytes + 10),
        'content-scripts/chunks/cs-core.js': 'export const pkg = "onnxruntime-web";',
        'content-scripts/chunks/runtime-main.js': 'import "./FloatingBall-aaa.js";export function startContentApp(){}',
    });
    await rm(path.join(outDir, 'content-scripts/chunks/editors-ccc.js'));

    const bad = checkBuiltBundle(outDir);
    const failed = bad.checks.filter(c => !c.passed).map(c => c.id).sort();
    assert.deepEqual(failed, [
        'bundle:absent:content-scripts/content.css',
        'bundle:absent:content-scripts/neteaseMailFrame.css',
        'bundle:content-esm-closure',
        'bundle:document-cold-start-leaks',
        'bundle:document-html-size',
        'bundle:lazy-chunk:FloatingBall',
        'bundle:lazy-chunk:editors',
        'bundle:no-element-plus:document.html',
        'bundle:no-element-plus:popup.html',
        'bundle:no-element-plus:sidepanel.html',
        'bundle:no-onnx-in-content-scripts',
        'bundle:popup-drawer-size',
    ]);
    const leakCheck = bad.checks.find(c => c.id === 'bundle:document-cold-start-leaks');
    assert.deepEqual(
        leakCheck.hits.map(h => h.label).sort(),
        ['DocumentWorkspace', 'pdfPageClassifier', 'pdfParse', 'vendor-jszip', 'vendor-saxes', 'workspaceApi'],
    );
});

test('checkSharedChunkNamedImports passes when all named imports are exported and catches missing exports or chunks', async (t) => {
    const root = await makeTempDir(t, 'fr-ratchet-shared-imports-');
    const outDir = path.join(root, '.output/chrome-mv3');
    await writeFixtureFiles(outDir, {
        'content-scripts/chunks/shared-core.esm.js': [
            'function alpha(){return 1;}',
            'export function beta(){return 2;}',
            'export{alpha, alpha as aliasedAlpha};',
            'export{gamma as reexportedGamma}from"./other.js";',
        ].join('\n'),
        'background.js': 'import{alpha as a,aliasedAlpha,beta,reexportedGamma}from"/content-scripts/chunks/shared-core.esm.js";console.log(a,aliasedAlpha,beta,reexportedGamma);',
        'chunks/page.js': 'import foo,{beta as b}from"../content-scripts/chunks/shared-core.esm.js";console.log(foo,b);',
    });

    const ok = checkSharedChunkNamedImports(outDir);
    assert.equal(ok.passed, true, JSON.stringify(ok));
    assert.equal(ok.value, 0);
    assert.equal(ok.checkedChunks, 1);
    assert.equal(ok.checkedImports, 5);

    await writeFixtureFiles(outDir, {
        'background.js': 'import{alpha,isPolicyConfigKeyName as p}from"/content-scripts/chunks/shared-core.esm.js";console.log(alpha,p);',
        'chunks/missing.mjs': 'import{nope}from"../content-scripts/chunks/shared-missing.esm.js";console.log(nope);',
    });
    const bad = checkSharedChunkNamedImports(outDir);
    assert.equal(bad.passed, false);
    assert.equal(bad.value, 2);
    assert.deepEqual(bad.missing, [
        {importer: 'background.js', target: 'content-scripts/chunks/shared-core.esm.js', name: 'isPolicyConfigKeyName', reason: 'missing-export'},
        {importer: 'chunks/missing.mjs', target: 'content-scripts/chunks/shared-missing.esm.js', name: 'nope', reason: 'missing-chunk'},
    ]);
});

test('runRatchet skips bundle checks when default output dir absent, fails when explicit --output-dir missing', async (t) => {
    const root = await makeTempDir(t, 'fr-ratchet-run-');
    await writeFixtureFiles(root, makePassingSourceFixture());

    const skipped = runRatchet({root});
    assert.equal(skipped.status, 'passed');
    assert.equal(skipped.bundleStatus, 'skipped');

    const missingExplicit = runRatchet({root, outputDir: '.output/nonexistent', explicitOutputDir: true});
    assert.equal(missingExplicit.status, 'failed');
    assert.equal(missingExplicit.bundleStatus, 'missing');
});

test('CLI --json succeeds cleanly on valid fixture and exits 1 on violations', async (t) => {
    const root = await makeTempDir(t, 'fr-ratchet-cli-');
    await writeFixtureFiles(root, makePassingSourceFixture());
    await writeFixtureFiles(path.join(root, '.output/chrome-mv3'), makePassingBundleFixture());

    const okProc = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'scripts/testing/perf-system-ratchet.mjs'), '--json', `--root=${root}`, '--output-dir=.output/chrome-mv3'],
        {encoding: 'utf8', shell: false},
    );
    assert.equal(okProc.status, 0, okProc.stderr || okProc.stdout);
    const report = JSON.parse(okProc.stdout);
    assert.equal(report.status, 'passed');
    assert.equal(report.summary.failed, 0);

    await writeFixtureFiles(root, {'src/providers/translation/gemini.ts': 'export const f = (s) => JSON.parse(s);'});
    const badProc = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'scripts/testing/perf-system-ratchet.mjs'), '--json', `--root=${root}`, '--output-dir=.output/chrome-mv3'],
        {encoding: 'utf8', shell: false},
    );
    assert.equal(badProc.status, 1);
    const badReport = JSON.parse(badProc.stdout);
    assert.equal(badReport.status, 'failed');
    assert.ok(badReport.summary.failed >= 1);
});

test('checkImageTranslationRatchets enforces services/retired-file removal, renderSkipped, mirror guard/epoch, cancel forwarding, batch budget, caller, and one-way area-translation boundary', async (t) => {
    const root = await makeTempDir(t, 'fr-ratchet-image-');
    await writeFixtureFiles(root, makePassingSourceFixture());
    const okChecks = checkImageTranslationRatchets(root);
    assert.ok(okChecks.every(c => c.passed), JSON.stringify(okChecks));

    await writeFixtureFiles(root, {
        'src/features/image-translation/services/stale.ts': 'export const old = 1;',
        'src/features/image-translation/inpainting/inpainting.ts': 'export const legacy = 1;',
        'src/features/image-translation/inpainting/backgroundRepairPipeline.ts': 'export const legacy = 2;',
        'src/features/image-translation/background/handlers.ts': 'export const r = {renderSkipped: true};',
        'src/features/image-translation/background/offscreenAdapter.ts': [
            'export function createImageMirrorStateSync(client) {',
            '  let lastSyncedDigest;',
            '  return async () => {',
            '    await client.send({type: "EDGE_AI_SYNC_MIRROR_STATE"});',
            '    lastSyncedDigest = "late";',
            '  };',
            '}',
            'export function createImageTranslationOffscreenAdapter(client) {',
            '  return {',
            '    async cancelOperation(requestId) { return Boolean(requestId); },',
            '  };',
            '}',
        ].join('\n'),
        'src/features/image-translation/ocr/modelRouter.ts': [
            `export const DEFAULT_REC_MAX_OUTPUT_BYTES = ${MAX_REC_OUTPUT_BYTES + 1};`,
            'export function computeSafeRecBatchSize() { return 1; }',
        ].join('\n'),
        'src/features/image-translation/rendering/renderPlan.ts': 'export async function buildImageRenderPlan() { return []; }\n',
        'src/features/image-translation/ocr/mangaOcr.ts': 'import type {AreaRect} from "../../area-translation/protocol";\nexport type T = AreaRect;\n',
    });
    const badChecks = checkImageTranslationRatchets(root);
    const failed = badChecks.filter(c => !c.passed).map(c => c.id).sort();
    assert.deepEqual(failed, [
        'image:cancel-operation-forwarding',
        'image:compute-safe-rec-batch-caller',
        'image:manga-ocr-detection-split',
        'image:mirror-sync-epoch',
        'image:mirror-sync-guard',
        'image:no-render-skipped-dead-end',
        'image:no-reverse-area-translation-import',
        'image:parallel-patch-encoding',
        'image:rec-batch-budget',
        ...RETIRED_IMAGE_FILES.map(rel => `image:retired-file-absent:${rel}`),
        'image:services-dir-absent',
    ].sort());

    // Single-sided breaks must still fail cancel forwarding and epoch checks.
    const singleSideRoot = await makeTempDir(t, 'fr-ratchet-image-single-');
    await writeFixtureFiles(singleSideRoot, makePassingSourceFixture());
    await writeFixtureFiles(singleSideRoot, {
        'src/features/image-translation/background/handlers.ts': 'export const h = [{type: IMAGE_CANCEL_MESSAGE_TYPE, async handle() { return {cancelled: false}; }}];',
    });
    let checks = checkImageTranslationRatchets(singleSideRoot);
    assert.equal(checks.find(c => c.id === 'image:cancel-operation-forwarding')?.value, 'missing-handler-cancel');

    await writeFixtureFiles(singleSideRoot, makePassingSourceFixture());
    await writeFixtureFiles(singleSideRoot, {
        'src/features/image-translation/background/offscreenAdapter.ts': [
            'export function createImageMirrorStateSync(client) {',
            '  let lastSyncedDigest;',
            '  return async (digest) => {',
            '    if (digest === lastSyncedDigest) return;',
            '    await client.send({type: "EDGE_AI_SYNC_MIRROR_STATE"});',
            '    lastSyncedDigest = digest;',
            '  };',
            '}',
            'export function createImageTranslationOffscreenAdapter(client) {',
            '  return {',
            '    async cancelOperation(requestId) {',
            '      return client.sendIfPresent({type: OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE, requestId});',
            '    },',
            '    other() { return client.getDocumentEpoch?.(); },',
            '  };',
            '}',
        ].join('\n'),
    });
    checks = checkImageTranslationRatchets(singleSideRoot);
    assert.equal(checks.find(c => c.id === 'image:mirror-sync-epoch')?.value, 'epoch-missing');
    assert.equal(checks.find(c => c.id === 'image:mirror-sync-guard')?.passed, true);
});

test('checkVideoSubtitleRatchets enforces PR-1..PR-5 invariants, readiness guards, 60ms word pipeline, and content->offscreen boundary', async (t) => {
    const root = await makeTempDir(t, 'fr-ratchet-video-');
    await writeFixtureFiles(root, makePassingSourceFixture());
    const okChecks = checkVideoSubtitleRatchets(root);
    assert.ok(okChecks.every(c => c.passed), JSON.stringify(okChecks));

    await writeFixtureFiles(root, {
        'src/features/video-subtitle/content/bilibiliAiSource.ts': 'export class BilibiliAiSource { sync(key: string) { this.key = key; } }\n',
        'src/features/video-subtitle/content/youtubeHumanCaptions.ts': 'export const y = true;\n',
        'src/features/video-subtitle/content/runtime.ts': 'import {mountPlatformCaptions} from "./platformRuntime"; export const r = mountPlatformCaptions;\n',
        'src/features/video-subtitle/content/runtimeAiController.ts': 'import {VideoAiFullCaptureController} from "./video-ai/fullCapture"; export const c = VideoAiFullCaptureController;\n',
        'src/features/video-subtitle/content/platformRuntime.ts': 'export const p = true;\n',
        'src/features/video-subtitle/content/videoBatchTranslate.ts': `export const VIDEO_LLM_BATCH_SIZE = ${VIDEO_RATCHET_LIMITS.llmBatchMax + 1};\nexport const VIDEO_MT_BATCH_SIZE = 24;\n`,
        'src/features/video-subtitle/content/liveCaptionDebounce.ts': `export const LIVE_CAPTION_SETTLE_MS = 280;\nexport const LIVE_CAPTION_MAX_WAIT_MS = ${VIDEO_RATCHET_LIMITS.liveWaitMaxMs + 100};\n`,
        'src/features/video-subtitle/content/trackCacheHydration.ts': `export const VIDEO_TRACK_HYDRATION_CHUNK_SIZE = ${VIDEO_RATCHET_LIMITS.hydrationChunkMax + 1};\n`,
        'src/features/video-subtitle/content/video-ai/cueTimeline.ts': `export const VIDEO_AI_MAX_CUE_COUNT = ${VIDEO_RATCHET_LIMITS.maxCueCountCap + 1};\n`,
        'src/features/video-subtitle/content/platformCaptionLifecycle.ts': 'export function createPlatformCaptionObserver(rootObserver: MutationObserver, el: Element) { rootObserver.observe(el, {childList: true, subtree: true, characterData: true}); }\n',
        'src/features/video-subtitle/offscreen/transcription.ts': 'export const t = 1;\n',
        'src/features/video-subtitle/offscreen/transcription.worker.ts': 'export const w = 1;\n',
        'src/features/video-subtitle/offscreen/senseVoiceRunner.ts': 'export const d = 1;\n',
        'src/features/video-subtitle/content/karaokeLogic.ts': 'import type {X} from "../offscreen/transcription";\nexport type T = X;\n',
    });
    const badChecks = checkVideoSubtitleRatchets(root);
    const failed = badChecks.filter(c => !c.passed).map(c => c.id).sort();
    assert.deepEqual(failed, [
        'video:batch-translate-block-sizes',
        'video:bilibili-part-isolation',
        'video:cue-timeline-bounded-cap',
        'video:lazy-ai-capture-split',
        'video:lazy-platform-runtime-split',
        'video:live-caption-bounded-debounce',
        'video:no-offscreen-import-in-content',
        'video:platform-runtime-modular-split',
        'video:platform-scoped-observer',
        'video:sensevoice-60ms-words-to-karaoke',
        'video:sensevoice-small-readiness-guard',
        'video:track-cache-bulk-hydration',
        'video:youtube-track-helpers-split',
    ]);

    // Single-sided readiness guard removal must still fail cleanly.
    const singleRoot = await makeTempDir(t, 'fr-ratchet-video-single-');
    await writeFixtureFiles(singleRoot, makePassingSourceFixture());
    await writeFixtureFiles(singleRoot, {
        'src/features/video-subtitle/offscreen/transcription.ts': 'export const t = 1;\n',
    });
    let checks = checkVideoSubtitleRatchets(singleRoot);
    assert.equal(checks.find(c => c.id === 'video:sensevoice-small-readiness-guard')?.value, 'missing-offscreen');

    await writeFixtureFiles(singleRoot, makePassingSourceFixture());
    await writeFixtureFiles(singleRoot, {
        'src/features/video-subtitle/offscreen/transcription.worker.ts': 'export const w = 1;\n',
    });
    checks = checkVideoSubtitleRatchets(singleRoot);
    assert.equal(checks.find(c => c.id === 'video:sensevoice-small-readiness-guard')?.value, 'missing-worker');
});

test('live repository satisfies all zero-caller helper, hygiene, image-translation, and video-subtitle ratchets', () => {
    const cache = new Map();
    const helperChecks = checkZeroCallerHelpers(REPO_ROOT, cache);
    assert.equal(helperChecks.length, REQUIRED_HELPERS.length);
    const failedHelpers = helperChecks.filter(c => !c.passed);
    assert.deepEqual(failedHelpers, [], `Unwired helpers: ${JSON.stringify(failedHelpers)}`);

    const hygieneChecks = checkNativeShimsAndHygiene(REPO_ROOT, cache);
    const failedHygiene = hygieneChecks.filter(c => !c.passed);
    assert.deepEqual(failedHygiene, [], `Hygiene violations: ${JSON.stringify(failedHygiene)}`);

    const imageChecks = checkImageTranslationRatchets(REPO_ROOT, cache);
    const failedImage = imageChecks.filter(c => !c.passed);
    assert.deepEqual(failedImage, [], `Image-translation ratchet violations: ${JSON.stringify(failedImage)}`);

    const videoChecks = checkVideoSubtitleRatchets(REPO_ROOT, cache);
    const failedVideo = videoChecks.filter(c => !c.passed);
    assert.deepEqual(failedVideo, [], `Video-subtitle ratchet violations: ${JSON.stringify(failedVideo)}`);
});

