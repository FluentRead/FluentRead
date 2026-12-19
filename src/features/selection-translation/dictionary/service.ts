/**
 * @file src/features/selection-translation/dictionary/service.ts
 * 文件职责：按用户主动选定的词典配方查询 API、本地词库或网页来源，并转换为现有词卡数据。
 * 主要内容：有界 HTTP 读取、按配方隔离的短期缓存和在途合并，静态导入本地索引及脚本引擎（兼容 Chrome/Edge MV3 Service Worker 禁止动态 `import()`）；媒体只从用户导入的资源读取。
 * 模块边界：后台查询服务不渲染 HTML、不改变选区和配置；来源能力由经过校验的配方提供。
 */
import {dictionaryUrl, validateDictionaryRecipe, EMPTY_DICTIONARY_FIELDS, type DictionaryRecipe} from '@/src/core/config/dictionaryWorkspace';
import {createRuntimeAbortContext, runtimeFetch, cancelUnreadResponseBody, cancelResponseReader} from '@/src/platform/http/runtime';
import {DictionaryRepository} from '@/src/platform/storage/dictionaryRepository';
import type {WordCardData} from '../services/wordDictionary';
import {dictionaryPlainText, mapDictionaryResponse, normalizeDictionaryWord, type DictionaryEntry} from './model';
import {runDictionaryScript} from './script';
import {deinflectWord} from '../services/deinflector';

