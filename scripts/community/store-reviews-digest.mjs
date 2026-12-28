#!/usr/bin/env node
/**
 * @file scripts/community/store-reviews-digest.mjs
 * FluentRead 多商店公开评价聚合与周报生成工具（Chrome Web Store / Edge Add-ons / Firefox AMO）。
 * 主要内容：
 * - 从 ecosystem-compatibility.json 与公开商店标识加载扩展 ID，通过可注入的 fetchImpl 拉取三端公开评价；
 * - 对单店限流、封禁、验证码门控或网络异常做平滑降级并记录清晰状态，绝不绕过反爬/验证机制；
 * - 按时间窗口（默认 7 天）过滤评价，计算分商店评分分布、按主题聚类（翻译质量、网站适配、UI/UX、性能、API 配置、故障、好评），并高亮 <=3 星可行动反馈；
 * - 渲染 Markdown 摘要与结构化 JSON，支持写入 $GITHUB_STEP_SUMMARY 以及在 --apply 模式下幂等发布至 GitHub Issue 或 Webhook（默认 --dry-run）。
 * 模块边界：仅依赖 Node.js 内置模块与只读 JSON 配置；所有外部调用均采用无 shell 参数数组或原生 fetch，并脱敏所有令牌与 Webhook URL。
 */
import {spawnSync} from 'node:child_process';
import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '../..');
const DEFAULT_ECOSYSTEM_PATH = path.join(PROJECT_ROOT, 'scripts/release/ecosystem-compatibility.json');
const DEFAULT_EDGE_STORE_ID = 'kakgmllfpjldjhcnkghpplmlbnmcoflp';
const DEFAULT_CHROME_ID = 'djnlaiohfaaifbibleebjggkghlmcpcj';
const DEFAULT_FIREFOX_ID = '{3096bd53-3bda-4556-b076-ebf47442a5c1}';
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/u;

export const SUPPORTED_STORES = ['chrome', 'edge', 'firefox'];

