/**
 * @file src/core/personal-corrections/matching.ts
 * 文件职责：按明确范围、语言和语境查找个人校订，并生成网页、文档与视频通用的规范材料摘要标识，不让相似句自动替换。
 * 主要内容：提供网页地址、文档内容指纹与视频规范身份的 SHA-256 材料标识构造（统一匹配 /^material-[a-f0-9]{64}$/ 以兼容云同步），从可信页面 URL 推导视频规范身份，执行单条与有界批量精确匹配及可审阅近似候选排序。
 * 模块边界：纯算法只消费传入状态与字符串，不读浏览器、不接触持久存储、也不写入公共翻译缓存。
 */
import {sha256Hex} from '@/src/shared/function/sha256';
import {PersonalCorrectionError, validateCorrectionQuery, type PersonalCorrectionLookup, type PersonalCorrectionState, type CorrectionQuery} from './model';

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

function tokens(value: string): Set<string> {return new Set(value.slice(0, 2000).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);}
function similarity(left: string, b: ReadonlySet<string>): number {
    if (!b.size) return 0;
    const a = tokens(left);
    let overlap = 0; for (const token of a) if (b.has(token)) overlap++;
    return a.size ? 2 * overlap / (a.size + b.size) : 0;
}

export function lookupPersonalCorrection(state: PersonalCorrectionState, value: CorrectionQuery): PersonalCorrectionLookup {
    const query = validateCorrectionQuery(value);
    const projectId = state.memberships.find(membership => membership.materialId === query.materialId)?.projectId;
    const eligible = state.entries.filter(entry => entry.sourceLanguage === query.sourceLanguage && entry.targetLanguage === query.targetLanguage
        && entry.context === query.context && (entry.scope.kind === 'material' ? entry.scope.id === query.materialId : entry.scope.id === projectId));
    const exact = eligible.filter(entry => entry.source === query.source);
    const conflicts = new Set(exact.map(entry => entry.translation)).size > 1 ? exact : [];
    let queryTokens: ReadonlySet<string> | undefined;
    const suggestions = eligible.filter(entry => entry.source !== query.source).map(entry => ({entry, score: similarity(entry.source, queryTokens ??= tokens(query.source))}))
        .filter(candidate => candidate.score >= 0.68).sort((a, b) => b.score - a.score || b.entry.revision - a.entry.revision).slice(0, 5).map(candidate => candidate.entry);
    const selected = conflicts.length ? undefined : exact.find(entry => entry.scope.kind === 'material') || exact[0];
    return {exact: selected, suggestions, conflicts};
}

/** 有界批量查询个人校订；每条查询保持与单条 lookup 完全一致的精确匹配、冲突隔离和近似建议语义。 */
export function lookupPersonalCorrectionBatch(state: PersonalCorrectionState, queries: readonly CorrectionQuery[]): PersonalCorrectionLookup[] {
    if (!Array.isArray(queries) || queries.length > PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT) {
        throw new PersonalCorrectionError(`批量校订查询最多支持 ${PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT} 条`);
    }
    return queries.map(query => lookupPersonalCorrection(state, query));
}
