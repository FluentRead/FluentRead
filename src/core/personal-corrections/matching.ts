/**
 * @file src/core/personal-corrections/matching.ts
 * 文件职责：按明确范围、语言和语境查找个人校订，并生成网页、文档与视频通用的规范材料摘要标识，不让相似句自动替换。
 * 主要内容：提供网页地址、文档内容指纹与视频规范身份的 SHA-256 材料标识构造（统一匹配 /^material-[a-f0-9]{64}$/ 以兼容云同步），从可信页面 URL 推导视频规范身份；按状态惰性建立 WeakMap 作用域与倒排词元索引，执行单条与有界批量精确匹配（精确查询 O(1) 命中、冲突译法要求审阅，近似匹配保留严格 0.68 Dice 阈值与原序稳定排序）。
 * 模块边界：纯算法只消费传入状态与字符串，不读浏览器、不接触持久存储、也不写入公共翻译缓存。
 */
import {sha256Hex} from '@/src/shared/function/sha256';
import {
    PersonalCorrectionError,
    validateCorrectionQuery,
    type CorrectionQuery,
    type PersonalCorrectionLookup,
    type PersonalCorrectionRecord,
    type PersonalCorrectionState,
} from './model';

export const PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT = 512;

export interface PersonalCorrectionLookupOptions {
    /** 仅执行精确匹配与冲突隔离，跳过倒排词元索引构建与 Dice 近似推荐扫描（供全文翻译热路径使用）。 */
    readonly exactOnly?: boolean;
}

interface IndexedCorrectionEntry {
    readonly entry: PersonalCorrectionRecord;
    readonly order: number;
    tokenIds?: Uint32Array;
    tokenStrings?: readonly string[];
}

interface ScopeBucket {
    readonly exactBySource: Map<string, IndexedCorrectionEntry[]>;
    readonly indexed: IndexedCorrectionEntry[];
    invertedBuilt: boolean;
    readonly tokenToId: Map<string, number>;
    readonly postingsById: number[][];
    minSize: number;
    seen: Uint8Array;
    inQuery: Uint8Array;
}

interface ScoredCandidate {
    readonly entry: PersonalCorrectionRecord;
    readonly score: number;
    readonly order: number;
}

interface EntrySnapshot {
    readonly ref: PersonalCorrectionRecord;
    readonly source: string;
    readonly translation: string;
    readonly sourceLanguage: string;
    readonly targetLanguage: string;
    readonly context: string;
    readonly revision: number;
    readonly scopeKind: string;
    readonly scopeId: string;
}

interface StateIndex {
    readonly frozen: boolean;
    readonly revision: number;
    readonly entries: readonly EntrySnapshot[];
    readonly memberships: readonly {readonly materialId: string; readonly projectId: string}[];
    readonly materialToProject: Map<string, string>;
    readonly buckets: Map<string, ScopeBucket>;
}

const SIMILARITY_THRESHOLD = 0.68;
const MAX_SUGGESTIONS = 5;
const stateIndexCache = new WeakMap<PersonalCorrectionState, StateIndex>();

export function createMaterialId(address: string): string {
    let url: URL;
    try {url = new URL(address);} catch {throw new PersonalCorrectionError('材料地址无效');}
    if (!['https:', 'http:', 'file:'].includes(url.protocol)) throw new PersonalCorrectionError('材料地址无效');
    url.username = ''; url.password = '';
    return `material-${sha256Hex(url.href)}`;
}

/** 文档材料标识基于内容指纹，使用 document: 命名空间隔离网页与视频摘要，同时保持既有 material-<64hex> 协议。 */
export function createDocumentMaterialId(fingerprint: string): string {
    if (typeof fingerprint !== 'string') throw new PersonalCorrectionError('文档材料标识无效');
    const normalized = fingerprint.trim();
    if (!normalized || normalized.length > 512) throw new PersonalCorrectionError('文档材料标识无效');
    return `material-${sha256Hex(`document:${normalized}`)}`;
}

