#!/usr/bin/env node

/**
 * @file scripts/release/generate-announcements.mjs
 * 文件职责：根据发行说明与可选 `release-manifest.json`，一键生成官网更新日志、GitHub Discussion、中文社群通知与社交媒体四渠道发布文案。
 * 主要内容：
 * - 解析 Markdown 发行说明中的核心亮点、修复与改进条目，结合版本标签、发布日期与清单资产摘要构建统一结构化上下文；
 * - 生成 `docs-changelog.md`、`github-discussion.md`、`community-notice.md`（zh-CN）与 `social-posts.md`（X / 即刻 / 小红书）；
 * - 支持 `--dry-run`、`--out-dir`、`--json`、`--help` 与敏感凭据脱敏，提供纯函数导出便于单元测试。
 * 模块边界：纯本地文本解析与模板生成，不调用外部网络接口、不直接发布 GitHub Discussion 或修改仓库版本文件。
 */

import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const DEFAULT_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

export const CHANNEL_FILES = Object.freeze({
    docsChangelog: 'docs-changelog.md',
    githubDiscussion: 'github-discussion.md',
    communityNotice: 'community-notice.md',
    socialPosts: 'social-posts.md',
});

const RELEASE_TAG_PATTERN = /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-(preview|alpha|beta|rc)\.([1-9]\d*))?$/u;
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

const DEFAULT_TAGLINES = Object.freeze({
    'zh-CN': '让语言更近，让世界更大。',
    'en-US': 'Closer languages. A bigger world.',
});

const SECRET_PATTERNS = [
    /\b(gh[pousr]_[A-Za-z0-9_]{16,})\b/gu,
    /\b(github_pat_[A-Za-z0-9_]{20,})\b/gu,
    /\b(sk-[A-Za-z0-9_-]{20,})\b/gu,
    /(Bearer\s+)[A-Za-z0-9._-]{16,}/giu,
];

export function redactSecrets(input, extraSecrets = []) {
    let text = String(input ?? '');
    for (const secret of extraSecrets) {
        if (typeof secret === 'string' && secret.length >= 6) {
            text = text.split(secret).join('[REDACTED]');
        }
    }
    for (const pattern of SECRET_PATTERNS) {
        text = text.replace(pattern, (match, group1) => (
            group1 && match.startsWith(group1) && group1.toLowerCase().startsWith('bearer')
                ? `${group1}[REDACTED]`
                : '[REDACTED]'
        ));
    }
    return text;
}

export function normalizeTag(rawTag) {
    if (!rawTag || typeof rawTag !== 'string') return null;
    const trimmed = rawTag.trim();
    const match = RELEASE_TAG_PATTERN.exec(trimmed);
    if (!match) {
        throw new Error(`Invalid release tag '${trimmed}': expected vX.Y.Z or vX.Y.Z-<preview|alpha|beta|rc>.<N>`);
    }
    const tag = trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
    return {
        tag,
        version: match[1],
        prerelease: Boolean(match[2]),
        prereleaseChannel: match[2] ?? null,
    };
}

export function parseArgs(argv) {
    const options = {
        root: DEFAULT_ROOT,
        notes: '',
        manifest: '',
        tag: '',
        date: '',
        repo: 'FluentRead/FluentRead',
        docsUrl: 'https://read.thinkstu.com',
        outDir: '',
        dryRun: false,
        json: false,
        help: false,
    };

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        if (arg === '--') continue;
        if (arg === '--help' || arg === '-h') {
            options.help = true;
            return options;
        }
        if (arg === '--dry-run') {
            options.dryRun = true;
            continue;
        }
        if (arg === '--json') {
            options.json = true;
            continue;
        }
        if (['--root', '--notes', '--manifest', '--tag', '--date', '--repo', '--docs-url', '--out-dir'].includes(arg)) {
            const value = argv[++index];
            if (value === undefined || value.startsWith('--')) {
                throw new Error(`Missing value for ${arg}`);
            }
            if (arg === '--root') options.root = path.resolve(value);
            else if (arg === '--notes') options.notes = value.trim();
            else if (arg === '--manifest') options.manifest = value.trim();
            else if (arg === '--tag') options.tag = value.trim();
            else if (arg === '--date') options.date = value.trim();
            else if (arg === '--repo') options.repo = value.trim();
            else if (arg === '--docs-url') options.docsUrl = value.trim().replace(/\/+$/u, '');
            else if (arg === '--out-dir') options.outDir = value.trim();
            continue;
        }
        throw new Error(`Unknown argument: ${arg}`);
    }

    if (!REPOSITORY_PATTERN.test(options.repo)) {
        throw new Error(`Invalid repository '${options.repo}': expected owner/repo`);
    }

    return options;
}

