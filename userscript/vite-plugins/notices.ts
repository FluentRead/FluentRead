/**
 * @file userscript/vite-plugins/notices.ts
 * 文件职责：封装独立油猴脚本产物的第三方许可汇总、共享 MIT 去重、兼容层前导代码、重复注入守卫与 Dexie 全局注册检测。
 * 主要内容：提供许可注释归一化、入口包装函数与旧内核基础 polyfill 模板，供构建入口和单元测试共用。
 * 模块边界：纯构建期文本与元数据组装逻辑，不执行 Vite 构建流程，不参与浏览器运行时执行。
 */
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, resolve} from 'node:path';

// dexie 的官方入口以 Symbol.for('Dexie') 作为跨 realm 的单例注册表；该注册一旦进入油猴产物，
// 与宿主页面的 Dexie 副本撞上不同版本就会在入口处抛错。用产物文本兜底，防止别名将来被改坏。
const DEXIE_GLOBAL_REGISTRATION = /Symbol\s*\.\s*for\s*\(\s*(['"])Dexie\1\s*\)/u;

export function findDexieGlobalRegistration(code: string): boolean {
    return DEXIE_GLOBAL_REGISTRATION.test(code);
}

export const compatibilityPreludeStart = '/* FluentRead userscript compatibility prelude:start */';
export const compatibilityPreludeEnd = '/* FluentRead userscript compatibility prelude:end */';
export const executionGuardStart = '/* FluentRead userscript execution guard:start */';
export const executionGuardEnd = '/* FluentRead userscript execution guard:end */';

// Via 等旧内核可能缺少共享核心使用的基础方法；在单文件入口最前方注入小型兼容层。
export const compatibilityPrelude = `(function () {
    if (typeof Object.fromEntries !== 'function') {
        Object.defineProperty(Object, 'fromEntries', {
            configurable: true,
            writable: true,
            value: function (entries) {
                var result = {};
                Array.from(entries).forEach(function (entry) {
                    Object.defineProperty(result, entry[0], {
                        configurable: true,
                        enumerable: true,
                        writable: true,
                        value: entry[1]
                    });
                });
                return result;
            }
        });
    }
    if (typeof Promise.allSettled !== 'function') {
        Object.defineProperty(Promise, 'allSettled', {
            configurable: true,
            writable: true,
            value: function (values) {
                return Promise.all(Array.from(values, function (value) {
                    return Promise.resolve(value).then(function (fulfilledValue) {
                        return {status: 'fulfilled', value: fulfilledValue};
                    }, function (reason) {
                        return {status: 'rejected', reason: reason};
                    });
                }));
            }
        });
    }
    if (typeof Array.prototype.flatMap !== 'function') {
        Object.defineProperty(Array.prototype, 'flatMap', {
            configurable: true,
            writable: true,
            value: function (callback, thisArg) {
                if (this === null || this === undefined) throw new TypeError('Array.prototype.flatMap called on null or undefined');
                if (typeof callback !== 'function') throw new TypeError('flatMap callback must be a function');
                var source = Object(this);
                var numericLength = Number(source.length) || 0;
                var length = Math.min(Math.max(Math.floor(numericLength), 0), 9007199254740991);
                var result = [];
                for (var index = 0; index < length; index += 1) {
                    if (!(index in source)) continue;
                    var mapped = callback.call(thisArg, source[index], index, source);
                    if (!Array.isArray(mapped)) {
                        result.push(mapped);
                        continue;
                    }
                    for (var mappedIndex = 0; mappedIndex < mapped.length; mappedIndex += 1) {
                        if (mappedIndex in mapped) result.push(mapped[mappedIndex]);
                    }
                }
                return result;
            }
        });
    }
}());`;

const mitPermissionStart = 'Permission is hereby granted';
const normalizeNotice = (text: string) => text.replace(/\s+/gu, ' ').trim();
const sharedMitMarker = '[Shared MIT terms below]';
const sharedMitTitle = 'Shared MIT permission and warranty terms for the references above:';

export function createUserscriptNoticeToolkit(root: string, metadata: string) {
    const unicodeNotice = `/*\n${fs.readFileSync(resolve(root, 'public/third-party-notices/unicode-17.0.0.txt'), 'utf8')}\n*/`;
    const serviceIconsLicense = fs.readFileSync(resolve(root, 'public/third-party-notices/lobe-icons-MIT.txt'), 'utf8');
    const tinycolorLicense = fs.readFileSync(resolve(root, 'public/third-party-notices/tinycolor-MIT.txt'), 'utf8');
    const serviceIconsNotice = `/*\n${serviceIconsLicense}\n*/`;
    const mitTermsOffset = tinycolorLicense.indexOf(mitPermissionStart);
    const mitTerms = mitTermsOffset < 0 ? '' : tinycolorLicense.slice(mitTermsOffset).trim();
    const sharedMitBlock = `/*\n${sharedMitTitle}\n${mitTerms}\n*/`;

    /** 仅在后续存在完整相同的 MIT 正文时共享图标授权；否则保留完整原文。 */
    function serviceIconsNoticeForBundle(thirdPartyNotices: string): string {
        const iconStart = serviceIconsLicense.indexOf(mitPermissionStart);
        if (iconStart < 0 || !mitTerms || !thirdPartyNotices.includes(sharedMitBlock)
            || normalizeNotice(serviceIconsLicense.slice(iconStart)) !== normalizeNotice(mitTerms)) {
            return serviceIconsNotice;
        }
        return `/*\n${serviceIconsLicense.slice(0, iconStart).trimEnd()}\n\n${sharedMitMarker}\n*/`;
    }

    /** 只迁移 DeepLX transport 的内联许可，完整相同的正文才能复用独立版已有的授权。 */
    function placeDeepLXRuntimeNotice(entryCode: string, thirdPartyNotices: string): {entryCode: string; thirdPartyNotices: string} {
        if (!mitTerms || !thirdPartyNotices.includes(sharedMitBlock)) return {entryCode, thirdPartyNotices};
        const notice = /\/\*! @license\s+MIT License\s+@deeplx\/core\s+[^*]+\*\//u.exec(entryCode)?.[0];
        const termsStart = notice?.indexOf(mitPermissionStart) ?? -1;
        if (!notice || termsStart < 0 || normalizeNotice(notice.slice(termsStart, -2)) !== normalizeNotice(mitTerms)) {
            return {entryCode, thirdPartyNotices};
        }
        const attribution = `${notice.slice(0, termsStart).trimEnd()}\n\n${sharedMitMarker}\n*/`;
        return {
            entryCode: entryCode.replace(notice, '\n'),
            thirdPartyNotices: thirdPartyNotices.replace(sharedMitBlock, () => `${attribution}\n${sharedMitBlock}`),
        };
    }

    function wrapUserscriptEntry(entryCode: string, bootstrapCode: string, thirdPartyNotices = ''): string {
        const placed = placeDeepLXRuntimeNotice(entryCode, thirdPartyNotices);
        return [
            metadata,
            unicodeNotice,
            serviceIconsNoticeForBundle(thirdPartyNotices),
            ...(placed.thirdPartyNotices ? [placed.thirdPartyNotices] : []),
            executionGuardStart,
            'if (!globalThis.__fluentReadUserscriptBootstrapped) {',
            bootstrapCode,
            placed.entryCode,
            '}',
            executionGuardEnd,
        ].join('\n');
    }

    function bundledLibraryNotices(moduleIds: readonly string[]): string {
        const packageRoots = new Set<string>();
        for (const id of moduleIds) {
            if (id.startsWith('\0')) continue;
            const match = /^(.*\/node_modules\/\.pnpm\/[^/]+\/node_modules\/)(@[^/]+\/[^/]+|[^/]+)/u.exec(id);
            if (match) packageRoots.add(`${match[1]}${match[2]}`);
        }
        // 紧凑执行器按这些锁定上游的 HTTP/重试合同实现；即使通用 SDK 已裁掉，仍保留来源许可。
        if (moduleIds.includes(resolve(root, 'src/providers/translation/ai-sdk/openai-http.ts'))) {
            const aiRoot = fs.realpathSync(resolve(root, 'node_modules/ai'));
            const aiRequire = createRequire(resolve(aiRoot, 'package.json'));
            packageRoots.add(aiRoot);
            packageRoots.add(fs.realpathSync(resolve(root, 'node_modules/@ai-sdk/openai-compatible')));
            for (const name of ['@ai-sdk/provider', '@ai-sdk/provider-utils']) {
                packageRoots.add(dirname(dirname(aiRequire.resolve(name))));
            }
        }
        // 仅合并 trim 后逐字相同的完整许可（含版权）；每个包的原始标题都保留，组按首次出现排序。
        const licenseGroups = new Map<string, string[]>();
        for (const packageRoot of [...packageRoots].sort()) {
            const manifest = JSON.parse(fs.readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as {
                name: string;
                version: string;
                license?: string;
                repository?: string | {url?: string};
            };
            const licenseFile = fs.readdirSync(packageRoot).find((name) => /^LICEN[CS]E(?:[.-].*)?$/iu.test(name));
            if (!manifest.license) throw new Error(`Missing bundled library license: ${manifest.name}`);
            const repository = typeof manifest.repository === 'string'
                ? manifest.repository
                : manifest.repository?.url;
            const licenseText = manifest.name === 'franc-min'
                ? fs.readFileSync(resolve(root, 'public/third-party-notices/franc-min-MIT.txt'), 'utf8').trim()
                : licenseFile
                    ? fs.readFileSync(resolve(packageRoot, licenseFile), 'utf8').trim()
                    : `License source: ${repository || `https://www.npmjs.com/package/${manifest.name}/v/${manifest.version}`}`;
            if (licenseText.includes('*/')) throw new Error(`Unsafe bundled library license comment: ${manifest.name}`);
            const heading = `${manifest.name} ${manifest.version} — ${manifest.license}`;
            const headings = licenseGroups.get(licenseText);
            if (headings) headings.push(heading);
            else licenseGroups.set(licenseText, [heading]);
        }
        let notices = [...licenseGroups].map(([licenseText, headings]) =>
            `/*\n${headings.join('\n')}\n${licenseText}\n*/`).join('\n');
        // 独立版包含不同版权及内嵌子依赖的同一 MIT 正文。分别共享双引号与单引号的
        // 完整版本，仅允许换行/空白差异；每个版权、来源和前后附加条款保留在原位置。
        if (!mitTerms) throw new Error('Canonical bundled MIT permission terms are missing');
        const variants = [
            {terms: mitTerms, marker: sharedMitMarker, title: sharedMitTitle, requireQuote: ''},
            {
                terms: mitTerms.replace(/"/gu, "'"),
                marker: '[Shared single-quoted MIT terms below]',
                title: 'Shared single-quoted MIT permission and warranty terms for the references above:',
                requireQuote: "'",
            },
        ];
        for (const variant of variants) {
            if (variant.requireQuote && !notices.includes(variant.requireQuote)) continue;
            const anchor = (variant.terms.match(/[A-Za-z0-9]{8,}/gu) ?? [])
                .sort((a, b) => b.length - a.length)[0];
            if (anchor) {
                const first = notices.indexOf(anchor);
                if (first < 0 || notices.indexOf(anchor, first + anchor.length) < 0) continue;
            }
            const escapedWords = variant.terms.split(/\s+/u).map(word => word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'));
            const repeatedTerms = new RegExp(escapedWords.join('\\s+'), 'gu');
            if ([...notices.matchAll(repeatedTerms)].length < 2) continue;
            notices = notices.replace(repeatedTerms, variant.marker) + `\n/*\n${variant.title}\n${variant.terms}\n*/`;
        }
        return notices;
    }

    return {wrapUserscriptEntry, bundledLibraryNotices};
}