/** 视频材料标识基于规范视频身份，使用 video: 命名空间避免与普通网页地址冲突，并与云同步正则完全兼容。 */
export function createVideoMaterialId(canonicalIdentity: string): string {
    if (typeof canonicalIdentity !== 'string') throw new PersonalCorrectionError('视频材料标识无效');
    const normalized = canonicalIdentity.trim();
    if (!normalized || normalized.length > 2048) throw new PersonalCorrectionError('视频材料标识无效');
    return `material-${sha256Hex(`video:${normalized}`)}`;
}

const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);
const BILIBILI_HOSTS = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com']);
const X_HOSTS = new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com']);
const YOUTUBE_PATH_ID_RE = /^\/(?:shorts|embed|live)\/([^/]+)\/?$/u;
const YOUTUBE_ID_RE = /^[a-zA-Z0-9_-]{11}$/u;
const BILIBILI_VIDEO_RE = /^\/video\/(BV[0-9A-Za-z]{10}|av\d+)\/?$/iu;
const BILIBILI_PAGE_RE = /^[1-9]\d*$/u;
const BILIBILI_BANGUMI_RE = /^\/bangumi\/play\/((?:ep|ss)\d+)\/?$/iu;
const X_STATUS_RE = /^\/([a-zA-Z0-9_]{1,15})\/status\/(\d+)(\/video\/[1-9]\d*)?\/?$/u;

/** 从可信页面 URL 推导服务端与客户端一致的规范视频身份，剥离追踪参数、时间戳与登录凭据。 */
export function canonicalVideoIdentityFromUrl(address: string): string | null {
    let url: URL;
    try {url = new URL(address);} catch {return null;}
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) {url.username = ''; url.password = '';}
    const host = url.hostname.toLowerCase();
    if (host === 'youtu.be' || YOUTUBE_HOSTS.has(host)) {
        const id = host === 'youtu.be'
            ? url.pathname.slice(1).split('/')[0]
            : url.pathname === '/watch'
                ? url.searchParams.get('v')
                : YOUTUBE_PATH_ID_RE.exec(url.pathname)?.[1] ?? null;
        return id && YOUTUBE_ID_RE.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
    }
    if (BILIBILI_HOSTS.has(host)) {
        const videoMatch = BILIBILI_VIDEO_RE.exec(url.pathname);
        if (videoMatch) {
            const pageParam = url.searchParams.get('p');
            const part = pageParam && BILIBILI_PAGE_RE.test(pageParam) && pageParam !== '1' ? `?p=${pageParam}` : '';
            return `https://www.bilibili.com/video/${videoMatch[1]}${part}`;
        }
        const bangumiMatch = BILIBILI_BANGUMI_RE.exec(url.pathname);
        if (bangumiMatch) return `https://www.bilibili.com/bangumi/play/${bangumiMatch[1]}`;
        return null;
    }
    if (X_HOSTS.has(host)) {
        const status = X_STATUS_RE.exec(url.pathname);
        return status ? `https://x.com/${status[1]}/status/${status[2]}${status[3] ?? ''}` : null;
    }
    url.hash = '';
    return url.href;
}

const nonAsciiPattern = /[^\x00-\x7F]/;
const asciiTokenPattern = /[a-z0-9]+/g;
const unicodeTokenPattern = /[\p{L}\p{N}]+/gu;

function tokens(value: string): Set<string> {
    const lower = value.slice(0, 2000).toLowerCase();
    const pattern = nonAsciiPattern.test(lower) ? unicodeTokenPattern : asciiTokenPattern;
    return new Set(lower.match(pattern) || []);
}

function bucketKey(sourceLanguage: string, targetLanguage: string, scopeKind: string, scopeId: string, context: string): string {
    return `${sourceLanguage}\0${targetLanguage}\0${scopeKind}\0${scopeId}\0${context}`;
}