export function getHelpText() {
    return [
        'Usage: node scripts/release/generate-announcements.mjs [options]',
        '',
        'Generate 4-channel release announcement copy from release notes and optional release-manifest.json:',
        '  - docs-changelog.md      Website Changelog entry',
        '  - github-discussion.md   GitHub Discussion announcement',
        '  - community-notice.md    User group / QQ / WeChat / Telegram notice (zh-CN)',
        '  - social-posts.md        Concise X / Jike / Xiaohongshu draft posts',
        '',
        'Options:',
        '  --notes <path>       Release notes markdown file',
        '  --manifest <path>    Optional release-manifest.json path',
        '  --tag <vX.Y.Z>       Release tag (defaults to manifest tag or package.json version)',
        '  --date <YYYY-MM-DD>  Release date (defaults to today UTC)',
        '  --repo <owner/repo>  GitHub repository (default: FluentRead/FluentRead)',
        '  --docs-url <url>     Documentation website URL (default: https://read.thinkstu.com)',
        '  --out-dir <dir>      Output directory to write the 4 markdown files',
        '  --dry-run            Generate announcements without writing files to disk',
        '  --json               Print generated bundle as JSON to stdout',
        '  --root <dir>         Repository root (default: repo root)',
        '  --help, -h           Show this help message',
    ].join('\n');
}

function loadBrandTaglines(root) {
    const file = path.join(root, 'src/core/i18n/messages/brand-taglines.json');
    if (!existsSync(file)) return DEFAULT_TAGLINES;
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        return {
            'zh-CN': typeof parsed['zh-CN'] === 'string' && parsed['zh-CN'].trim() ? parsed['zh-CN'].trim() : DEFAULT_TAGLINES['zh-CN'],
            'en-US': typeof parsed['en-US'] === 'string' && parsed['en-US'].trim() ? parsed['en-US'].trim() : DEFAULT_TAGLINES['en-US'],
        };
    } catch {
        return DEFAULT_TAGLINES;
    }
}

export function parseReleaseNotes(markdown) {
    const cleaned = redactSecrets(String(markdown ?? ''))
        .replace(/<!--[\s\S]*?-->/gu, '')
        .trim();

    const lines = cleaned.split(/\r?\n/u);
    let title = '';
    const sections = [];
    let currentSection = {heading: 'Highlights', items: []};
    const highlights = [];

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;

        const h1 = /^#\s+(.+)$/u.exec(line);
        if (h1 && !title) {
            title = h1[1].trim();
            continue;
        }
        const headingMatch = /^#{2,3}\s+(.+)$/u.exec(line);
        if (headingMatch) {
            if (currentSection.items.length > 0) sections.push(currentSection);
            currentSection = {heading: headingMatch[1].trim(), items: []};
            continue;
        }
        const bulletMatch = /^[-*+]\s+(.+)$/u.exec(line);
        if (bulletMatch) {
            const item = bulletMatch[1].trim();
            currentSection.items.push(item);
            highlights.push(item);
            continue;
        }
        const numberedMatch = /^\d+\.\s+(.+)$/u.exec(line);
        if (numberedMatch) {
            const item = numberedMatch[1].trim();
            currentSection.items.push(item);
            highlights.push(item);
            continue;
        }
        if (highlights.length === 0 && !line.startsWith('|') && !line.startsWith('```')) {
            currentSection.items.push(line);
            highlights.push(line);
        }
    }
    if (currentSection.items.length > 0) sections.push(currentSection);

    return {
        title,
        sections,
        highlights,
        raw: cleaned,
    };
}

