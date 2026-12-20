#!/usr/bin/env node
/**
 * @file scripts/community/triage-issue.mjs
 * FluentRead GitHub Issue 自动分诊引擎与 CLI。
 * 主要内容：
 * - 解析中英文 Issue 标题、正文与 GitHub Issue Form 字段，自动归类标签；
 * - 基于归一化词元（拉丁词 + CJK 二元组）、字符三元组 Jaccard 相似度与域名重叠检测相似/重复 Issue；
 * - 检查缺陷反馈的复现要素（浏览器、扩展版本、影响 URL、复现步骤）并按需标记 needs-info；
 * - 针对 site-adaptation 提取目标域名并检索内置网站适配目录，生成规则提示或最小 SiteRulePack 示例；
 * - 生成带稳定幂等标记（<!-- fluentread-auto-triage -->）的礼貌双语首响评论，并在 --apply 模式下通过 GitHub REST API 或无 shell 的 gh 调用安全写入。
 * 模块边界：仅依赖 Node.js 内置模块与只读目录 JSON；默认 --dry-run 不修改远端状态，绝不将 Issue 文本拼接进 shell 命令。
 */
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';

export const TRIAGE_MARKER = '<!-- fluentread-auto-triage -->';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '../..');
const DEFAULT_CATALOG_DIR = path.join(PROJECT_ROOT, 'src/core/site-adaptation/catalog');
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/u;
const SAFE_HOSTNAME_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;

const IGNORED_ATTACHMENT_HOSTS = new Set([
    'user-images.githubusercontent.com',
    'private-user-images.githubusercontent.com',
    'camo.githubusercontent.com',
    'avatars.githubusercontent.com',
    'raw.githubusercontent.com',
    'gist.github.com',
    'img.shields.io',
]);

const KNOWN_BROWSER_PATTERN = /\b(?:chrome|chromium|edge|microsoft edge|firefox|safari|brave|arc|vivaldi|opera|waterfox|zen|orion|tor browser|tampermonkey|violentmonkey|userscript|油猴|脚本猫|zotero|obsidian|thunderbird)\b|谷歌浏览器|火狐|微软\s*edge/iu;
const SEMVER_PATTERN = /\bv?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[A-Za-z0-9.-]+)?\b/u;
const NON_ANSWER_PATTERN = /^(?:_no response_|none|n\/a|na|null|无|暂无|没有|-+|\.+|\s*)$/iu;

const STOPWORDS = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'when', 'does', 'not',
    'into', 'your', 'about', 'after', 'before', 'page', 'issue', 'fluentread', 'please',
    'using', 'would', 'could', 'should', 'there', 'their', 'what', 'which', 'while',
    'where', 'been', 'being', 'more', 'some', 'than', 'then', 'they', 'very', 'just',
    'bug', 'feature', 'site', 'report', 'request', 'expected', 'actual', 'steps',
    'reproduce', 'browser', 'version', 'chrome', 'edge', 'firefox', 'safari', 'response',
]);