function requiredOverlap(threshold: number, querySize: number, minSize: number): number {
    const byMinSize = Math.ceil((threshold * (minSize + querySize)) / 2 - 1e-12);
    const bySelfSize = Math.ceil((threshold * querySize) / (2 - threshold) - 1e-12);
    return Math.max(byMinSize, bySelfSize);
}

function isBetterCandidate(left: ScoredCandidate, right: ScoredCandidate): boolean {
    if (left.score !== right.score) return left.score > right.score;
    if (left.entry.revision !== right.entry.revision) return left.entry.revision > right.entry.revision;
    return left.order < right.order;
}

function insertTopSuggestion(top: ScoredCandidate[], candidate: ScoredCandidate): void {
    let pos = top.length;
    if (pos === MAX_SUGGESTIONS && !isBetterCandidate(candidate, top[MAX_SUGGESTIONS - 1]!)) return;
    if (pos < MAX_SUGGESTIONS) top.push(candidate);
    else {
        pos = MAX_SUGGESTIONS - 1;
        top[pos] = candidate;
    }
    while (pos > 0 && isBetterCandidate(candidate, top[pos - 1]!)) {
        top[pos] = top[pos - 1]!;
        top[pos - 1] = candidate;
        pos -= 1;
    }
}

function ensureBucketInvertedIndex(bucket: ScopeBucket): void {
    if (bucket.invertedBuilt) return;
    bucket.invertedBuilt = true;
    const {indexed, tokenToId, postingsById} = bucket;
    for (let slot = 0; slot < indexed.length; slot += 1) {
        const item = indexed[slot]!;
        const entryTokens = tokens(item.entry.source);
        const tokenStrings = [...entryTokens];
        const tokenIds = new Uint32Array(tokenStrings.length);
        for (let idx = 0; idx < tokenStrings.length; idx += 1) {
            const token = tokenStrings[idx]!;
            let tokenId = tokenToId.get(token);
            if (tokenId === undefined) {
                tokenId = postingsById.length;
                tokenToId.set(token, tokenId);
                postingsById.push([slot]);
            } else {
                postingsById[tokenId]!.push(slot);
            }
            tokenIds[idx] = tokenId;
        }
        item.tokenIds = tokenIds;
        item.tokenStrings = tokenStrings;
        if (tokenIds.length > 0 && tokenIds.length < bucket.minSize) bucket.minSize = tokenIds.length;
    }
    bucket.seen = new Uint8Array(indexed.length);
    bucket.inQuery = new Uint8Array(postingsById.length);
}

function buildStateIndex(state: PersonalCorrectionState): StateIndex {
    const materialToProject = new Map<string, string>();
    for (let i = state.memberships.length - 1; i >= 0; i -= 1) {
        const membership = state.memberships[i]!;
        materialToProject.set(membership.materialId, membership.projectId);
    }
    const buckets = new Map<string, ScopeBucket>();
    for (let order = 0; order < state.entries.length; order += 1) {
        const entry = state.entries[order]!;
        const key = bucketKey(entry.sourceLanguage, entry.targetLanguage, entry.scope.kind, entry.scope.id, entry.context);
        let bucket = buckets.get(key);
        if (!bucket) {
            bucket = {
                exactBySource: new Map(),
                indexed: [],
                invertedBuilt: false,
                tokenToId: new Map(),
                postingsById: [],
                minSize: Infinity,
                seen: new Uint8Array(0),
                inQuery: new Uint8Array(0),
            };
            buckets.set(key, bucket);
        }
        const item: IndexedCorrectionEntry = {entry, order};
        bucket.indexed.push(item);
        const exactList = bucket.exactBySource.get(entry.source);
        if (exactList) exactList.push(item);
        else bucket.exactBySource.set(entry.source, [item]);
    }
    const frozen = Object.isFrozen(state)
        && Object.isFrozen(state.entries)
        && Object.isFrozen(state.memberships)
        && state.entries.every(entry => Object.isFrozen(entry) && Object.isFrozen(entry.scope))
        && state.memberships.every(membership => Object.isFrozen(membership));
    return {
        frozen,
        revision: state.revision,
        entries: frozen ? [] : state.entries.map(entry => ({
            ref: entry,
            source: entry.source,
            translation: entry.translation,
            sourceLanguage: entry.sourceLanguage,
            targetLanguage: entry.targetLanguage,
            context: entry.context,
            revision: entry.revision,
            scopeKind: entry.scope.kind,
            scopeId: entry.scope.id,
        })),
        memberships: frozen ? state.memberships : state.memberships.map(m => ({materialId: m.materialId, projectId: m.projectId})),
        materialToProject,
        buckets,
    };
}