function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '-';
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${bytes} B`;
}

function summarizeAssets(manifest) {
    if (!manifest || !Array.isArray(manifest.assets)) return [];
    return manifest.assets
        .filter(asset => asset && typeof asset.name === 'string')
        .map(asset => ({
            name: asset.name,
            target: String(asset.target || 'package'),
            version: String(asset.version || manifest.productVersion || ''),
            bytes: Number(asset.bytes || 0),
            sha256Short: typeof asset.sha256 === 'string' ? asset.sha256.slice(0, 12) : '',
        }));
}

function buildDocsChangelog({tagInfo, date, parsedNotes, assets, releaseUrl, docsUrl, taglines}) {
    const preBadge = tagInfo.prerelease ? ` (${tagInfo.prereleaseChannel || 'preview'})` : '';
    const lines = [
        `## ${tagInfo.tag}${preBadge} (${date})`,
        '',
        `> ${taglines['zh-CN']}`,
        '',
    ];

    if (parsedNotes.sections.length > 0) {
        for (const section of parsedNotes.sections) {
            lines.push(`### ${section.heading}`, '');
            for (const item of section.items) {
                lines.push(`- ${item}`);
            }
            lines.push('');
        }
    } else {
        lines.push('### 更新内容', '', `- 发布 FluentRead ${tagInfo.tag}。`, '');
    }

    if (assets.length > 0) {
        lines.push('### 发布包清单', '', '| 目标平台 | 版本 | 文件名 | 大小 |', '| --- | --- | --- | ---: |');
        for (const asset of assets) {
            lines.push(`| ${asset.target} | ${asset.version || tagInfo.version} | \`${asset.name}\` | ${formatBytes(asset.bytes)} |`);
        }
        lines.push('');
    }

    lines.push(
        '### 相关链接',
        '',
        `- GitHub Release: [${tagInfo.tag}](${releaseUrl})`,
        `- 使用指南: [FluentRead Docs](${docsUrl}/guide/)`,
        '',
    );
    return lines.join('\n');
}

function buildGitHubDiscussion({tagInfo, date, parsedNotes, assets, releaseUrl, repo, docsUrl, taglines}) {
    const channelLabel = tagInfo.prerelease ? 'Pre-release / 预览版' : 'Stable Release / 正式版';
    const topHighlights = parsedNotes.highlights.slice(0, 6);
    const lines = [
        `# FluentRead ${tagInfo.tag} 发布公告 / Release Announcement`,
        '',
        `> ${taglines['zh-CN']} · ${taglines['en-US']}`,
        '',
        `- **版本 / Version**: \`${tagInfo.tag}\` (${channelLabel})`,
        `- **发布日期 / Date**: ${date}`,
        `- **下载与校验和 / Downloads & SHA256**: ${releaseUrl}`,
        `- **使用文档 / Documentation**: ${docsUrl}/guide/`,
        '',
        '## 本次更新亮点 / Highlights',
        '',
    ];

    if (topHighlights.length > 0) {
        for (const item of topHighlights) {
            lines.push(`- ${item}`);
        }
    } else {
        lines.push(`- FluentRead ${tagInfo.tag} is now available across supported browsers and integrations.`);
    }
    lines.push('');

    if (assets.length > 0) {
        lines.push('## 发布产物 / Release Artifacts', '', '| Target | Version | Package | Size | SHA-256 (prefix) |', '| --- | --- | --- | ---: | --- |');
        for (const asset of assets) {
            lines.push(`| ${asset.target} | ${asset.version || tagInfo.version} | \`${asset.name}\` | ${formatBytes(asset.bytes)} | \`${asset.sha256Short || '-'}\` |`);
        }
        lines.push('');
    }

    lines.push(
        '## 反馈与讨论 / Feedback',
        '',
        `- 欢迎在本帖下方分享使用体验或建议。`,
        `- 如遇问题，请附带浏览器版本与复现步骤前往 [Issues](https://github.com/${repo}/issues) 反馈。`,
        '',
    );
    return lines.join('\n');
}