const cache = new Map<string, {until: number; card: WordCardData | null}>();
const pending = new Map<string, Promise<WordCardData | null>>();
export async function readDictionaryJson(response: Response, maxBytes = 1024 * 1024): Promise<unknown> {
    if (!response.ok || Number(response.headers.get('content-length')) > maxBytes) {
        cancelUnreadResponseBody(response); throw new Error('Dictionary response failed or is too large');
    }
    if (!response.body) throw new Error('Dictionary response is empty');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        for (;;) {
            const chunk = await reader.read(); if (chunk.done) break;
            size += chunk.value.length; if (size > maxBytes) throw new Error('Dictionary response is too large');
            chunks.push(chunk.value);
        }
    } catch (error) {cancelResponseReader(reader); throw error;}
    reader.releaseLock();
    const bytes = new Uint8Array(size); let at = 0;
    for (const chunk of chunks) {bytes.set(chunk, at); at += chunk.length;}
    return JSON.parse(new TextDecoder().decode(bytes));
}
function toCard(entry: DictionaryEntry, recipe: DictionaryRecipe): WordCardData {
    let audio: string | undefined;
    if (entry.audio) {try {const url = new URL(entry.audio); if (url.protocol === 'https:' && !url.username && !url.password) audio = url.href;} catch { /* 无效音频保留文本和系统朗读。 */ }}
    return {word: entry.word, normalizedWord: normalizeDictionaryWord(entry.word) || entry.word, phonetics: entry.phonetic || audio ? [{text: entry.phonetic, audio}] : [],
        meanings: entry.definition ? [{partOfSpeech: '', definitions: [{definition: entry.definition, ...(entry.example ? {example: entry.example} : {})}]}] : [],
        origin: entry.etymology || undefined, sources: [{id: `recipe:${recipe.id}`, label: recipe.name, url: entry.sourceUrl}], dictionaryEntry: entry,
        ...(entry.inflectionTrace ? {inflectionTrace: entry.inflectionTrace} : {})};
}
const mediaTypes: Record<string, string> = {png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', woff: 'font/woff', woff2: 'font/woff2'};
const HTML_RESOURCE_ATTR_RE = /((?:src|href)\s*=\s*)(["'])([^"']+)\2/gi;
const CSS_RESOURCE_URL_RE = /(url\(\s*)(["']?)([^\s"')]+)\2(\s*\))/gi;
const MAX_LINKED_CSS_BYTES = 262144;
const LOCAL_CACHE_MAX_ENTRIES = 64;
const MAX_DEINFLECTED_LOCAL_LOOKUPS = 12;

function sanitizeLocalResourcePath(path: string): string | null {
    const clean = path.replace(/^(?:sound|file):\/\//i, '').replaceAll('\\', '/').replace(/^\/+/, '');
    return !clean || clean.split('/').includes('..') ? null : clean;
}

function localResourceExtension(cleanPath: string): string {
    const dot = cleanPath.lastIndexOf('.');
    return dot > cleanPath.lastIndexOf('/') ? cleanPath.slice(dot + 1).toLowerCase() : '';
}

function collectValidResourcePaths(html: string, css: string): Array<{path: string; clean: string}> {
    const rawPaths = [
        ...Array.from(html.matchAll(HTML_RESOURCE_ATTR_RE), match => match[3]!),
        ...Array.from(css.matchAll(CSS_RESOURCE_URL_RE), match => match[3]!),
    ];
    const validPaths: Array<{path: string; clean: string}> = [];
    const seen = new Set<string>();
    for (const path of rawPaths) {
        if (seen.has(path)) continue;
        seen.add(path);
        const clean = sanitizeLocalResourcePath(path);
        if (clean) validPaths.push({path, clean});
    }
    return validPaths;
}
const localEntryCache = new Map<string, DictionaryEntry | null>();
const UTF8_DECODER = new TextDecoder();
let sharedLocalRepository: DictionaryRepository | null = null;

function getLocalRepository(): DictionaryRepository {
    if (!sharedLocalRepository) {
        sharedLocalRepository = new DictionaryRepository();
    }
    return sharedLocalRepository;
}

function cacheLocalEntry(key: string, value: DictionaryEntry | null): void {
    if (localEntryCache.size >= LOCAL_CACHE_MAX_ENTRIES) {
        localEntryCache.delete(localEntryCache.keys().next().value!);
    }
    localEntryCache.set(key, value);
}

export function invalidateLocalDictionaryCache(localId?: string): void {
    if (!localId) {
        localEntryCache.clear();
        return;
    }
    const prefix = `${localId}\0`;
    for (const key of localEntryCache.keys()) {
        if (key.startsWith(prefix)) localEntryCache.delete(key);
    }
}

async function localEntry(recipe: DictionaryRecipe, word: string): Promise<DictionaryEntry | null> {
    const database = getLocalRepository();
    const currentMetadata = await database.dictionaries.get(recipe.localId);
    if (!currentMetadata) {
        invalidateLocalDictionaryCache(recipe.localId);
        throw new Error('Local dictionary is not installed on this device');
    }
    const cacheKey = `${recipe.localId}\0${currentMetadata.created}\0${recipe.name}\0${word}`;
    if (localEntryCache.has(cacheKey)) {
        const cached = localEntryCache.get(cacheKey)!;
        localEntryCache.delete(cacheKey);
        localEntryCache.set(cacheKey, cached);
        return cached;
    }
    let metadata = currentMetadata;
    let entries = await database.entries.where('[dictionaryId+key]').equals([recipe.localId, word]).limit(8).toArray();
    let inflectionTrace: string[] = [];
    if (!entries.length) {
        // 精确词形未命中时按词形还原（食べました → 食べる、went → go）逐个尝试词头，首个命中即采用。
        for (const candidate of deinflectWord(word).slice(0, MAX_DEINFLECTED_LOCAL_LOOKUPS)) {
            const inflected = await database.entries.where('[dictionaryId+key]').equals([recipe.localId, candidate.headword]).limit(8).toArray();
            if (!inflected.length) continue;
            entries = inflected;
            inflectionTrace = [...candidate.trace];
            break;
        }
    }
    const aliases = new Set([word]);
    for (let depth = 0; entries.length === 1 && entries[0].html.startsWith('@@@LINK='); depth++) {
        const target = normalizeDictionaryWord(entries[0].html.slice(8).trim());
        if (!target || aliases.has(target) || depth >= 8) throw new Error('Invalid local dictionary alias');
        aliases.add(target);
        ({metadata, entries} = await database.lookup(recipe.localId, target));
    }
    if (!entries.length) {
        cacheLocalEntry(cacheKey, null);
        return null;
    }
    let html = entries.map(item => item.html).join('<hr>'), css = metadata.css;
    const cssCandidates = collectValidResourcePaths(html, css)
        .filter(({clean}) => localResourceExtension(clean) === 'css')
        .slice(0, 32);
    if (cssCandidates.length > 0) {
        const cssResources = await database.resources.bulkGet(
            cssCandidates.map(({clean}) => [recipe.localId, clean] as [string, string]),
        );
        let cssTotal = 0;
        for (const resource of cssResources) {
            if (!resource || cssTotal + resource.bytes.length > MAX_LINKED_CSS_BYTES) continue;
            cssTotal += resource.bytes.length;
            css += `\n${UTF8_DECODER.decode(resource.bytes)}`;
        }
    }
    const mediaCandidates = collectValidResourcePaths(html, css)
        .filter(({clean}) => localResourceExtension(clean) !== 'css')
        .slice(0, 32);
    const resources = mediaCandidates.length
        ? await database.resources.bulkGet(mediaCandidates.map(({clean}) => [recipe.localId, clean] as [string, string]))
        : [];
    let total = 0;
    const inlinedUrls = new Map<string, string>();
    for (let index = 0; index < mediaCandidates.length; index++) {
        const {path, clean} = mediaCandidates[index]!;
        const resource = resources[index];
        const mime = mediaTypes[localResourceExtension(clean)];
        if (!resource || !mime || resource.bytes.length > 1024 * 1024 || total + resource.bytes.length > 2 * 1024 * 1024) continue;
        total += resource.bytes.length;
        inlinedUrls.set(path, `data:${mime};base64,${encodeBytesToBase64(resource.bytes)}`);
    }
    if (inlinedUrls.size > 0) {
        html = html.replace(HTML_RESOURCE_ATTR_RE, (full, prefix: string, quote: string, path: string) => {
            const url = inlinedUrls.get(path);
            return url ? `${prefix}${quote}${url}${quote}` : full;
        });
        css = css.replace(CSS_RESOURCE_URL_RE, (full, prefix: string, quote: string, path: string, suffix: string) => {
            const url = inlinedUrls.get(path);
            return url ? `${prefix}${quote}${url}${quote}${suffix}` : full;
        });
    }
    const result: DictionaryEntry = {...EMPTY_DICTIONARY_FIELDS, word: entries[0].word, phonetic: entries[0].phonetic,
        definition: entries.map(item => item.definition).join('\n'), html, css, source: recipe.name, sourceUrl: '',
        ...(inflectionTrace.length > 0 ? {inflectionTrace} : {})};
    cacheLocalEntry(cacheKey, result);
    return result;
}
function encodeBytesToBase64(bytes: Uint8Array): string {
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 0x8000)));
    }
    return btoa(chunks.join(''));
}

async function query(recipe: DictionaryRecipe, word: string): Promise<WordCardData | null> {
    if (recipe.kind === 'local') {const entry = await localEntry(recipe, word); return entry ? toCard(entry, recipe) : null;}
    const url = dictionaryUrl(recipe.url, word);
    if (recipe.kind === 'iframe') return toCard({...EMPTY_DICTIONARY_FIELDS, word, webUrl: url, source: recipe.name, sourceUrl: url}, recipe);
    const abort = createRuntimeAbortContext(2500);
    try {
        const response = await runtimeFetch(url, {headers: recipe.headers, signal: abort.signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error'});
        let data = await readDictionaryJson(response);
        if (recipe.kind === 'script') {
            data = await runDictionaryScript(recipe.script, word, data);
        }
        const entry = mapDictionaryResponse(data, recipe, word);
        if (!entry.definition && !entry.phonetic && !entry.example) return null;
        entry.definition = dictionaryPlainText(entry.definition);
        return toCard(entry, recipe);
    } finally {abort.cleanup();}
}
export async function lookupDictionaryRecipe(text: string, input: DictionaryRecipe): Promise<WordCardData | null> {
    const word = normalizeDictionaryWord(text);
    if (!word) return null;
    const recipe = validateDictionaryRecipe(input);
    const key = JSON.stringify([recipe, word]);
    const cached = cache.get(key);
    if (cached && recipe.kind !== 'local') {
        if (cached.until > Date.now()) return structuredClone(cached.card);
        cache.delete(key);
    }
    const existing = pending.get(key); if (existing) return structuredClone(await existing);
    const request = query(recipe, word);
    pending.set(key, request);
    try {
        const card = await request;
        if (recipe.kind !== 'local') {
            cache.delete(key);
            if (cache.size >= 32) cache.delete(cache.keys().next().value!);
            cache.set(key, {until: Date.now() + 5 * 60_000, card});
        }
        return structuredClone(card);
    } finally {pending.delete(key);}
}