function isStateIndexCurrent(cached: StateIndex, state: PersonalCorrectionState): boolean {
    if (cached.frozen) return true;
    if (
        cached.revision !== state.revision
        || cached.entries.length !== state.entries.length
        || cached.memberships.length !== state.memberships.length
    ) {
        return false;
    }
    for (let i = 0; i < state.memberships.length; i += 1) {
        const current = state.memberships[i]!;
        const snapshot = cached.memberships[i]!;
        if (current.materialId !== snapshot.materialId || current.projectId !== snapshot.projectId) return false;
    }
    for (let i = 0; i < state.entries.length; i += 1) {
        const current = state.entries[i]!;
        const snapshot = cached.entries[i]!;
        if (
            current !== snapshot.ref
            || current.source !== snapshot.source
            || current.translation !== snapshot.translation
            || current.sourceLanguage !== snapshot.sourceLanguage
            || current.targetLanguage !== snapshot.targetLanguage
            || current.context !== snapshot.context
            || current.revision !== snapshot.revision
            || current.scope.kind !== snapshot.scopeKind
            || current.scope.id !== snapshot.scopeId
        ) {
            return false;
        }
    }
    return true;
}

function getStateIndex(state: PersonalCorrectionState): StateIndex {
    const cached = stateIndexCache.get(state);
    if (cached && isStateIndexCurrent(cached, state)) return cached;
    const built = buildStateIndex(state);
    stateIndexCache.set(state, built);
    return built;
}