export const THEME_DEFINITIONS = [
    {
        id: 'translation-quality',
        label: 'Translation Quality / 翻译质量',
        pattern: /\b(?:mistranslat\w*|translation\s+quality|inaccurate|accuracy|unnatural|awkward|glossary|terminology|context\s+aware|prompt)\b|翻译质量|翻译不准|翻译错误|机翻|生硬|术语|词库|译文/iu,
    },
    {
        id: 'site-compatibility',
        label: 'Site Compatibility & Subtitles / 网站适配与字幕',
        pattern: /\b(?:layout|overlap|broken\s+page|website|site\s+rule|youtube|twitter|github|reddit|pdf|subtitle|caption|manga|ocr|notranslate|sidebar|untranslated)\b|排版|错乱|重叠|网站适配|站点|漏翻|未翻译|字幕|视频|漫画|文档|兼容/iu,
    },
    {
        id: 'ui-ux',
        label: 'UI / UX / 界面与交互',
        pattern: /\b(?:ui|ux|interface|design|floating\s+ball|popup|shortcut|hotkey|dark\s+mode|theme|font|style|clean|intuitive|settings)\b|界面|悬浮球|弹窗|快捷键|暗色|深色|字体|样式|美观|易用|交互|设置页/iu,
    },
    {
        id: 'performance',
        label: 'Performance & Stability / 性能与稳定性',
        pattern: /\b(?:slow|lag(?:gy|ging)?|memory|ram|cpu|freeze|freezing|hang|crash(?:es|ed|ing)?|heavy|fast|lightweight|responsive)\b|卡顿|太慢|很慢|内存|占用|崩溃|闪退|卡死|流畅|速度/iu,
    },
    {
        id: 'api-config',
        label: 'API Key & Provider Config / 接口与配置',
        pattern: /\b(?:api\s*key|token|openai|deepl|gemini|claude|deepseek|ollama|lm\s*studio|quota|429|rate\s*limit|proxy|endpoint|config(?:uration)?|sync|webdav)\b|密钥|接口|配置|额度|限流|代理|同步|模型|免费引擎/iu,
    },
    {
        id: 'bugs',
        label: 'Bugs & Errors / 故障与报错',
        pattern: /\b(?:bug|error|exception|fail(?:ed|s|ing)?|broken|not\s+working|doesn't\s+work|does\s+not\s+work|stopped\s+working|unable\s+to|blank)\b|报错|失败|无法|不能|失效|异常|打不开|无反应|出问题/iu,
    },
    {
        id: 'praise',
        label: 'Praise / 好评与推荐',
        pattern: /\b(?:love|great|awesome|amazing|excellent|best|helpful|useful|thank(?:s|\s+you)|recommend|wonderful|fantastic|open[\s-]source|free)\b|好用|非常好|很棒|感谢|推荐|优秀|神器|免费|开源|良心|支持作者/iu,
    },
];

/** 脱敏日志与报错中的令牌、密钥与 Webhook 地址。 */
export function redactSecrets(input) {
    if (typeof input !== 'string') return '';
    return input
        .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu, '[REDACTED_GH_TOKEN]')
        .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, '[REDACTED_GH_PAT]')
        .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/gu, '[REDACTED_API_KEY]')
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, '$1[REDACTED_TOKEN]')
        .replace(/(https?:\/\/[^\s/]+\/(?:services|api\/webhooks|webhook|open-apis\/bot\/v2\/hook|cgi-bin\/webhook)\/)[^\s"'`<>]+/giu, '$1[REDACTED_WEBHOOK]')
        .replace(/((?:token|key|secret|webhook)\s*[:=]\s*)([^\s,'"`;]+)/giu, '$1[REDACTED]');
}

/** 从 ecosystem-compatibility.json 与环境变量加载商店标识。 */
export function loadStoreConfig({ecosystemPath = DEFAULT_ECOSYSTEM_PATH, env = process.env} = {}) {
    let chromeId = DEFAULT_CHROME_ID;
    let firefoxId = DEFAULT_FIREFOX_ID;
    let edgeId = DEFAULT_EDGE_STORE_ID;

    if (ecosystemPath && existsSync(ecosystemPath)) {
        try {
            const parsed = JSON.parse(readFileSync(ecosystemPath, 'utf8'));
            if (typeof parsed?.targets?.chrome?.identity === 'string' && parsed.targets.chrome.identity.trim()) {
                chromeId = parsed.targets.chrome.identity.trim();
            }
            if (typeof parsed?.targets?.firefox?.identity === 'string' && parsed.targets.firefox.identity.trim()) {
                firefoxId = parsed.targets.firefox.identity.trim();
            }
            const declaredEdge = parsed?.targets?.edge?.identity;
            if (typeof declaredEdge === 'string' && declaredEdge.trim() && declaredEdge !== 'edge-store-managed') {
                edgeId = declaredEdge.trim();
            }
        } catch {
            // 退回默认已知商店 ID
        }
    }

    if (env.CHROME_EXTENSION_ID?.trim()) chromeId = env.CHROME_EXTENSION_ID.trim();
    if (env.EDGE_STORE_ID?.trim()) edgeId = env.EDGE_STORE_ID.trim();
    if (env.FIREFOX_EXTENSION_ID?.trim()) firefoxId = env.FIREFOX_EXTENSION_ID.trim();

    return {
        chrome: {
            id: chromeId,
            name: 'Chrome Web Store',
            storeUrl: `https://chromewebstore.google.com/detail/${encodeURIComponent(chromeId)}/reviews`,
            customEndpoint: env.CHROME_REVIEWS_ENDPOINT?.trim() || null,
        },
        edge: {
            id: edgeId,
            name: 'Microsoft Edge Add-ons',
            storeUrl: `https://microsoftedge.microsoft.com/addons/detail/${encodeURIComponent(edgeId)}`,
            customEndpoint: env.EDGE_REVIEWS_ENDPOINT?.trim() || null,
        },
        firefox: {
            id: firefoxId,
            name: 'Firefox Add-ons (AMO)',
            storeUrl: `https://addons.mozilla.org/en-US/firefox/addon/${encodeURIComponent(firefoxId)}/reviews/`,
        },
    };
}

function clampRating(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return null;
    const rounded = Math.round(num);
    if (rounded < 1 || rounded > 5) return null;
    return rounded;
}

function normalizeIsoDate(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    return date.toISOString();
}

function sanitizeText(value, maxLength = 2000) {
    if (typeof value !== 'string') return '';
    return value
        .replace(/<[^>]+>/gu, ' ')
        .replace(/\r\n?/gu, '\n')
        .replace(/[ \t]+\n/gu, '\n')
        .replace(/\n{3,}/gu, '\n\n')
        .trim()
        .slice(0, maxLength);
}

function normalizeReview(store, raw, storeUrl) {
    if (!raw || typeof raw !== 'object') return null;
    const rating = clampRating(raw.rating ?? raw.score ?? raw.reviewRating?.ratingValue ?? raw.stars);
    if (rating === null) return null;
    const createdAt = normalizeIsoDate(
        raw.createdAt ?? raw.created ?? raw.createdDate ?? raw.lastUpdated ?? raw.datePublished ?? raw.updatedAt ?? raw.timestamp,
    );
    const title = sanitizeText(raw.title ?? raw.reviewTitle ?? '', 200);
    const body = sanitizeText(raw.body ?? raw.reviewText ?? raw.reviewBody ?? raw.text ?? raw.comment ?? '', 2000);
    const author = sanitizeText(
        typeof raw.author === 'string'
            ? raw.author
            : (raw.author?.name ?? raw.user?.name ?? raw.reviewerName ?? raw.userName ?? 'Anonymous'),
        80,
    ) || 'Anonymous';
    const version = sanitizeText(
        typeof raw.version === 'string'
            ? raw.version
            : (raw.version?.version ?? raw.addonVersion ?? raw.extensionVersion ?? ''),
        40,
    ) || null;
    const id = String(raw.id ?? raw.reviewId ?? `${store}-${createdAt ?? 'na'}-${author}-${rating}`);

    return {
        store,
        id,
        rating,
        title,
        body,
        author,
        version,
        createdAt,
        url: typeof raw.url === 'string' && /^https?:\/\//iu.test(raw.url) ? raw.url : storeUrl,
    };
}

function createFetchSignal(timeoutMs) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' && timeoutMs > 0) {
        return AbortSignal.timeout(timeoutMs);
    }
    return undefined;
}

function classifyHttpFailure(status) {
    if (status === 429) return 'rate-limited';
    if (status === 401 || status === 403) return 'blocked';
    return 'degraded';
}

function detectAntiBotHtml(bodyText) {
    return /captcha|recaptcha|hcaptcha|turnstile|verify\s+you\s+are\s+human|unusual\s+traffic|access\s+denied/iu.test(bodyText);
}

/** 拉取 Firefox AMO 公开评分与评论（API v5）。 */
export async function fetchFirefoxAmoReviews(config, {
    fetchImpl = globalThis.fetch,
    cutoffDate = null,
    maxPages = 5,
    timeoutMs = 8000,
} = {}) {
    if (typeof fetchImpl !== 'function') {
        return {store: 'firefox', name: config.name, storeUrl: config.storeUrl, status: 'degraded', error: 'fetch unavailable', reviews: []};
    }

    const reviews = [];
    let nextUrl = `https://addons.mozilla.org/api/v5/ratings/rating/?addon=${encodeURIComponent(config.id)}&page_size=50`;
    let pagesFetched = 0;

    try {
        while (nextUrl && pagesFetched < maxPages) {
            const response = await fetchImpl(nextUrl, {
                headers: {
                    Accept: 'application/json',
                    'User-Agent': 'FluentRead-Store-Reviews-Digest/1.0',
                },
                signal: createFetchSignal(timeoutMs),
            });
            if (!response.ok) {
                return {
                    store: 'firefox',
                    name: config.name,
                    storeUrl: config.storeUrl,
                    status: classifyHttpFailure(response.status),
                    httpStatus: response.status,
                    error: `AMO API returned HTTP ${response.status}`,
                    reviews,
                };
            }
            const payload = await response.json();
            const items = Array.isArray(payload?.results) ? payload.results : [];
            let reachedOlderThanCutoff = false;

            for (const item of items) {
                const normalized = normalizeReview('firefox', {
                    id: item.id,
                    score: item.score,
                    body: item.body ?? '',
                    created: item.created,
                    user: item.user,
                    version: item.version,
                    url: config.storeUrl,
                }, config.storeUrl);
                if (!normalized) continue;
                reviews.push(normalized);
                if (cutoffDate && normalized.createdAt && new Date(normalized.createdAt) < cutoffDate) {
                    reachedOlderThanCutoff = true;
                }
            }

            pagesFetched += 1;
            if (reachedOlderThanCutoff || !payload?.next || typeof payload.next !== 'string') {
                break;
            }
            nextUrl = payload.next;
        }

        return {
            store: 'firefox',
            name: config.name,
            storeUrl: config.storeUrl,
            status: 'ok',
            httpStatus: 200,
            error: null,
            reviews,
        };
    } catch (error) {
        return {
            store: 'firefox',
            name: config.name,
            storeUrl: config.storeUrl,
            status: 'degraded',
            error: redactSecrets(error instanceof Error ? error.message : String(error)),
            reviews,
        };
    }
}

async function fetchEdgeStoreMetadata(edgeId, {fetchImpl, timeoutMs}) {
    const detailsUrl = `https://microsoftedge.microsoft.com/addons/getproductdetailsbycrxid/${encodeURIComponent(edgeId)}`;
    try {
        const response = await fetchImpl(detailsUrl, {
            headers: {
                Accept: 'application/json',
                'User-Agent': 'FluentRead-Store-Reviews-Digest/1.0',
            },
            signal: createFetchSignal(timeoutMs),
        });
        if (!response.ok) return null;
        const contentType = response.headers?.get?.('content-type') ?? '';
        const text = await response.text();
        const trimmed = text.trim();
        if (!contentType.includes('application/json') && !trimmed.startsWith('{')) return null;
        const payload = JSON.parse(trimmed);
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
        return {
            version: typeof payload.version === 'string' ? payload.version : null,
            averageRating: typeof payload.averageRating === 'number' && Number.isFinite(payload.averageRating)
                ? Number(payload.averageRating.toFixed(2))
                : null,
            ratingCount: typeof payload.ratingCount === 'number' && Number.isFinite(payload.ratingCount)
                ? payload.ratingCount
                : null,
            activeInstallCount: typeof payload.activeInstallCount === 'number' && Number.isFinite(payload.activeInstallCount)
                ? payload.activeInstallCount
                : null,
        };
    } catch {
        return null;
    }
}

/** 拉取 Microsoft Edge Add-ons 公开评价列表（支持自定义 JSON Feed；无公开评论接口时平滑降级并附带公开聚合评分）。 */
export async function fetchEdgeAddonsReviews(config, {
    fetchImpl = globalThis.fetch,
    timeoutMs = 8000,
} = {}) {
    if (typeof fetchImpl !== 'function') {
        return {store: 'edge', name: config.name, storeUrl: config.storeUrl, status: 'degraded', error: 'fetch unavailable', reviews: []};
    }

    const endpoint = config.customEndpoint || `https://microsoftedge.microsoft.com/addons/getproductreviews/v2/${encodeURIComponent(config.id)}?top=50&skip=0&sortBy=mostRecent`;
    const isCustomFeed = Boolean(config.customEndpoint);
    try {
        const response = await fetchImpl(endpoint, {
            headers: {
                Accept: 'application/json',
                'User-Agent': 'FluentRead-Store-Reviews-Digest/1.0',
            },
            signal: createFetchSignal(timeoutMs),
        });
        if (!response.ok) {
            return {
                store: 'edge',
                name: config.name,
                storeUrl: config.storeUrl,
                status: classifyHttpFailure(response.status),
                httpStatus: response.status,
                error: `Edge Add-ons API returned HTTP ${response.status}`,
                reviews: [],
            };
        }
        const contentType = response.headers?.get?.('content-type') ?? '';
        const text = await response.text();
        if (detectAntiBotHtml(text)) {
            return {
                store: 'edge',
                name: config.name,
                storeUrl: config.storeUrl,
                status: 'blocked',
                httpStatus: response.status,
                error: 'Edge Add-ons endpoint returned an anti-bot or access challenge page',
                reviews: [],
            };
        }
        const trimmed = text.trim();
        if (!contentType.includes('application/json') && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
            const metadata = isCustomFeed
                ? null
                : await fetchEdgeStoreMetadata(config.id, {fetchImpl, timeoutMs});
            const metaParts = [];
            if (metadata?.version) metaParts.push(`v${metadata.version}`);
            if (metadata?.averageRating !== null && metadata?.averageRating !== undefined) {
                metaParts.push(`avg ${metadata.averageRating}★${metadata.ratingCount !== null ? ` (${metadata.ratingCount} ratings)` : ''}`);
            }
            if (metadata?.activeInstallCount !== null && metadata?.activeInstallCount !== undefined) {
                metaParts.push(`${metadata.activeInstallCount} installs`);
            }
            const metaSuffix = metaParts.length > 0 ? ` [live catalog: ${metaParts.join(', ')}]` : '';
            return {
                store: 'edge',
                name: config.name,
                storeUrl: config.storeUrl,
                status: 'degraded',
                httpStatus: response.status,
                error: isCustomFeed
                    ? 'EDGE_REVIEWS_ENDPOINT did not return JSON'
                    : `Edge Add-ons does not expose a public individual reviews JSON API (endpoint returned HTML)${metaSuffix} — configure EDGE_REVIEWS_ENDPOINT or review in Partner Center`,
                reviews: [],
                ...(metadata ? {metadata} : {}),
            };
        }
        const payload = JSON.parse(trimmed);
        const items = Array.isArray(payload)
            ? payload
            : (payload?.reviews ?? payload?.Reviews ?? payload?.value ?? payload?.results ?? []);
        const reviews = [];
        if (Array.isArray(items)) {
            for (const item of items) {
                const normalized = normalizeReview('edge', item, config.storeUrl);
                if (normalized) reviews.push(normalized);
            }
        }
        return {
            store: 'edge',
            name: config.name,
            storeUrl: config.storeUrl,
            status: 'ok',
            httpStatus: 200,
            error: null,
            reviews,
        };
    } catch (error) {
        return {
            store: 'edge',
            name: config.name,
            storeUrl: config.storeUrl,
            status: 'degraded',
            error: redactSecrets(error instanceof Error ? error.message : String(error)),
            reviews: [],
        };
    }
}

function extractChromeJsonLdReviews(html, storeUrl) {
    const reviews = [];
    for (const match of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/giu)) {
        try {
            const parsed = JSON.parse(match[1]);
            const candidates = Array.isArray(parsed) ? parsed : [parsed];
            for (const entry of candidates) {
                const nested = Array.isArray(entry?.review)
                    ? entry.review
                    : (entry?.['@type'] === 'Review' ? [entry] : []);
                for (const item of nested) {
                    const normalized = normalizeReview('chrome', item, storeUrl);
                    if (normalized) reviews.push(normalized);
                }
            }
        } catch {
            // 忽略单个无法解析的 LD+JSON 块
        }
    }
    return reviews;
}

/** 拉取 Chrome Web Store 公开评价（支持自定义 JSON Feed 端点与公开页面平滑降级）。 */
export async function fetchChromeWebStoreReviews(config, {
    fetchImpl = globalThis.fetch,
    timeoutMs = 8000,
} = {}) {
    if (typeof fetchImpl !== 'function') {
        return {store: 'chrome', name: config.name, storeUrl: config.storeUrl, status: 'degraded', error: 'fetch unavailable', reviews: []};
    }

    const endpoint = config.customEndpoint || config.storeUrl;
    const isCustomFeed = Boolean(config.customEndpoint);

    try {
        const response = await fetchImpl(endpoint, {
            headers: {
                Accept: isCustomFeed ? 'application/json' : 'application/json, text/html;q=0.9',
                'User-Agent': 'FluentRead-Store-Reviews-Digest/1.0',
            },
            signal: createFetchSignal(timeoutMs),
        });
        if (!response.ok) {
            return {
                store: 'chrome',
                name: config.name,
                storeUrl: config.storeUrl,
                status: classifyHttpFailure(response.status),
                httpStatus: response.status,
                error: `Chrome Web Store endpoint returned HTTP ${response.status}`,
                reviews: [],
            };
        }

        const contentType = response.headers?.get?.('content-type') ?? '';
        const text = await response.text();
        if (detectAntiBotHtml(text)) {
            return {
                store: 'chrome',
                name: config.name,
                storeUrl: config.storeUrl,
                status: 'blocked',
                httpStatus: response.status,
                error: 'Chrome Web Store returned an anti-bot/verification gate; manual review check required',
                reviews: [],
            };
        }

        const trimmed = text.trim();
        if (contentType.includes('application/json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
            const payload = JSON.parse(trimmed);
            const items = Array.isArray(payload) ? payload : (payload?.reviews ?? payload?.results ?? payload?.items ?? []);
            const reviews = [];
            if (Array.isArray(items)) {
                for (const item of items) {
                    const normalized = normalizeReview('chrome', item, config.storeUrl);
                    if (normalized) reviews.push(normalized);
                }
            }
            return {
                store: 'chrome',
                name: config.name,
                storeUrl: config.storeUrl,
                status: 'ok',
                httpStatus: 200,
                error: null,
                reviews,
            };
        }

        const extracted = extractChromeJsonLdReviews(text, config.storeUrl);
        if (extracted.length > 0) {
            return {
                store: 'chrome',
                name: config.name,
                storeUrl: config.storeUrl,
                status: 'ok',
                httpStatus: 200,
                error: null,
                reviews: extracted,
            };
        }

        return {
            store: 'chrome',
            name: config.name,
            storeUrl: config.storeUrl,
            status: 'degraded',
            httpStatus: response.status,
            error: 'Chrome Web Store public HTML did not expose structured reviews (configure CHROME_REVIEWS_ENDPOINT or review directly in store console)',
            reviews: [],
        };
    } catch (error) {
        return {
            store: 'chrome',
            name: config.name,
            storeUrl: config.storeUrl,
            status: 'degraded',
            error: redactSecrets(error instanceof Error ? error.message : String(error)),
            reviews: [],
        };
    }
}

/** 为单条评价匹配主题标签。 */
export function classifyReviewThemes(review) {
    const text = `${review?.title ?? ''}\n${review?.body ?? ''}`.trim();
    const matched = [];
    for (const theme of THEME_DEFINITIONS) {
        if (theme.id === 'praise' && review.rating < 4) continue;
        if (theme.pattern.test(text)) {
            matched.push(theme.id);
        }
    }
    if (matched.length === 0) {
        matched.push(review.rating >= 4 ? 'praise' : 'other');
    }
    return matched;
}

function emptyDistribution() {
    return {1: 0, 2: 0, 3: 0, 4: 0, 5: 0};
}

function computeStats(reviews) {
    const distribution = emptyDistribution();
    let sum = 0;
    for (const review of reviews) {
        distribution[review.rating] = (distribution[review.rating] ?? 0) + 1;
        sum += review.rating;
    }
    return {
        count: reviews.length,
        averageRating: reviews.length > 0 ? Number((sum / reviews.length).toFixed(2)) : null,
        distribution,
    };
}

/** 计算 ISO 周期标识（YYYY-Www），用于每周 Issue 幂等更新。 */
export function getIsoWeekKey(dateInput = new Date()) {
    const date = new Date(Date.UTC(dateInput.getUTCFullYear(), dateInput.getUTCMonth(), dateInput.getUTCDate()));
    const dayNum = date.getUTCDay() || 7;
    date.setUTCDate(date.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
    const weekNumber = Math.ceil((((date - yearStart) / 86_400_000) + 1) / 7);
    return `${date.getUTCFullYear()}-W${String(weekNumber).padStart(2, '0')}`;
}

/** 按窗口过滤评价、计算分店与全局指标、主题聚类并提取 <=3★ 可行动反馈。 */
export function buildReviewsDigest(storeResults, {days = 7, now = new Date()} = {}) {
    const windowDays = Math.max(1, Number(days) || 7);
    const nowDate = now instanceof Date ? now : new Date(now);
    const cutoffMs = nowDate.getTime() - (windowDays * 24 * 60 * 60 * 1000);
    const cutoffIso = new Date(cutoffMs).toISOString();
    const weekKey = getIsoWeekKey(nowDate);
    const marker = `<!-- fluentread-store-reviews-digest:${weekKey} -->`;

    const storesSummary = [];
    const inWindowReviews = [];

    for (const result of storeResults) {
        const fetched = Array.isArray(result.reviews) ? result.reviews : [];
        const filtered = fetched.filter((review) => {
            if (!review.createdAt) return true;
            const ts = Date.parse(review.createdAt);
            return Number.isNaN(ts) || (ts >= cutoffMs && ts <= nowDate.getTime() + 60_000);
        });

        const enriched = filtered.map((review) => ({
            ...review,
            themes: classifyReviewThemes(review),
        }));
        inWindowReviews.push(...enriched);

        const stats = computeStats(enriched);
        storesSummary.push({
            store: result.store,
            name: result.name,
            storeUrl: result.storeUrl,
            status: result.status,
            httpStatus: result.httpStatus ?? null,
            error: result.error ?? null,
            fetchedCount: fetched.length,
            inWindowCount: stats.count,
            averageRating: stats.averageRating,
            distribution: stats.distribution,
        });
    }

    const overall = computeStats(inWindowReviews);

    const themeMap = new Map();
    for (const def of THEME_DEFINITIONS) {
        themeMap.set(def.id, {id: def.id, label: def.label, count: 0, lowRatingCount: 0, sampleIds: []});
    }
    themeMap.set('other', {id: 'other', label: 'Other / 其他', count: 0, lowRatingCount: 0, sampleIds: []});

    for (const review of inWindowReviews) {
        for (const themeId of review.themes) {
            const bucket = themeMap.get(themeId);
            if (!bucket) continue;
            bucket.count += 1;
            if (review.rating <= 3) bucket.lowRatingCount += 1;
            if (bucket.sampleIds.length < 3) bucket.sampleIds.push(review.id);
        }
    }

    const themes = [...themeMap.values()]
        .filter((bucket) => bucket.count > 0)
        .sort((left, right) => right.lowRatingCount - left.lowRatingCount || right.count - left.count);

    const actionableComplaints = inWindowReviews
        .filter((review) => review.rating <= 3)
        .sort((left, right) => left.rating - right.rating || String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')));

    const positiveHighlights = inWindowReviews
        .filter((review) => review.rating >= 4 && (review.body.length > 0 || review.title.length > 0))
        .sort((left, right) => right.rating - left.rating || String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')))
        .slice(0, 5);

    return {
        schemaVersion: 1,
        generatedAt: nowDate.toISOString(),
        weekKey,
        marker,
        window: {
            days: windowDays,
            since: cutoffIso,
            until: nowDate.toISOString(),
        },
        overall: {
            ...overall,
            actionableCount: actionableComplaints.length,
            healthyStores: storesSummary.filter((s) => s.status === 'ok').length,
            totalStores: storesSummary.length,
        },
        stores: storesSummary,
        themes,
        actionableComplaints,
        positiveHighlights,
        reviews: inWindowReviews,
    };
}

function escapeMdCell(value) {
    return String(value ?? '').replace(/\|/gu, '\\|').replace(/\n/gu, ' ');
}

function formatStars(rating) {
    return `${'★'.repeat(rating)}${'☆'.repeat(5 - rating)} (${rating}/5)`;
}

/** 将聚合结果渲染为 GitHub Flavored Markdown 摘要。 */
export function renderMarkdownDigest(digest) {
    const lines = [
        digest.marker,
        `# FluentRead Multi-Store Reviews Digest (${digest.weekKey})`,
        '',
        `- **Window**: Last ${digest.window.days} day(s) (\`${digest.window.since.slice(0, 10)}\` → \`${digest.window.until.slice(0, 10)}\`)`,
        `- **Reviews in window**: ${digest.overall.count} (Avg: ${digest.overall.averageRating ?? 'N/A'})`,
        `- **Actionable complaints (<= 3★)**: ${digest.overall.actionableCount}`,
        `- **Store fetch health**: ${digest.overall.healthyStores}/${digest.overall.totalStores} ok`,
        '',
        '## Per-Store Breakdown',
        '',
        '| Store | Status | Reviews | Avg | 5★ | 4★ | 3★ | 2★ | 1★ |',
        '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ];

    for (const store of digest.stores) {
        lines.push(
            `| [${escapeMdCell(store.name)}](${store.storeUrl}) | \`${store.status}\` | ${store.inWindowCount} | ${store.averageRating ?? '—'} | ${store.distribution[5]} | ${store.distribution[4]} | ${store.distribution[3]} | ${store.distribution[2]} | ${store.distribution[1]} |`,
        );
    }

    const degradedStores = digest.stores.filter((store) => store.status !== 'ok');
    if (degradedStores.length > 0) {
        lines.push('', '### Store Fetch Status Notes', '');
        for (const store of degradedStores) {
            lines.push(`- **${store.name}** (\`${store.status}\`): ${store.error ?? 'Unavailable'} — [Open store reviews](${store.storeUrl})`);
        }
    }

    lines.push('', '## Theme Clusters', '');
    if (digest.themes.length === 0) {
        lines.push('_No reviews in the selected window._');
    } else {
        lines.push('| Theme | Total | <= 3★ |', '| --- | ---: | ---: |');
        for (const theme of digest.themes) {
            lines.push(`| ${escapeMdCell(theme.label)} | ${theme.count} | ${theme.lowRatingCount} |`);
        }
    }

    lines.push('', '## Actionable Complaints (<= 3★)', '');
    if (digest.actionableComplaints.length === 0) {
        lines.push('_No <= 3★ reviews in this window._');
    } else {
        for (const item of digest.actionableComplaints) {
            const datePart = item.createdAt ? item.createdAt.slice(0, 10) : 'unknown-date';
            const versionPart = item.version ? ` · v${item.version}` : '';
            const themePart = item.themes.map((t) => `\`${t}\``).join(' ');
            const heading = item.title ? ` — **${item.title}**` : '';
            lines.push(`- **[${item.store.toUpperCase()}] ${formatStars(item.rating)}** (${datePart}${versionPart}, by \`${item.author}\`) ${themePart}${heading}`);
            if (item.body) {
                lines.push(`  > ${item.body.replace(/\n/gu, '\n  > ')}`);
            }
        }
    }

    if (digest.positiveHighlights.length > 0) {
        lines.push('', '## Recent Positive Highlights (>= 4★)', '');
        for (const item of digest.positiveHighlights) {
            const datePart = item.createdAt ? item.createdAt.slice(0, 10) : 'unknown-date';
            const excerpt = (item.title ? `${item.title}: ` : '') + item.body;
            lines.push(`- **[${item.store.toUpperCase()}] ${formatStars(item.rating)}** (${datePart}, \`${item.author}\`): ${excerpt.slice(0, 220)}`);
        }
    }

    lines.push('');
    return lines.join('\n');
}

/** 并发拉取所选商店评价并生成完整 Digest。 */
export async function collectStoreReviewsDigest({
    days = 7,
    stores = SUPPORTED_STORES,
    now = new Date(),
    ecosystemPath = DEFAULT_ECOSYSTEM_PATH,
    env = process.env,
    fetchImpl = globalThis.fetch,
    timeoutMs = 8000,
    fixtureReviewsByStore = null,
} = {}) {
    const config = loadStoreConfig({ecosystemPath, env});
    const nowDate = now instanceof Date ? now : new Date(now);
    const cutoffDate = new Date(nowDate.getTime() - (Math.max(1, Number(days) || 7) * 24 * 60 * 60 * 1000));
    const selectedStores = stores.filter((s) => SUPPORTED_STORES.includes(s));

    const results = [];
    for (const store of selectedStores) {
        if (fixtureReviewsByStore && Object.prototype.hasOwnProperty.call(fixtureReviewsByStore, store)) {
            const rawList = Array.isArray(fixtureReviewsByStore[store]) ? fixtureReviewsByStore[store] : [];
            const normalized = rawList
                .map((item) => normalizeReview(store, item, config[store].storeUrl))
                .filter(Boolean);
            results.push({
                store,
                name: config[store].name,
                storeUrl: config[store].storeUrl,
                status: 'ok',
                httpStatus: 200,
                error: null,
                reviews: normalized,
            });
            continue;
        }
        if (store === 'firefox') {
            results.push(await fetchFirefoxAmoReviews(config.firefox, {fetchImpl, cutoffDate, timeoutMs}));
        } else if (store === 'edge') {
            results.push(await fetchEdgeAddonsReviews(config.edge, {fetchImpl, timeoutMs}));
        } else if (store === 'chrome') {
            results.push(await fetchChromeWebStoreReviews(config.chrome, {fetchImpl, timeoutMs}));
        }
    }

    const digest = buildReviewsDigest(results, {days, now: nowDate});
    const markdown = renderMarkdownDigest(digest);
    return {digest, markdown};
}

function executeGh(args, {env = process.env, input = undefined} = {}) {
    return spawnSync('gh', args, {
        env: {...env, GH_PROMPT_DISABLED: '1'},
        input,
        encoding: 'utf8',
        shell: false,
        timeout: 60_000,
        maxBuffer: 8 * 1024 * 1024,
    });
}

async function callGitHub(method, apiPath, {env = process.env, body = undefined, fetchImpl = globalThis.fetch, runGh = executeGh} = {}) {
    const token = env.GITHUB_TOKEN || env.GH_TOKEN || '';
    if (token && typeof fetchImpl === 'function') {
        const headers = {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token}`,
            'User-Agent': 'FluentRead-Store-Reviews-Digest/1.0',
            'X-GitHub-Api-Version': '2022-11-28',
        };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const response = await fetchImpl(`https://api.github.com${apiPath}`, {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await response.text();
        if (!response.ok) {
            throw new Error(redactSecrets(`GitHub API ${method} ${apiPath} failed (${response.status}): ${text.slice(0, 300)}`));
        }
        return text ? JSON.parse(text) : null;
    }

    const args = ['api', '--method', method, apiPath];
    let input;
    if (body !== undefined) {
        args.push('--input', '-');
        input = JSON.stringify(body);
    }
    const result = runGh(args, {env, input});
    if (!result || result.error || result.status !== 0) {
        throw new Error(redactSecrets(`gh api ${method} ${apiPath} failed: ${String(result?.stderr ?? result?.error?.message ?? 'unknown')}`));
    }
    const stdout = String(result.stdout ?? '').trim();
    return stdout ? JSON.parse(stdout) : null;
}

/** 发布周报到 GitHub Issue（按 ISO 周幂等创建/更新）及/或 Webhook（默认干跑）。 */
export async function publishDigest(digest, markdown, {
    publishIssue = false,
    webhookUrl = null,
    repo = null,
    dryRun = true,
    env = process.env,
    fetchImpl = globalThis.fetch,
    runGh = executeGh,
} = {}) {
    const actions = {
        mode: dryRun ? 'dry-run' : 'apply',
        issue: {requested: Boolean(publishIssue), action: 'skipped', issueNumber: null},
        webhook: {requested: Boolean(webhookUrl), action: 'skipped'},
    };

    if (publishIssue) {
        if (dryRun) {
            actions.issue.action = 'dry-run';
        } else {
            const validRepo = repo ?? env.GITHUB_REPOSITORY;
            if (typeof validRepo !== 'string' || !REPO_PATTERN.test(validRepo)) {
                throw new Error('Valid owner/repo is required for --publish-issue');
            }
            const title = `Weekly Store Reviews Digest (${digest.weekKey})`;
            const existingIssues = await callGitHub(
                'GET',
                `/repos/${validRepo}/issues?state=open&per_page=50&sort=updated&direction=desc`,
                {env, fetchImpl, runGh},
            );
            const match = (Array.isArray(existingIssues) ? existingIssues : []).find(
                (issue) => !issue.pull_request && typeof issue.body === 'string' && issue.body.includes(digest.marker),
            );
            if (match) {
                await callGitHub('PATCH', `/repos/${validRepo}/issues/${match.number}`, {
                    env,
                    body: {title, body: markdown},
                    fetchImpl,
                    runGh,
                });
                actions.issue = {requested: true, action: 'updated', issueNumber: match.number};
            } else {
                const created = await callGitHub('POST', `/repos/${validRepo}/issues`, {
                    env,
                    body: {title, body: markdown, labels: ['store-reviews']},
                    fetchImpl,
                    runGh,
                });
                actions.issue = {requested: true, action: 'created', issueNumber: created?.number ?? null};
            }
        }
    }

    if (webhookUrl) {
        let parsedUrl;
        try {
            parsedUrl = new URL(webhookUrl);
        } catch {
            throw new Error('Invalid --webhook-url');
        }
        if (parsedUrl.protocol !== 'https:') {
            throw new Error('Webhook URL must use https://');
        }
        if (dryRun) {
            actions.webhook.action = 'dry-run';
        } else {
            const response = await fetchImpl(parsedUrl.toString(), {
                method: 'POST',
                headers: {'Content-Type': 'application/json', 'User-Agent': 'FluentRead-Store-Reviews-Digest/1.0'},
                body: JSON.stringify({
                    weekKey: digest.weekKey,
                    overall: digest.overall,
                    stores: digest.stores,
                    themes: digest.themes,
                    actionableCount: digest.actionableComplaints.length,
                    markdown,
                }),
            });
            if (!response.ok) {
                throw new Error(redactSecrets(`Webhook POST failed with HTTP ${response.status} for ${webhookUrl}`));
            }
            actions.webhook.action = 'posted';
        }
    }

    return actions;
}

export function formatHelpText() {
    return [
        'Usage: node scripts/community/store-reviews-digest.mjs [options]',
        '',
        'Options:',
        '  --days <number>         Lookback window in days (default: 7)',
        '  --stores <list>         Comma-separated stores: chrome,edge,firefox (default: all)',
        '  --fixtures-json <path>  Optional local JSON map of {chrome,edge,firefox} reviews for offline runs',
        '  --out-md <path>         Write Markdown digest to file',
        '  --out-json <path>       Write JSON summary to file',
        '  --step-summary          Append Markdown digest to $GITHUB_STEP_SUMMARY if set',
        '  --publish-issue         Create/update weekly digest GitHub Issue (requires --apply)',
        '  --webhook-url <url>     POST digest JSON to HTTPS webhook (requires --apply)',
        '  --repo <owner/repo>     GitHub repository for --publish-issue (default: $GITHUB_REPOSITORY)',
        '  --timeout-ms <number>   Per-request fetch timeout in milliseconds (default: 8000)',
        '  --apply                 Execute publishing side effects (default: dry-run)',
        '  --dry-run               Do not publish externally (default)',
        '  --json                  Print JSON digest to stdout',
        '  --help                  Show this help message',
    ].join('\n');
}

export function parseCliArgs(argv) {
    const options = {
        days: 7,
        stores: [...SUPPORTED_STORES],
        fixturesJson: null,
        outMd: null,
        outJson: null,
        stepSummary: false,
        publishIssue: false,
        webhookUrl: null,
        repo: null,
        timeoutMs: 8000,
        apply: false,
        dryRun: true,
        json: false,
        help: false,
    };

    const readValue = (flag, index) => {
        const value = argv[index + 1];
        if (value === undefined || value.startsWith('--')) {
            throw new Error(`Option ${flag} requires a value`);
        }
        return value;
    };

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--') continue;
        if (arg === '--help' || arg === '-h') {
            options.help = true;
            return options;
        }
        if (arg === '--apply') {
            options.apply = true;
            options.dryRun = false;
            continue;
        }
        if (arg === '--dry-run') {
            options.apply = false;
            options.dryRun = true;
            continue;
        }
        if (arg === '--json') {
            options.json = true;
            continue;
        }
        if (arg === '--step-summary') {
            options.stepSummary = true;
            continue;
        }
        if (arg === '--publish-issue') {
            options.publishIssue = true;
            continue;
        }
        if (arg === '--days') {
            const raw = Number(readValue(arg, index));
            if (!Number.isInteger(raw) || raw < 1 || raw > 365) {
                throw new Error('--days must be an integer between 1 and 365');
            }
            options.days = raw;
            index += 1;
            continue;
        }
        if (arg === '--stores') {
            const rawList = readValue(arg, index).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
            const invalid = rawList.filter((s) => !SUPPORTED_STORES.includes(s));
            if (rawList.length === 0 || invalid.length > 0) {
                throw new Error(`Invalid --stores value: ${invalid.join(', ') || '(empty)'}`);
            }
            options.stores = [...new Set(rawList)];
            index += 1;
            continue;
        }
        if (arg === '--fixtures-json') {
            options.fixturesJson = path.resolve(readValue(arg, index));
            index += 1;
            continue;
        }
        if (arg === '--out-md') {
            options.outMd = path.resolve(readValue(arg, index));
            index += 1;
            continue;
        }
        if (arg === '--out-json') {
            options.outJson = path.resolve(readValue(arg, index));
            index += 1;
            continue;
        }
        if (arg === '--webhook-url') {
            options.webhookUrl = readValue(arg, index);
            index += 1;
            continue;
        }
        if (arg === '--repo') {
            options.repo = readValue(arg, index);
            index += 1;
            continue;
        }
        if (arg === '--timeout-ms') {
            const raw = Number(readValue(arg, index));
            if (!Number.isInteger(raw) || raw < 100 || raw > 60_000) {
                throw new Error('--timeout-ms must be an integer between 100 and 60000');
            }
            options.timeoutMs = raw;
            index += 1;
            continue;
        }
        throw new Error(`Unknown option: ${arg}`);
    }

    return options;
}

export async function runCli(argv = process.argv.slice(2), {
    env = process.env,
    fetchImpl = globalThis.fetch,
    runGh = executeGh,
    now = new Date(),
    stdout = process.stdout,
} = {}) {
    const options = parseCliArgs(argv);
    if (options.help) {
        stdout.write(`${formatHelpText()}\n`);
        return {exitCode: 0, help: true};
    }

    if (env.REVIEWS_DAYS && !argv.includes('--days')) {
        const parsedDays = Number(env.REVIEWS_DAYS);
        if (Number.isInteger(parsedDays) && parsedDays >= 1 && parsedDays <= 365) {
            options.days = parsedDays;
        }
    }
    if (env.REVIEWS_DRY_RUN === 'true') {
        options.dryRun = true;
        options.apply = false;
    }
    if (env.REVIEWS_PUBLISH_ISSUE === 'true') {
        options.publishIssue = true;
    }
    if (!options.webhookUrl && env.REVIEWS_WEBHOOK_URL?.trim()) {
        options.webhookUrl = env.REVIEWS_WEBHOOK_URL.trim();
    }

    const fixtureReviewsByStore = options.fixturesJson
        ? JSON.parse(readFileSync(options.fixturesJson, 'utf8'))
        : null;

    const {digest, markdown} = await collectStoreReviewsDigest({
        days: options.days,
        stores: options.stores,
        now,
        env,
        fetchImpl,
        timeoutMs: options.timeoutMs,
        fixtureReviewsByStore,
    });

    const publishResult = await publishDigest(digest, markdown, {
        publishIssue: options.publishIssue,
        webhookUrl: options.webhookUrl,
        repo: options.repo ?? env.GITHUB_REPOSITORY,
        dryRun: options.dryRun,
        env,
        fetchImpl,
        runGh,
    });

    if (options.outMd) {
        mkdirSync(path.dirname(options.outMd), {recursive: true});
        writeFileSync(options.outMd, markdown, 'utf8');
    }
    if (options.outJson) {
        mkdirSync(path.dirname(options.outJson), {recursive: true});
        writeFileSync(options.outJson, `${JSON.stringify({digest, publish: publishResult}, null, 2)}\n`, 'utf8');
    }
    if (options.stepSummary && env.GITHUB_STEP_SUMMARY) {
        appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`, 'utf8');
    }

    if (options.json) {
        stdout.write(`${JSON.stringify({digest, publish: publishResult}, null, 2)}\n`);
    } else {
        const statuses = digest.stores.map((s) => `${s.store}:${s.status}(${s.inWindowCount})`).join(', ');
        stdout.write(
            `[reviews-digest] mode=${publishResult.mode} week=${digest.weekKey} days=${digest.window.days} total=${digest.overall.count} actionable=${digest.overall.actionableCount} stores=[${statuses}]\n`,
        );
    }

    return {exitCode: 0, digest, markdown, publish: publishResult};
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    runCli().catch((error) => {
        process.stderr.write(`[reviews-digest] ${redactSecrets(error instanceof Error ? error.message : String(error))}\n`);
        process.exit(1);
    });
}