function buildCommunityNotice({tagInfo, date, parsedNotes, releaseUrl, docsUrl, taglines}) {
    const topItems = parsedNotes.highlights.slice(0, 5);
    const versionType = tagInfo.prerelease ? '预览版' : '正式版';
    const lines = [
        `【流畅阅读 FluentRead ${tagInfo.tag} ${versionType}发布】`,
        '',
        `发布日期：${date}`,
        taglines['zh-CN'],
        '',
        '本次主要更新：',
    ];
    if (topItems.length > 0) {
        topItems.forEach((item, index) => {
            lines.push(`${index + 1}. ${item}`);
        });
    } else {
        lines.push(`1. 例行质量改进与多端稳定性优化。`);
    }
    lines.push(
        '',
        '获取与升级方式：',
        `- GitHub Release（含校验和与离线包）：${releaseUrl}`,
        `- 官网与使用指南：${docsUrl}/guide/`,
        '- 商店版（Chrome / Edge / Firefox）将随各平台审核进度自动推送更新。',
        '',
        '升级后如有问题，欢迎在群内反馈或提交 Issue，附带浏览器版本与网页链接方便快速排查。',
        '',
    );
    return lines.join('\n');
}

function buildSocialPosts({tagInfo, parsedNotes, releaseUrl, docsUrl, taglines}) {
    const topThree = parsedNotes.highlights.slice(0, 3);
    const shortBulletSummary = topThree.length > 0
        ? topThree.map(item => `• ${item}`).join('\n')
        : `• Quality & stability improvements for bilingual reading`;

    const xLead = `FluentRead ${tagInfo.tag} is out! ${taglines['en-US']}`;
    const xFirstItem = topThree[0] ? `\n\n✨ ${topThree[0].slice(0, 110)}` : '';
    const xPost = `${xLead}${xFirstItem}\n\n🔗 ${releaseUrl}\n#FluentRead #OpenSource`;

    const jikePost = [
        `流畅阅读 FluentRead ${tagInfo.tag} 发布了！${taglines['zh-CN']}`,
        '',
        shortBulletSummary,
        '',
        `完整更新与下载：${releaseUrl}`,
        `使用指南：${docsUrl}`,
    ].join('\n');

    const xhsPost = [
        `标题：开源双语翻译插件 FluentRead ${tagInfo.tag} 更新啦`,
        '',
        `${taglines['zh-CN']}`,
        `这次 ${tagInfo.tag} 主要带来这些改进：`,
        shortBulletSummary,
        '',
        `项目完全开源（GPL-3.0），支持网页双语对照、划词翻译、AI 阅读卡片、文档与视频字幕翻译。`,
        `官网搜索「流畅阅读 FluentRead」或访问 ${docsUrl}`,
        '',
        '#流畅阅读 #FluentRead #浏览器插件 #开源工具 #双语阅读 #效率工具',
    ].join('\n');

    return [
        `# FluentRead ${tagInfo.tag} Social Media Drafts`,
        '',
        '## X (Twitter)',
        '',
        xPost,
        '',
        '## 即刻 (Jike)',
        '',
        jikePost,
        '',
        '## 小红书 (Xiaohongshu)',
        '',
        xhsPost,
        '',
    ].join('\n');
}