function lookupWithIndex(
    index: StateIndex,
    query: CorrectionQuery,
    options?: PersonalCorrectionLookupOptions,
): PersonalCorrectionLookup {
    const projectId = index.materialToProject.get(query.materialId);
    const buckets: ScopeBucket[] = [];
    const materialBucket = index.buckets.get(bucketKey(query.sourceLanguage, query.targetLanguage, 'material', query.materialId, query.context));
    if (materialBucket) buckets.push(materialBucket);
    if (projectId) {
        const projectBucket = index.buckets.get(bucketKey(query.sourceLanguage, query.targetLanguage, 'project', projectId, query.context));
        if (projectBucket) buckets.push(projectBucket);
    }
    if (!buckets.length) return {exact: undefined, suggestions: [], conflicts: []};

    const exactItems: IndexedCorrectionEntry[] = [];
    for (const bucket of buckets) {
        const found = bucket.exactBySource.get(query.source);
        if (found) exactItems.push(...found);
    }
    if (exactItems.length > 1) exactItems.sort((a, b) => a.order - b.order);
    const exact = exactItems.map(item => item.entry);
    let hasConflict = false;
    if (exact.length > 1) {
        const firstTranslation = exact[0]!.translation;
        for (let i = 1; i < exact.length; i += 1) {
            if (exact[i]!.translation !== firstTranslation) {
                hasConflict = true;
                break;
            }
        }
    }
    const conflicts = hasConflict ? exact : [];
    const selected = conflicts.length ? undefined : exact.find(entry => entry.scope.kind === 'material') || exact[0];
    if (options?.exactOnly) return {exact: selected, suggestions: [], conflicts};

    for (const bucket of buckets) ensureBucketInvertedIndex(bucket);
    const queryTokenList = exactItems.length ? exactItems[0]!.tokenStrings! : [...tokens(query.source)];
    const querySize = queryTokenList.length;
    const top: ScoredCandidate[] = [];
    if (querySize > 0) {
        let threshold = SIMILARITY_THRESHOLD;
        const touched: number[] = [];
        const queryIds: number[] = [];
        for (const bucket of buckets) {
            const {seen, inQuery, tokenToId, postingsById, indexed, minSize} = bucket;
            const postings: number[][] = [];
            for (let i = 0; i < querySize; i += 1) {
                const tokenId = tokenToId.get(queryTokenList[i]!);
                if (tokenId !== undefined) {
                    inQuery[tokenId] = 1;
                    queryIds.push(tokenId);
                    postings.push(postingsById[tokenId]!);
                }
            }
            if (postings.length) {
                postings.sort((a, b) => a.length - b.length);
                let req = requiredOverlap(threshold, querySize, minSize);
                for (let k = 0; k < postings.length; k += 1) {
                    const rem = postings.length - k;
                    if (rem < req) break;
                    const posting = postings[k]!;
                    for (let i = 0; i < posting.length; i += 1) {
                        const slot = posting[i]!;
                        if (seen[slot]) continue;
                        seen[slot] = 1;
                        touched.push(slot);
                        const item = indexed[slot]!;
                        if (item.entry.source === query.source) continue;
                        const ids = item.tokenIds!;
                        const itemSize = ids.length;
                        if ((2 * Math.min(rem, itemSize)) / (itemSize + querySize) < threshold - 1e-12) continue;
                        let overlap = 0;
                        for (let j = 0; j < itemSize; j += 1) overlap += inQuery[ids[j]!]!;
                        const score = (2 * overlap) / (itemSize + querySize);
                        if (score >= SIMILARITY_THRESHOLD) {
                            insertTopSuggestion(top, {entry: item.entry, score, order: item.order});
                            if (top.length === MAX_SUGGESTIONS && top[MAX_SUGGESTIONS - 1]!.score > threshold) {
                                threshold = top[MAX_SUGGESTIONS - 1]!.score;
                                req = requiredOverlap(threshold, querySize, minSize);
                            }
                        }
                    }
                }
                for (let i = 0; i < touched.length; i += 1) seen[touched[i]!] = 0;
                touched.length = 0;
                for (let i = 0; i < queryIds.length; i += 1) inQuery[queryIds[i]!] = 0;
                queryIds.length = 0;
            }
        }
    }
    return {exact: selected, suggestions: top.map(candidate => candidate.entry), conflicts};
}

export function lookupPersonalCorrection(
    state: PersonalCorrectionState,
    value: CorrectionQuery,
    options?: PersonalCorrectionLookupOptions,
): PersonalCorrectionLookup {
    const query = validateCorrectionQuery(value);
    if (state.entries.length === 0) return {exact: undefined, suggestions: [], conflicts: []};
    return lookupWithIndex(getStateIndex(state), query, options);
}

/** 有界批量查询个人校订；每条查询保持与单条 lookup 完全一致的精确匹配、冲突隔离和近似建议语义。 */
export function lookupPersonalCorrectionBatch(
    state: PersonalCorrectionState,
    queries: readonly CorrectionQuery[],
    options?: PersonalCorrectionLookupOptions,
): PersonalCorrectionLookup[] {
    if (!Array.isArray(queries) || queries.length > PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT) {
        throw new PersonalCorrectionError(`批量校订查询最多支持 ${PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT} 条`);
    }
    const validated = queries.map(validateCorrectionQuery);
    if (state.entries.length === 0) {
        return validated.map(() => ({exact: undefined, suggestions: [], conflicts: []}));
    }
    const index = getStateIndex(state);
    return validated.map(query => lookupWithIndex(index, query, options));
}
