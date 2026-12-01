/**
 * @file src/core/personal-corrections/matching.ts
 * 文件职责：按明确范围、语言和语境查找个人校订，并生成网页、文档与视频通用的规范材料摘要标识，不让相似句自动替换。
 * 主要内容：提供网页地址、文档内容指纹与视频规范身份的 SHA-256 材料标识构造（统一匹配 /^material-[a-f0-9]{64}$/ 以兼容云同步），从可信页面 URL 推导视频规范身份，执行单条与有界批量精确匹配（批量路径按空库快路径、材料-项目映射、复合桶索引、批内惰性分词缓存及精确 Dice 长度比预过滤实现线性扩展）及可审阅近似候选排序。
 * 模块边界：纯算法只消费传入状态与字符串，不读浏览器、不接触持久存储、也不写入公共翻译缓存。
 */
import {sha256Hex} from '@/src/shared/function/sha256';
import {PersonalCorrectionError, validateCorrectionQuery, type PersonalCorrectionLookup, type PersonalCorrectionRecord, type PersonalCorrectionState, type CorrectionQuery} from './model';

export const PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT = 64;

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

/** 从可信页面 URL 推导服务端与客户端一致的规范视频身份，剥离追踪参数、时间戳与登录凭据。 */
export function canonicalVideoIdentityFromUrl(address: string): string | null {
    let url: URL;
    try {url = new URL(address);} catch {return null;}
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) {url.username = ''; url.password = '';}
    const host = url.hostname.toLowerCase();
    if (host === 'youtu.be' || ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
        const id = host === 'youtu.be'
            ? url.pathname.slice(1).split('/')[0]
            : url.pathname === '/watch'
                ? url.searchParams.get('v')
                : /^\/(?:shorts|embed|live)\/([^/]+)\/?$/u.exec(url.pathname)?.[1] ?? null;
        return id && /^[a-zA-Z0-9_-]{11}$/u.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
    }
    if (['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'].includes(host)) {
        const videoMatch = /^\/video\/(BV[0-9A-Za-z]{10}|av\d+)\/?$/iu.exec(url.pathname);
        if (videoMatch) {
            const pageParam = url.searchParams.get('p');
            const part = pageParam && /^[1-9]\d*$/u.test(pageParam) && pageParam !== '1' ? `?p=${pageParam}` : '';
            return `https://www.bilibili.com/video/${videoMatch[1]}${part}`;
        }
        const bangumiMatch = /^\/bangumi\/play\/((?:ep|ss)\d+)\/?$/iu.exec(url.pathname);
        if (bangumiMatch) return `https://www.bilibili.com/bangumi/play/${bangumiMatch[1]}`;
        return null;
    }
    if (['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(host)) {
        const status = /^\/([a-zA-Z0-9_]{1,15})\/status\/(\d+)(\/video\/[1-9]\d*)?\/?$/u.exec(url.pathname);
        return status ? `https://x.com/${status[1]}/status/${status[2]}${status[3] ?? ''}` : null;
    }
    url.hash = '';
    return url.href;
}

const SUGGESTION_DICE_THRESHOLD = 0.68;

function tokens(value: string): Set<string> {return new Set(value.slice(0, 2000).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);}

function diceSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
    const aSize = a.size;
    const bSize = b.size;
    if (!aSize || !bSize) return 0;
    const minSize = aSize < bSize ? aSize : bSize;
    // 数学精确上界：overlap <= min(|a|, |b|)，故 2*min/(|a|+|b|) < 0.68 时必然低于阈值。
    if (2 * minSize / (aSize + bSize) < SUGGESTION_DICE_THRESHOLD) return 0;
    const smaller = aSize <= bSize ? a : b;
    const larger = aSize <= bSize ? b : a;
    let overlap = 0;
    for (const token of smaller) if (larger.has(token)) overlap++;
    return 2 * overlap / (aSize + bSize);
}

function resolveEligibleLookup(
    eligible: readonly PersonalCorrectionRecord[],
    query: CorrectionQuery,
    getTokens: (source: string) => ReadonlySet<string>,
): PersonalCorrectionLookup {
    const exact: PersonalCorrectionRecord[] = [];
    const nonExact: PersonalCorrectionRecord[] = [];
    for (let index = 0; index < eligible.length; index += 1) {
        const entry = eligible[index]!;
        if (entry.source === query.source) exact.push(entry);
        else nonExact.push(entry);
    }
    const conflicts = exact.length > 1 && new Set(exact.map(entry => entry.translation)).size > 1 ? exact : [];
    const suggestions: PersonalCorrectionRecord[] = [];
    if (nonExact.length > 0) {
        const queryTokens = getTokens(query.source);
        if (queryTokens.size > 0) {
            const scored: Array<{entry: PersonalCorrectionRecord; score: number}> = [];
            for (let index = 0; index < nonExact.length; index += 1) {
                const entry = nonExact[index]!;
                const score = diceSimilarity(getTokens(entry.source), queryTokens);
                if (score >= SUGGESTION_DICE_THRESHOLD) scored.push({entry, score});
            }
            if (scored.length > 0) {
                scored.sort((a, b) => b.score - a.score || b.entry.revision - a.entry.revision);
                const limit = Math.min(5, scored.length);
                for (let index = 0; index < limit; index += 1) suggestions.push(scored[index]!.entry);
            }
        }
    }
    const selected = conflicts.length ? undefined : exact.find(entry => entry.scope.kind === 'material') || exact[0];
    return {exact: selected, suggestions, conflicts};
}