export function generateAnnouncements({
    notesMarkdown = '',
    manifest = null,
    tag = '',
    date = new Date().toISOString().slice(0, 10),
    repo = 'FluentRead/FluentRead',
    docsUrl = 'https://read.thinkstu.com',
    root = DEFAULT_ROOT,
} = {}) {
    if (!REPOSITORY_PATTERN.test(repo)) {
        throw new Error(`Invalid repository '${repo}': expected owner/repo`);
    }

    let resolvedTag = tag;
    if (!resolvedTag && manifest && typeof manifest.tag === 'string') {
        resolvedTag = manifest.tag;
    }
    if (!resolvedTag) {
        const pkgPath = path.join(root, 'package.json');
        if (existsSync(pkgPath)) {
            const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
            if (typeof pkg.version === 'string' && pkg.version.trim()) {
                resolvedTag = `v${pkg.version.trim()}`;
            }
        }
    }
    if (!resolvedTag) {
        throw new Error('Release tag could not be determined; pass --tag <vX.Y.Z>');
    }

    const tagInfo = normalizeTag(resolvedTag);
    const cleanDocsUrl = String(docsUrl || 'https://read.thinkstu.com').replace(/\/+$/u, '');
    const releaseUrl = `https://github.com/${repo}/releases/tag/${tagInfo.tag}`;
    const parsedNotes = parseReleaseNotes(notesMarkdown);
    const assets = summarizeAssets(manifest);
    const taglines = loadBrandTaglines(root);

    const ctx = {tagInfo, date, parsedNotes, assets, releaseUrl, repo, docsUrl: cleanDocsUrl, taglines};
    const channels = {
        [CHANNEL_FILES.docsChangelog]: buildDocsChangelog(ctx),
        [CHANNEL_FILES.githubDiscussion]: buildGitHubDiscussion(ctx),
        [CHANNEL_FILES.communityNotice]: buildCommunityNotice(ctx),
        [CHANNEL_FILES.socialPosts]: buildSocialPosts(ctx),
    };

    return {
        schemaVersion: 1,
        tag: tagInfo.tag,
        version: tagInfo.version,
        prerelease: tagInfo.prerelease,
        date,
        repository: repo,
        releaseUrl,
        docsUrl: cleanDocsUrl,
        highlightCount: parsedNotes.highlights.length,
        assetCount: assets.length,
        channels,
    };
}

export function writeAnnouncements(bundle, outDir) {
    const resolvedDir = path.resolve(outDir);
    mkdirSync(resolvedDir, {recursive: true});
    const written = [];
    for (const [filename, content] of Object.entries(bundle.channels)) {
        const targetPath = path.join(resolvedDir, filename);
        writeFileSync(targetPath, content, 'utf8');
        written.push(targetPath);
    }
    return written;
}

export function formatSummaryMarkdown(bundle, writtenFiles = []) {
    const lines = [
        `## Release Announcements Generated — \`${bundle.tag}\``,
        '',
        `- **Version**: \`${bundle.version}\` (${bundle.prerelease ? 'prerelease' : 'stable'})`,
        `- **Date**: ${bundle.date}`,
        `- **Highlights parsed**: ${bundle.highlightCount}`,
        `- **Manifest assets**: ${bundle.assetCount}`,
        `- **Release URL**: ${bundle.releaseUrl}`,
        '',
        '### Generated Channels',
        '',
    ];
    for (const name of Object.keys(bundle.channels)) {
        lines.push(`- \`${name}\` (${bundle.channels[name].length} chars)`);
    }
    if (writtenFiles.length > 0) {
        lines.push('', '### Written Files', '');
        for (const file of writtenFiles) {
            lines.push(`- \`${file}\``);
        }
    }
    lines.push('');
    return lines.join('\n');
}

export function main(argv = process.argv.slice(2)) {
    const options = parseArgs(argv);
    if (options.help) {
        console.log(getHelpText());
        return 0;
    }

    let notesMarkdown = '';
    if (options.notes) {
        const notesPath = path.resolve(options.notes);
        if (!existsSync(notesPath)) {
            throw new Error(`Release notes file not found: ${notesPath}`);
        }
        notesMarkdown = readFileSync(notesPath, 'utf8');
    }

    let manifest = null;
    if (options.manifest) {
        const manifestPath = path.resolve(options.manifest);
        if (!existsSync(manifestPath)) {
            throw new Error(`Release manifest file not found: ${manifestPath}`);
        }
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    }

    const bundle = generateAnnouncements({
        notesMarkdown,
        manifest,
        tag: options.tag,
        date: options.date || new Date().toISOString().slice(0, 10),
        repo: options.repo,
        docsUrl: options.docsUrl,
        root: options.root,
    });

    const written = (!options.dryRun && options.outDir)
        ? writeAnnouncements(bundle, options.outDir)
        : [];

    if (options.json) {
        console.log(JSON.stringify({...bundle, dryRun: options.dryRun, written}, null, 2));
    } else {
        console.log(formatSummaryMarkdown(bundle, written));
    }
    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    try {
        process.exitCode = main();
    } catch (error) {
        console.error(`[generate-announcements] ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
        process.exitCode = 1;
    }
}