/** 脱敏日志与错误输出中的令牌与敏感凭据。 */
export function redactSecrets(input) {
    if (typeof input !== 'string') return '';
    return input
        .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu, '[REDACTED_GH_TOKEN]')
        .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, '[REDACTED_GH_PAT]')
        .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/gu, '[REDACTED_API_KEY]')
        .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/gu, '[REDACTED_GOOGLE_KEY]')
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, '$1[REDACTED_TOKEN]')
        .replace(/((?:token|api[_-]?key|secret|password)\s*[:=]\s*)([^\s,'"`;]+)/giu, '$1[REDACTED]');
}

/** 规范化主机名为小写并去除末尾根点。 */
export function normalizeRuleHost(hostname) {
    if (typeof hostname !== 'string') return '';
    return hostname.trim().toLowerCase().replace(/\.+$/u, '');
}

/** 仅 * 具有通配含义；其余字符按字面匹配，绝不将用户输入构造成正则。 */
export function matchesRulePath(pathname, pattern) {
    const parts = String(pattern).split('*');
    if (!pathname.startsWith(parts[0])) return false;
    if (parts.length === 1) return pathname === parts[0];
    let offset = parts[0].length;
    for (let index = 1; index < parts.length - 1; index += 1) {
        const position = pathname.indexOf(parts[index], offset);
        if (position < 0) return false;
        offset = position + parts[index].length;
    }
    const suffix = parts[parts.length - 1];
    return pathname.length - suffix.length >= offset && pathname.endsWith(suffix);
}

/** 剔除 GitHub Issue Form 双语标题行与双语下拉选项模板文案，仅保留用户正文用于语言判定。 */
function stripIssueTemplateBoilerplate(text) {
    return String(text ?? '')
        .split(/\r?\n/u)
        .filter((line) => {
            const trimmed = line.trim();
            if (!trimmed) return false;
            if (/^#{2,3}\s+/u.test(trimmed)) return false;
            // 双语下拉选项形态："English label / 中文标签"
            if (/^[A-Za-z0-9\s(),.&+-]+\s\/\s[\u4e00-\u9fff\u3400-\u4dbf]/u.test(trimmed)) return false;
            return true;
        })
        .join('\n');
}

/** 检测 Issue 主语言（zh 或 en），自动忽略双语模板标题与选项。 */
export function detectPrimaryLanguage(text) {
    if (typeof text !== 'string' || !text.trim()) return 'en';
    const userText = stripIssueTemplateBoilerplate(text);
    const sample = userText.trim() ? userText : text;
    const cjkMatches = sample.match(/[\u4e00-\u9fff\u3400-\u4dbf]/gu) ?? [];
    const latinWords = sample.match(/[A-Za-z]{2,}/gu) ?? [];
    if (cjkMatches.length >= 6 && cjkMatches.length >= latinWords.length * 0.45) {
        return 'zh';
    }
    if (cjkMatches.length > 0 && latinWords.length === 0) {
        return 'zh';
    }
    return 'en';
}

function normalizeSectionKey(heading) {
    const lower = heading.trim().toLowerCase();
    if (/browser|浏览器/u.test(lower) && /version|版本/u.test(lower)) return 'environment';
    if (/browser|浏览器/u.test(lower)) return 'browser';
    if (/fluentread\s*version|扩展版本|版本号|^version$/u.test(lower)) return 'version';
    if (/target\s*url|affected\s*url|目标网址|问题页面|网址|域名|页面链接|^url$/u.test(lower)) return 'url';
    if (/translation\s*service|翻译服务|翻译引擎/u.test(lower)) return 'service';
    if (/steps\s*to\s*reproduce|复现步骤|重现步骤/u.test(lower)) return 'steps';
    if (/expected.*actual|expected\s*behavior|预期/u.test(lower)) return 'expected';
    if (/issue\s*type|适配问题类型|问题类型/u.test(lower)) return 'issueType';
    if (/css\s*selector|dom\s*snippet|选择器/u.test(lower)) return 'selectors';
    if (/feature\s*area|功能模块/u.test(lower)) return 'featureArea';
    if (/problem|use\s*case|使用场景|痛点/u.test(lower)) return 'problem';
    if (/proposed\s*solution|建议方案/u.test(lower)) return 'proposal';
    if (/screenshot|console\s*log|截图|日志/u.test(lower)) return 'logs';
    return lower.replace(/[^a-z0-9\u4e00-\u9fff]+/gu, '_').replace(/^_|_$/gu, '');
}

/** 解析 GitHub Issue Form 生成的 ### Heading 分节内容。 */
export function parseIssueFormFields(body) {
    if (typeof body !== 'string' || !body.trim()) return {};
    const lines = body.split(/\r?\n/u);
    const sections = {};
    let currentKey = null;
    let buffer = [];

    const flush = () => {
        if (!currentKey) return;
        const value = buffer.join('\n').trim();
        if (value && !NON_ANSWER_PATTERN.test(value)) {
            sections[currentKey] = sections[currentKey]
                ? `${sections[currentKey]}\n${value}`
                : value;
        }
    };

    for (const line of lines) {
        const headingMatch = /^#{2,3}\s+(.+?)\s*$/u.exec(line);
        if (headingMatch) {
            flush();
            currentKey = normalizeSectionKey(headingMatch[1]);
            buffer = [];
            continue;
        }
        if (currentKey) buffer.push(line);
    }
    flush();
    return sections;
}

function isIgnoredTargetUrl(urlObj) {
    const host = normalizeRuleHost(urlObj.hostname);
    if (!host || !SAFE_HOSTNAME_PATTERN.test(host)) return true;
    if (IGNORED_ATTACHMENT_HOSTS.has(host)) return true;
    if (host === 'github.com') {
        const p = urlObj.pathname.toLowerCase();
        if (p.startsWith('/user-attachments/') || p.startsWith('/fluentread/fluentread/')) {
            return true;
        }
    }
    if (host === 'read.thinkstu.com') return true;
    return false;
}

function parseUrlTarget(raw) {
    try {
        const cleaned = raw.replace(/[),.;:!?'"`\]}>]+$/u, '');
        const parsed = new URL(cleaned);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        if (isIgnoredTargetUrl(parsed)) return null;
        return {
            url: parsed.toString(),
            hostname: normalizeRuleHost(parsed.hostname),
            pathname: parsed.pathname || '/',
        };
    } catch {
        return null;
    }
}

/** 从标题、正文和目标 URL 字段中安全提取目标站点域名与路径。 */
export function extractUrlsAndHosts(text, fields = {}) {
    const results = [];
    const seen = new Set();

    const addTarget = (target) => {
        if (!target || !target.hostname) return;
        const key = `${target.hostname}${target.pathname}`;
        if (seen.has(key)) return;
        seen.add(key);
        results.push(target);
    };

    const combined = `${fields.url ?? ''}\n${text ?? ''}`;
    for (const match of combined.matchAll(/https?:\/\/[^\s<>"'`\])]+/giu)) {
        addTarget(parseUrlTarget(match[0]));
    }

    // 针对未带协议的裸域名（仅限 url 字段或显式域名语境，避免误抓版本号或文件名）
    const bareSource = fields.url ?? '';
    for (const token of bareSource.split(/[\s,;，；]+/u)) {
        const trimmed = token.trim().replace(/^[*]\./u, '').replace(/[),.;:!?'"`\]}>]+$/u, '');
        if (!trimmed || /^https?:\/\//iu.test(trimmed)) continue;
        if (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?:\/[^\s]*)?$/iu.test(trimmed)) {
            addTarget(parseUrlTarget(`https://${trimmed}`));
        }
    }

    return results;
}

/** 从仓库读取内置网站适配目录（established.json 与 websites.json）。 */
export function loadSiteAdaptationCatalog(catalogDir = DEFAULT_CATALOG_DIR) {
    const rules = [];
    const files = [
        {name: 'established.json', source: 'established', isProtected: true},
        {name: 'websites.json', source: 'websites', isProtected: false},
    ];
    for (const entry of files) {
        const filePath = path.join(catalogDir, entry.name);
        if (!existsSync(filePath)) continue;
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        if (!Array.isArray(parsed)) continue;
        for (const rule of parsed) {
            if (!rule || typeof rule.id !== 'string' || !Array.isArray(rule.match?.hosts)) continue;
            rules.push({
                ...rule,
                source: entry.source,
                isProtected: entry.isProtected,
            });
        }
    }
    return rules;
}

function ruleHostMatches(hostname, rawPattern) {
    const pattern = String(rawPattern ?? '').trim().toLowerCase();
    if (!pattern) return false;
    if (pattern.startsWith('*.')) {
        const suffix = normalizeRuleHost(pattern.slice(2));
        return Boolean(suffix) && (hostname === suffix || hostname.endsWith(`.${suffix}`));
    }
    return hostname === normalizeRuleHost(pattern);
}

function rulePathMatches(pathname, matchConfig) {
    const includePaths = Array.isArray(matchConfig?.paths) ? matchConfig.paths : [];
    const excludePaths = Array.isArray(matchConfig?.excludePaths) ? matchConfig.excludePaths : [];
    if (includePaths.length > 0 && !includePaths.some((p) => matchesRulePath(pathname, p))) {
        return false;
    }
    if (excludePaths.some((p) => matchesRulePath(pathname, p))) {
        return false;
    }
    return true;
}

/** 检索目标站点是否已有内置网站适配规则。 */
export function matchSiteRulesForTargets(targets, catalogRules) {
    const exactMatches = [];
    const hostOnlyMatches = [];
    const seenExact = new Set();
    const seenHostOnly = new Set();

    for (const target of targets) {
        const host = normalizeRuleHost(target.hostname);
        const pathname = target.pathname || '/';
        if (!host) continue;
        for (const rule of catalogRules) {
            const hosts = Array.isArray(rule.match?.hosts) ? rule.match.hosts : [];
            if (!hosts.some((pattern) => ruleHostMatches(host, pattern))) continue;
            const pathMatched = rulePathMatches(pathname, rule.match);
            const record = {
                id: rule.id,
                name: rule.name ?? rule.id,
                source: rule.source ?? 'websites',
                isProtected: Boolean(rule.isProtected),
                hosts,
                paths: rule.match?.paths ?? [],
                matchedHostname: host,
                matchedPathname: pathname,
                pathMatched,
            };
            const dedupeKey = `${rule.id}@${host}`;
            if (pathMatched) {
                if (!seenExact.has(dedupeKey)) {
                    seenExact.add(dedupeKey);
                    exactMatches.push(record);
                }
            } else if (!seenHostOnly.has(dedupeKey) && !seenExact.has(dedupeKey)) {
                seenHostOnly.add(dedupeKey);
                hostOnlyMatches.push(record);
            }
        }
    }

    return {exactMatches, hostOnlyMatches};
}

/** 检查 Bug 反馈是否包含必要的复现信息。 */
export function checkReproductionInfo(issue, fields = {}, targets = []) {
    const title = String(issue?.title ?? '');
    const body = String(issue?.body ?? '');
    const fullText = `${title}\n${body}`;

    const hasBrowser = Boolean(
        (fields.browser && !NON_ANSWER_PATTERN.test(fields.browser))
        || (fields.environment && KNOWN_BROWSER_PATTERN.test(fields.environment))
        || KNOWN_BROWSER_PATTERN.test(fullText),
    );

    const hasVersion = Boolean(
        (fields.version && SEMVER_PATTERN.test(fields.version))
        || (fields.environment && SEMVER_PATTERN.test(fields.environment))
        || /(?:version|版本|fluentread|流畅阅读)[^\n]{0,20}\bv?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)/iu.test(fullText)
        || /\bv(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\b/u.test(fullText),
    );

    const hasUrlOrScope = Boolean(
        targets.length > 0
        || (fields.url && !NON_ANSWER_PATTERN.test(fields.url))
        || /\b(?:all\s+(?:pages|sites|websites)|any\s+page|local\s+pdf|local\s+file|popup|options\s+page|settings\s+page)\b|所有网页|全部网站|任意网页|本地\s*pdf|设置页|弹窗/iu.test(fullText),
    );

    const stepsText = fields.steps ?? '';
    const hasSteps = Boolean(
        (stepsText.trim().length >= 12 && !NON_ANSWER_PATTERN.test(stepsText))
        || /(?:^|\n)\s*(?:1\.|1、|step\s*1|步骤\s*1)/iu.test(body)
        || (/(?:reproduce|复现|重现|操作步骤)/iu.test(body) && body.trim().length >= 80),
    );

    const missing = [];
    const present = [];
    for (const [key, ok] of [
        ['browser', hasBrowser],
        ['version', hasVersion],
        ['url', hasUrlOrScope],
        ['steps', hasSteps],
    ]) {
        if (ok) present.push(key);
        else missing.push(key);
    }

    const needsInfo = missing.length >= 2 || (!hasVersion && !hasSteps) || (!hasSteps && !hasBrowser);
    return {
        complete: !needsInfo,
        needsInfo,
        missing,
        present,
    };
}

function detectSiteIssueSubtype(text, fields = {}) {
    const source = `${fields.issueType ?? ''}\n${text}`;
    if (/video\s*subtitle|subtitle|caption|字幕|youtube|bilibili/iu.test(source)) return 'video-subtitles';
    if (/should\s*exclude|exclude|not\s*translate|do\s*not\s*translate|不应翻译|排除|禁译|忽略|代码|code\s*block|username|导航|菜单|侧边栏/iu.test(source)) {
        return 'should-exclude';
    }
    if (/untranslated|not\s*translat(?:ed|ing)|missed|missing\s*(?:article|text|content)|漏翻|未翻译|不翻译|翻译不到|notranslate/iu.test(source)) {
        return 'untranslated';
    }
    if (/layout|overlap|broken\s*(?:ui|layout|style)|overflow|排版|错乱|重叠|样式|遮挡|变形/iu.test(source)) {
        return 'layout-break';
    }
    return 'general';
}

/** 自动归类 Issue 标签（支持中英文标题/正文/表单字段）。 */
export function classifyIssue(issue, {fields = parseIssueFormFields(issue?.body ?? ''), targets = null} = {}) {
    const title = String(issue?.title ?? '');
    const body = String(issue?.body ?? '');
    const fullText = `${title}\n${body}`;
    const existingLabels = new Set(
        (Array.isArray(issue?.labels) ? issue.labels : [])
            .map((label) => (typeof label === 'string' ? label : label?.name))
            .filter(Boolean)
            .map((name) => name.toLowerCase()),
    );
    const extractedTargets = targets ?? extractUrlsAndHosts(fullText, fields);
    const language = detectPrimaryLanguage(fullText);

    const labels = new Set();

    const isSiteTemplate = existingLabels.has('site-adaptation')
        || /^\[site\]/iu.test(title.trim())
        || Boolean(fields.issueType || fields.selectors);
    const isSiteSignal = isSiteTemplate
        || /site[\s-]*adaptation|site[\s-]*rule|layout\s*break|untranslated|should\s*exclude|notranslate|网站适配|站点规则|站点适配|排版错乱|漏翻|不应翻译|排除翻译|视频字幕适配/iu.test(fullText)
        || (extractedTargets.length > 0 && /排版|错乱|重叠|漏翻|遮挡|字幕|layout|overlap|exclude|css|selector|sidebar|navbar|header/iu.test(fullText));

    const isI18nSignal = existingLabels.has('i18n')
        || /^\[i18n\]/iu.test(title.trim())
        || /\b(?:i18n|l10n|localization|localisation|locale|ui\s+translation|interface\s+language|translation\s+typo|missing\s+locale)\b|界面翻译|多语言|文案错误|本地化|语言包|繁體中文文案|日文界面|韩文界面/iu.test(fullText);

    const isEnhancementSignal = existingLabels.has('enhancement')
        || /^\[(?:feature|feat|enhancement)\]/iu.test(title.trim())
        || Boolean(fields.featureArea || fields.proposal)
        || /\b(?:feature\s*request|enhancement|proposal|suggest(?:ion)?|would\s+be\s+(?:great|nice)|please\s+add|support\s+for)\b|功能建议|功能请求|希望增加|建议新增|希望能支持|新增功能|优化建议/iu.test(fullText);

    const isQuestionSignal = existingLabels.has('question')
        || /^\[(?:question|q&a|help)\]/iu.test(title.trim())
        || /\b(?:how\s+(?:do\s+i|to|can\s+i)|question|is\s+it\s+possible|where\s+(?:can\s+i|is)|does\s+fluentread\s+support)\b|请问|怎么用|如何配置|如何设置|怎么开启|是否支持|求助|咨询/iu.test(fullText);

    const isBugTemplate = existingLabels.has('bug')
        || /^\[bug\]/iu.test(title.trim())
        || Boolean(fields.steps || (fields.browser && fields.service));
    const isBugSignal = isBugTemplate
        || /\b(?:bug|crash(?:es|ed|ing)?|error|exception|broken|fails?\s+to|doesn't\s+work|does\s+not\s+work|not\s+working|unable\s+to|stuck|freeze|blank\s+screen|429|500|console\s+error)\b|报错|崩溃|闪退|故障|失效|无法翻译|不能翻译|白屏|卡死|无响应|异常/iu.test(fullText);

    if (isSiteSignal) labels.add('site-adaptation');
    if (isI18nSignal) labels.add('i18n');
    if (isEnhancementSignal && !isBugTemplate) labels.add('enhancement');
    if (isQuestionSignal && !isBugTemplate && !isSiteTemplate && !isEnhancementSignal) labels.add('question');
    if (isBugSignal && !labels.has('enhancement') && !labels.has('question')) {
        labels.add('bug');
    } else if (isBugTemplate) {
        labels.add('bug');
    }

    // 兜底：若完全无法匹配，且有问号则归类为 question
    if (labels.size === 0 && /[?？]/u.test(title)) {
        labels.add('question');
    }

    const reproCheck = checkReproductionInfo(issue, fields, extractedTargets);
    if (labels.has('bug') && !labels.has('site-adaptation') && reproCheck.needsInfo) {
        labels.add('needs-info');
    } else if (labels.has('bug') && labels.has('site-adaptation') && extractedTargets.length === 0 && reproCheck.needsInfo) {
        labels.add('needs-info');
    }

    const siteIssueSubtype = labels.has('site-adaptation')
        ? detectSiteIssueSubtype(fullText, fields)
        : null;

    return {
        labels: [...labels].sort(),
        language,
        siteIssueSubtype,
        reproCheck,
        targets: extractedTargets,
    };
}

function normalizeSimilarityText(text) {
    return String(text ?? '')
        .toLowerCase()
        .replace(/https?:\/\/[^\s]+/gu, ' ')
        .replace(/```[\s\S]*?```/gu, ' ')
        .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim();
}

function extractTokens(text) {
    const normalized = normalizeSimilarityText(text);
    const tokens = new Set();
    // 拉丁词元
    for (const match of normalized.matchAll(/[a-z0-9]{2,}/gu)) {
        const word = match[0];
        if (!STOPWORDS.has(word)) tokens.add(word);
    }
    // CJK 字符二元组与单字（短词）
    for (const run of normalized.matchAll(/[\u4e00-\u9fff\u3400-\u4dbf]+/gu)) {
        const seq = run[0];
        if (seq.length === 1) {
            tokens.add(seq);
        } else {
            for (let index = 0; index < seq.length - 1; index += 1) {
                tokens.add(seq.slice(index, index + 2));
            }
        }
    }
    return tokens;
}

function extractTrigrams(text) {
    const compact = normalizeSimilarityText(text).replace(/\s+/gu, '');
    const grams = new Set();
    if (compact.length < 3) {
        if (compact) grams.add(compact);
        return grams;
    }
    for (let index = 0; index <= compact.length - 3; index += 1) {
        grams.add(compact.slice(index, index + 3));
    }
    return grams;
}

function jaccardSimilarity(setA, setB) {
    if (setA.size === 0 || setB.size === 0) return 0;
    let intersection = 0;
    const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
    for (const item of smaller) {
        if (larger.has(item)) intersection += 1;
    }
    const union = setA.size + setB.size - intersection;
    return union === 0 ? 0 : intersection / union;
}

/** 计算与开放 Issue 列表的相似度并找出潜在重复项。 */
export function findSimilarIssues(issue, openIssues = [], {targets = null, threshold = 0.30, limit = 3} = {}) {
    if (!Array.isArray(openIssues) || openIssues.length === 0) return [];
    const currentNumber = issue?.number;
    const currentText = `${issue?.title ?? ''}\n${String(issue?.body ?? '').slice(0, 1200)}`;
    const currentTitleTokens = extractTokens(issue?.title ?? '');
    const currentTokens = extractTokens(currentText);
    const currentTrigrams = extractTrigrams(issue?.title ?? currentText);
    const currentHosts = new Set((targets ?? extractUrlsAndHosts(currentText)).map((t) => t.hostname));

    const candidates = [];
    for (const candidate of openIssues) {
        if (!candidate || candidate.pull_request) continue;
        if (currentNumber !== undefined && candidate.number === currentNumber) continue;
        if (candidate.state && candidate.state !== 'open') continue;

        const candidateText = `${candidate.title ?? ''}\n${String(candidate.body ?? '').slice(0, 1200)}`;
        const candidateTitleTokens = extractTokens(candidate.title ?? '');
        const candidateTokens = extractTokens(candidateText);
        const candidateTrigrams = extractTrigrams(candidate.title ?? candidateText);
        const candidateHosts = new Set(extractUrlsAndHosts(candidateText).map((t) => t.hostname));

        const sharedHosts = [...currentHosts].filter((host) => candidateHosts.has(host));
        const titleTokenSim = jaccardSimilarity(currentTitleTokens, candidateTitleTokens);
        const bodyTokenSim = jaccardSimilarity(currentTokens, candidateTokens);
        const trigramSim = jaccardSimilarity(currentTrigrams, candidateTrigrams);

        let score = (titleTokenSim * 0.45) + (bodyTokenSim * 0.30) + (trigramSim * 0.25);
        if (sharedHosts.length > 0) {
            score = Math.min(1, score + 0.25);
        }

        if (score >= threshold) {
            candidates.push({
                number: candidate.number,
                title: String(candidate.title ?? ''),
                url: candidate.html_url ?? candidate.url ?? `#${candidate.number}`,
                score: Number(score.toFixed(3)),
                sharedHosts,
            });
        }
    }

    return candidates
        .sort((left, right) => right.score - left.score || left.number - right.number)
        .slice(0, limit);
}

/** 根据目标域名与目录检索结果生成站点规则草稿或排查提示。 */
export function draftSiteRuleHint(targets, ruleLookup, subtype = 'general') {
    const primaryTarget = targets[0] ?? null;
    if (!primaryTarget) {
        return {
            hasExistingRule: false,
            primaryHost: null,
            starterPack: null,
            notesZh: '请补充具体的公开网页 URL（例如 `https://example.com/article`），以便检查内置站点适配规则并协助定位选择器。',
            notesEn: 'Please share the affected public URL (e.g. `https://example.com/article`) so we can check built-in site rules and pinpoint selectors.',
        };
    }

    const host = primaryTarget.hostname;
    const ruleId = host.replace(/^www\./u, '').replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '') || 'custom-site';

    if (ruleLookup.exactMatches.length > 0 || ruleLookup.hostOnlyMatches.length > 0) {
        const matches = [...ruleLookup.exactMatches, ...ruleLookup.hostOnlyMatches];
        return {
            hasExistingRule: true,
            primaryHost: host,
            matchedRules: matches,
            starterPack: null,
            notesZh: `内置目录中已存在 \`${host}\` 相关规则，请检查规则匹配顺序或尝试在 **设置 → 规则与工具 → 网站规则 → 生效预览** 确认命中情况。`,
            notesEn: `Built-in rules already exist for \`${host}\`. You can inspect rule order under **Settings → Rules & Tools → Website rules → Effective preview**.`,
        };
    }

    let ruleBody;
    if (subtype === 'should-exclude') {
        ruleBody = {
            id: `${ruleId}-exclude`,
            name: `${host} exclusions`,
            match: {hosts: [host]},
            mode: 'augment',
            exclude: ['nav', 'header', 'footer', '.sidebar'],
            protect: ['code', 'pre'],
        };
    } else if (subtype === 'untranslated') {
        ruleBody = {
            id: `${ruleId}-content`,
            name: `${host} article content`,
            match: {hosts: [host]},
            mode: 'augment',
            content: [{css: ['main article p', 'article p'], resolve: 'closest'}],
            forceTranslate: ['.notranslate'],
            protect: ['code', 'pre', 'input', 'textarea'],
        };
    } else if (subtype === 'video-subtitles') {
        ruleBody = null;
    } else {
        ruleBody = {
            id: `${ruleId}-adaptation`,
            name: `${host} layout adaptation`,
            match: {hosts: [host]},
            mode: 'augment',
            exclude: ['nav', 'aside'],
            protect: ['code', 'pre', 'button'],
        };
    }

    const starterPack = ruleBody ? {version: 1, rules: [ruleBody]} : null;

    return {
        hasExistingRule: false,
        primaryHost: host,
        matchedRules: [],
        starterPack,
        notesZh: subtype === 'video-subtitles'
            ? `内置网页规则目录目前未收录 \`${host}\`；视频字幕适配涉及播放器字幕轨道接入，请确认页面是否包含原生字幕或是否需使用本地 ASR。`
            : `内置网站适配目录目前尚未收录 \`${host}\`。如只需临时整站跳过翻译，可在弹窗中开启 **在此网站禁用扩展**；也可在 **设置 → 规则与工具 → 网站规则 → 内容规则** 测试下方草稿：`,
        notesEn: subtype === 'video-subtitles'
            ? `No built-in site rule was found for \`${host}\`. For video subtitles, please confirm whether native captions are present or if local ASR is used.`
            : `No built-in site rule was found for \`${host}\`. To disable translation on this domain immediately, toggle **Disable extension on this website** in the popup, or test this starter rule under **Settings → Rules & Tools → Website rules → Content rules**:`,
    };
}

const MISSING_FIELD_LABELS = {
    browser: {zh: '浏览器名称与版本（如 Chrome 137 / Firefox 140）', en: 'Browser name & version (e.g. Chrome 137 / Firefox 140)'},
    version: {zh: 'FluentRead 扩展版本号（如 `0.0.44`）', en: 'FluentRead version (e.g. `0.0.44`)'},
    url: {zh: '出现问题的公开网页 URL（或注明“所有网页”/“本地 PDF”）', en: 'Affected public URL (or specify "all pages" / "local PDF")'},
    steps: {zh: '可复现的操作步骤与预期/实际表现', en: 'Steps to reproduce and expected vs actual behavior'},
};

/** 生成带幂等标记的礼貌双语/主语言首响评论。 */
export function buildTriageComment(analysis) {
    const isZh = analysis.language === 'zh';
    const lines = [TRIAGE_MARKER];

    if (isZh) {
        lines.push('感谢向 FluentRead 反馈！以下是自动分诊整理的信息（维护者会继续跟进）：');
    } else {
        lines.push('Thanks for opening this issue on FluentRead! Here is an automated triage summary while maintainers review it:');
    }

    if (analysis.labels.length > 0) {
        const labelBadges = analysis.labels.map((label) => `\`${label}\``).join(' ');
        lines.push('');
        lines.push(isZh
            ? `- **建议标签 / Labels**: ${labelBadges}`
            : `- **Suggested labels**: ${labelBadges}`);
    }

    if (analysis.reproCheck?.needsInfo && analysis.labels.includes('needs-info')) {
        lines.push('');
        lines.push(isZh
            ? '### 还需要补充的复现信息 / Missing Reproduction Details'
            : '### Missing Reproduction Details');
        lines.push(isZh
            ? '为了更快复现并修复问题，请编辑主楼或回复补充以下信息（注意隐藏 API Key 等敏感凭据）：'
            : 'To help us reproduce this quickly, please edit the issue or reply with the following (redacting any API keys or secrets):');
        for (const field of analysis.reproCheck.missing) {
            const copy = MISSING_FIELD_LABELS[field];
            if (copy) lines.push(`- [ ] ${isZh ? copy.zh : copy.en}`);
        }
    }

    if (analysis.similarIssues.length > 0) {
        lines.push('');
        lines.push(isZh
            ? '### 可能相关的开放 Issue / Potentially Related Open Issues'
            : '### Potentially Related Open Issues');
        for (const item of analysis.similarIssues) {
            const hostSuffix = item.sharedHosts.length > 0
                ? ` (${isZh ? '相同域名' : 'shared host'}: ${item.sharedHosts.map((h) => `\`${h}\``).join(', ')})`
                : '';
            lines.push(`- #${item.number}: ${item.title}${hostSuffix}`);
        }
    }

    if (analysis.siteAdaptation) {
        const site = analysis.siteAdaptation;
        lines.push('');
        lines.push(isZh
            ? '### 网站适配目录检查 / Site Adaptation Lookup'
            : '### Site Adaptation Lookup');
        lines.push(isZh ? site.notesZh : site.notesEn);

        if (site.hasExistingRule && Array.isArray(site.matchedRules) && site.matchedRules.length > 0) {
            for (const rule of site.matchedRules.slice(0, 5)) {
                const fileName = rule.source === 'established' ? 'established.json' : 'websites.json';
                const scopeNote = rule.pathMatched
                    ? (isZh ? '域名与路径均命中' : 'host + path matched')
                    : (isZh ? '仅域名命中，当前路径未覆盖' : 'host matched, path not covered');
                lines.push(`- \`${rule.id}\` (${rule.name}) — \`src/core/site-adaptation/catalog/${fileName}\` (${scopeNote})`);
            }
        }

        if (site.starterPack) {
            lines.push('');
            lines.push('```json');
            lines.push(JSON.stringify(site.starterPack, null, 2));
            lines.push('```');
        }
    }

    lines.push('');
    lines.push(isZh
        ? '> 参考文档：[使用指南](https://read.thinkstu.com/guide/) · [网站适配与自定义规则](https://read.thinkstu.com/en/config/site-adaptation)'
        : '> Helpful links: [User Guide](https://read.thinkstu.com/en/guide/) · [Site Adaptation & Custom Rules](https://read.thinkstu.com/en/config/site-adaptation)');

    return `${lines.join('\n')}\n`;
}

/** 执行纯内存自动分诊分析，返回标签、相似 Issue、站点规则提示与首响评论。 */
export function analyzeIssue(issue, {openIssues = [], catalogRules = null, catalogDir = DEFAULT_CATALOG_DIR} = {}) {
    if (!issue || typeof issue !== 'object') {
        throw new Error('Issue object is required');
    }
    const fields = parseIssueFormFields(issue.body ?? '');
    const classification = classifyIssue(issue, {fields});
    const similarIssues = findSimilarIssues(issue, openIssues, {targets: classification.targets});

    let siteAdaptation = null;
    if (classification.labels.includes('site-adaptation')) {
        const rules = catalogRules ?? loadSiteAdaptationCatalog(catalogDir);
        const ruleLookup = matchSiteRulesForTargets(classification.targets, rules);
        siteAdaptation = draftSiteRuleHint(classification.targets, ruleLookup, classification.siteIssueSubtype);
    }

    const analysis = {
        issueNumber: issue.number ?? null,
        language: classification.language,
        labels: classification.labels,
        fields,
        targets: classification.targets,
        reproCheck: classification.reproCheck,
        similarIssues,
        siteAdaptation,
        comment: '',
    };
    analysis.comment = buildTriageComment(analysis);
    return analysis;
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

function validateRepo(repo) {
    if (typeof repo !== 'string' || !REPO_PATTERN.test(repo)) {
        throw new Error('Repository must be in owner/name format (GITHUB_REPOSITORY or --repo)');
    }
    return repo;
}

async function githubRestRequest(method, apiPath, {token, body = undefined, fetchImpl = globalThis.fetch} = {}) {
    if (typeof fetchImpl !== 'function') {
        throw new Error('fetch implementation is unavailable');
    }
    const url = `https://api.github.com${apiPath}`;
    const headers = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'FluentRead-Auto-Triage/1.0',
        'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const response = await fetchImpl(url, {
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

function ghApiRequest(method, apiPath, {env, body = undefined, runGh = executeGh} = {}) {
    const args = ['api', '--method', method, apiPath];
    let input;
    if (body !== undefined) {
        args.push('--input', '-');
        input = JSON.stringify(body);
    }
    const result = runGh(args, {env, input});
    if (!result || result.error || result.status !== 0) {
        const stderr = redactSecrets(String(result?.stderr ?? result?.error?.message ?? 'unknown gh error'));
        throw new Error(`gh api ${method} ${apiPath} failed: ${stderr.slice(0, 300)}`);
    }
    const stdout = String(result.stdout ?? '').trim();
    return stdout ? JSON.parse(stdout) : null;
}

async function callGitHub(method, apiPath, {env = process.env, body = undefined, fetchImpl = globalThis.fetch, runGh = executeGh} = {}) {
    const token = env.GITHUB_TOKEN || env.GH_TOKEN || '';
    if (token && typeof fetchImpl === 'function') {
        return githubRestRequest(method, apiPath, {token, body, fetchImpl});
    }
    return ghApiRequest(method, apiPath, {env, body, runGh});
}

/** 从 GitHub API 安全拉取 Issue 详情、已有评论与最近开放 Issue 列表。 */
export async function fetchGitHubIssueContext({
    repo,
    issueNumber,
    env = process.env,
    fetchImpl = globalThis.fetch,
    runGh = executeGh,
}) {
    const validRepo = validateRepo(repo);
    const num = Number(issueNumber);
    if (!Number.isSafeInteger(num) || num <= 0) {
        throw new Error(`Invalid issue number: ${issueNumber}`);
    }
    const [issue, comments, openIssues] = await Promise.all([
        callGitHub('GET', `/repos/${validRepo}/issues/${num}`, {env, fetchImpl, runGh}),
        callGitHub('GET', `/repos/${validRepo}/issues/${num}/comments?per_page=100`, {env, fetchImpl, runGh}),
        callGitHub('GET', `/repos/${validRepo}/issues?state=open&per_page=100&sort=updated&direction=desc`, {env, fetchImpl, runGh}),
    ]);
    return {
        issue,
        comments: Array.isArray(comments) ? comments : [],
        openIssues: Array.isArray(openIssues) ? openIssues : [],
    };
}

/** 应用分诊结果：添加标签、必要时移除已补全的 needs-info，并幂等发布或更新评论。 */
export async function applyTriage(analysis, {
    issue,
    comments = [],
    repo,
    env = process.env,
    dryRun = true,
    fetchImpl = globalThis.fetch,
    runGh = executeGh,
} = {}) {
    const issueNumber = Number(issue?.number ?? analysis?.issueNumber);
    const existingLabelNames = new Set(
        (Array.isArray(issue?.labels) ? issue.labels : [])
            .map((label) => (typeof label === 'string' ? label : label?.name))
            .filter(Boolean),
    );

    const labelsToAdd = analysis.labels.filter((label) => !existingLabelNames.has(label));
    const shouldRemoveNeedsInfo = existingLabelNames.has('needs-info') && !analysis.labels.includes('needs-info');

    const existingTriageComment = (Array.isArray(comments) ? comments : []).find(
        (comment) => typeof comment?.body === 'string' && comment.body.includes(TRIAGE_MARKER),
    );

    let commentAction = 'create';
    if (existingTriageComment) {
        const normalizedExisting = existingTriageComment.body.trim();
        const normalizedNext = analysis.comment.trim();
        commentAction = normalizedExisting === normalizedNext ? 'skip-identical' : 'update';
    }

    if (dryRun) {
        return {
            mode: 'dry-run',
            issueNumber: Number.isSafeInteger(issueNumber) ? issueNumber : null,
            labelsToAdd,
            labelsToRemove: shouldRemoveNeedsInfo ? ['needs-info'] : [],
            commentAction,
            existingCommentId: existingTriageComment?.id ?? null,
        };
    }

    const validRepo = validateRepo(repo ?? env.GITHUB_REPOSITORY);
    if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
        throw new Error(`Invalid issue number for --apply: ${issueNumber}`);
    }

    if (labelsToAdd.length > 0) {
        await callGitHub('POST', `/repos/${validRepo}/issues/${issueNumber}/labels`, {
            env,
            body: {labels: labelsToAdd},
            fetchImpl,
            runGh,
        });
    }

    if (shouldRemoveNeedsInfo) {
        try {
            await callGitHub('DELETE', `/repos/${validRepo}/issues/${issueNumber}/labels/${encodeURIComponent('needs-info')}`, {
                env,
                fetchImpl,
                runGh,
            });
        } catch {
            // 忽略标签已被手动移除导致的 404
        }
    }

    let postedCommentId = existingTriageComment?.id ?? null;
    if (commentAction === 'create') {
        const created = await callGitHub('POST', `/repos/${validRepo}/issues/${issueNumber}/comments`, {
            env,
            body: {body: analysis.comment},
            fetchImpl,
            runGh,
        });
        postedCommentId = created?.id ?? null;
    } else if (commentAction === 'update' && existingTriageComment?.id) {
        await callGitHub('PATCH', `/repos/${validRepo}/issues/comments/${existingTriageComment.id}`, {
            env,
            body: {body: analysis.comment},
            fetchImpl,
            runGh,
        });
    }

    return {
        mode: 'apply',
        issueNumber,
        labelsAdded: labelsToAdd,
        labelsRemoved: shouldRemoveNeedsInfo ? ['needs-info'] : [],
        commentAction,
        commentId: postedCommentId,
    };
}

export function formatHelpText() {
    return [
        'Usage: node scripts/community/triage-issue.mjs [options]',
        '',
        'Options:',
        '  --issue-json <path>        Path to local issue JSON file (offline mode)',
        '  --open-issues-json <path>  Path to local open issues array JSON file',
        '  --comments-json <path>     Path to local issue comments array JSON file',
        '  --issue-number <number>    Fetch issue context from GitHub API',
        '  --repo <owner/repo>        GitHub repository (default: $GITHUB_REPOSITORY)',
        '  --catalog-dir <path>       Site adaptation catalog directory',
        '  --apply                    Apply labels and comment via GitHub API / gh (default: dry-run)',
        '  --dry-run                  Analyze and print plan without mutating GitHub (default)',
        '  --json                     Print full JSON result to stdout',
        '  --output <path>            Write JSON triage report to file',
        '  --help                     Show this help message',
    ].join('\n');
}

export function parseCliArgs(argv) {
    const options = {
        issueJson: null,
        openIssuesJson: null,
        commentsJson: null,
        issueNumber: null,
        repo: null,
        catalogDir: DEFAULT_CATALOG_DIR,
        apply: false,
        dryRun: true,
        json: false,
        output: null,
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
        if (arg === '--issue-json') {
            options.issueJson = path.resolve(readValue(arg, index));
            index += 1;
            continue;
        }
        if (arg === '--open-issues-json') {
            options.openIssuesJson = path.resolve(readValue(arg, index));
            index += 1;
            continue;
        }
        if (arg === '--comments-json') {
            options.commentsJson = path.resolve(readValue(arg, index));
            index += 1;
            continue;
        }
        if (arg === '--issue-number') {
            options.issueNumber = Number(readValue(arg, index));
            index += 1;
            continue;
        }
        if (arg === '--repo') {
            options.repo = readValue(arg, index);
            index += 1;
            continue;
        }
        if (arg === '--catalog-dir') {
            options.catalogDir = path.resolve(readValue(arg, index));
            index += 1;
            continue;
        }
        if (arg === '--output') {
            options.output = path.resolve(readValue(arg, index));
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
    stdout = process.stdout,
} = {}) {
    const options = parseCliArgs(argv);
    if (options.help) {
        stdout.write(`${formatHelpText()}\n`);
        return {exitCode: 0, help: true};
    }

    // 支持 workflow env 传入干跑开关与 Issue 编号
    if (!options.issueJson && options.issueNumber === null && env.TRIAGE_ISSUE_NUMBER) {
        options.issueNumber = Number(env.TRIAGE_ISSUE_NUMBER);
    }
    if (env.TRIAGE_DRY_RUN === 'true') {
        options.dryRun = true;
        options.apply = false;
    }

    let issue;
    let openIssues = [];
    let comments = [];

    if (options.issueJson) {
        issue = JSON.parse(readFileSync(options.issueJson, 'utf8'));
        if (options.openIssuesJson) {
            openIssues = JSON.parse(readFileSync(options.openIssuesJson, 'utf8'));
        }
        if (options.commentsJson) {
            comments = JSON.parse(readFileSync(options.commentsJson, 'utf8'));
        }
    } else if (options.issueNumber !== null) {
        const repo = options.repo ?? env.GITHUB_REPOSITORY;
        const fetched = await fetchGitHubIssueContext({
            repo,
            issueNumber: options.issueNumber,
            env,
            fetchImpl,
            runGh,
        });
        issue = fetched.issue;
        openIssues = fetched.openIssues;
        comments = fetched.comments;
    } else {
        // 无输入时的安全干跑自检模式
        issue = {
            number: 0,
            title: '[Dry-Run] Sample issue',
            body: 'Dry-run smoke check without --issue-json or --issue-number.',
            labels: [],
        };
    }

    const analysis = analyzeIssue(issue, {openIssues, catalogDir: options.catalogDir});
    const actionResult = await applyTriage(analysis, {
        issue,
        comments,
        repo: options.repo ?? env.GITHUB_REPOSITORY,
        env,
        dryRun: options.dryRun,
        fetchImpl,
        runGh,
    });

    const report = {analysis, action: actionResult};
    if (options.output) {
        mkdirSync(path.dirname(options.output), {recursive: true});
        writeFileSync(options.output, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    if (options.json) {
        stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
        const summary = [
            `[triage] mode=${actionResult.mode} issue=#${analysis.issueNumber ?? 'n/a'} lang=${analysis.language}`,
            `[triage] labels=${analysis.labels.join(', ') || '(none)'} similar=${analysis.similarIssues.length} commentAction=${actionResult.commentAction}`,
        ].join('\n');
        stdout.write(`${summary}\n`);
    }

    return {exitCode: 0, report};
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    runCli().catch((error) => {
        process.stderr.write(`[triage] ${redactSecrets(error instanceof Error ? error.message : String(error))}\n`);
        process.exit(1);
    });
}