export function lookupPersonalCorrection(state: PersonalCorrectionState, value: CorrectionQuery): PersonalCorrectionLookup {
    const query = validateCorrectionQuery(value);
    const projectId = state.memberships.find(membership => membership.materialId === query.materialId)?.projectId;
    const eligible = state.entries.filter(entry => entry.sourceLanguage === query.sourceLanguage && entry.targetLanguage === query.targetLanguage
        && entry.context === query.context && (entry.scope.kind === 'material' ? entry.scope.id === query.materialId : entry.scope.id === projectId));
    return resolveEligibleLookup(eligible, query, tokens);
}

interface IndexedCorrectionEntry {
    readonly entry: PersonalCorrectionRecord;
    readonly order: number;
}

function mergeOrderedBuckets(
    left: readonly IndexedCorrectionEntry[],
    right: readonly IndexedCorrectionEntry[],
): PersonalCorrectionRecord[] {
    const merged: PersonalCorrectionRecord[] = [];
    let i = 0;
    let j = 0;
    while (i < left.length && j < right.length) {
        if (left[i]!.order < right[j]!.order) {
            merged.push(left[i]!.entry);
            i += 1;
        } else {
            merged.push(right[j]!.entry);
            j += 1;
        }
    }
    while (i < left.length) {merged.push(left[i]!.entry); i += 1;}
    while (j < right.length) {merged.push(right[j]!.entry); j += 1;}
    return merged;
}

/** 有界批量查询个人校订；每条查询保持与单条 lookup 完全一致的精确匹配、冲突隔离和近似建议语义。 */
export function lookupPersonalCorrectionBatch(state: PersonalCorrectionState, queries: readonly CorrectionQuery[]): PersonalCorrectionLookup[] {
    if (!Array.isArray(queries) || queries.length > PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT) {
        throw new PersonalCorrectionError(`批量校订查询最多支持 ${PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT} 条`);
    }
    const validated = queries.map(validateCorrectionQuery);
    if (state.entries.length === 0) {
        return validated.map(() => ({exact: undefined, suggestions: [], conflicts: []}));
    }
    const projectByMaterial = new Map<string, string>();
    for (let index = 0; index < state.memberships.length; index += 1) {
        const membership = state.memberships[index]!;
        if (!projectByMaterial.has(membership.materialId)) {
            projectByMaterial.set(membership.materialId, membership.projectId);
        }
    }
    const bucketMap = new Map<string, IndexedCorrectionEntry[]>();
    for (let index = 0; index < state.entries.length; index += 1) {
        const entry = state.entries[index]!;
        const key = `${entry.sourceLanguage}\u0000${entry.targetLanguage}\u0000${entry.context}\u0000${entry.scope.kind}\u0000${entry.scope.id}`;
        let bucket = bucketMap.get(key);
        if (!bucket) {
            bucket = [];
            bucketMap.set(key, bucket);
        }
        bucket.push({entry, order: index});
    }
    const tokenCache = new Map<string, ReadonlySet<string>>();
    const getTokens = (source: string): ReadonlySet<string> => {
        let cached = tokenCache.get(source);
        if (!cached) {
            cached = tokens(source);
            tokenCache.set(source, cached);
        }
        return cached;
    };
    return validated.map(query => {
        const prefix = `${query.sourceLanguage}\u0000${query.targetLanguage}\u0000${query.context}\u0000`;
        const materialHits = bucketMap.get(`${prefix}material\u0000${query.materialId}`);
        const projectId = projectByMaterial.get(query.materialId);
        const projectHits = projectId ? bucketMap.get(`${prefix}project\u0000${projectId}`) : undefined;
        if (!materialHits && !projectHits) {
            return {exact: undefined, suggestions: [], conflicts: []};
        }
        const eligible = materialHits && projectHits
            ? mergeOrderedBuckets(materialHits, projectHits)
            : (materialHits ?? projectHits)!.map(item => item.entry);
        return resolveEligibleLookup(eligible, query, getTokens);
    });
}
