import {inflateGzipBase64} from './compression';

export type UserscriptCssScope = 'page' | 'options';

type ShadowRootUiOptions<T> = {
    name: string;
    position?: string;
    alignment?: string;
    zIndex?: number;
    mode?: ShadowRootMode;
    inheritStyles?: boolean;
    isolateEvents?: string[];
    css?: string;
    cssScope?: UserscriptCssScope;
    viewport?: boolean;
    scopeRoot?: boolean;
    onMount(container: HTMLElement): T;
    onRemove?(mounted?: T): void;
};

export interface ShadowRootContentScriptUi<T> {
    shadowHost: HTMLElement;
    shadow: ShadowRoot;
    uiContainer: HTMLElement;
    mounted?: T;
    mount(): void;
    remove(): void;
}

const SUSPENDED_CONTAINER_GUARD_CSS = ':host([data-fluent-read-ui-suspended="true"]) > [data-fluent-read-userscript-container] { display: none !important; visibility: hidden !important; pointer-events: none !important; }';

const pendingCssInflations: Partial<Record<UserscriptCssScope, Promise<string>>> = {};
const sharedSheetCache = new Map<string, {source: string; sheet: CSSStyleSheet}>();
const rewrittenCssCache = new Map<string, {source: string; text: string}>();
let guardSheetCache: CSSStyleSheet | null = null;

function rewriteRootToHost(css: string): string {
    return css.replace(/:root((?:(?:\.[\w-]+)|(?:\[[^\]]+\]))*)/gu, (_match, suffix: string) => (
        suffix ? `:host(${suffix})` : ':host'
    ));
}

function getScopedCssText(cacheKey: string, css: string, scopeRoot: boolean): string {
    if (!scopeRoot || !css) return css;
    const cached = rewrittenCssCache.get(cacheKey);
    if (cached && cached.source === css) return cached.text;
    const text = rewriteRootToHost(css);
    rewrittenCssCache.set(cacheKey, {source: css, text});
    return text;
}

/** 按需解压并缓存分层 userscript CSS：page 供轻量浮层，options 仅在打开完整设置中心时惰性解压。 */
export async function ensureUserscriptCss(scope: UserscriptCssScope = 'page'): Promise<string> {
    if (scope === 'options') {
        if (typeof globalThis.__fluentReadUserscriptOptionsCss === 'string') {
            return globalThis.__fluentReadUserscriptOptionsCss;
        }
        const compressed = globalThis.__fluentReadUserscriptOptionsCssCompressed;
        if (!compressed) return '';
        if (!pendingCssInflations.options) {
            pendingCssInflations.options = inflateGzipBase64(compressed)
                .then((css) => {
                    globalThis.__fluentReadUserscriptOptionsCss = css;
                    return css;
                })
                .finally(() => {
                    delete pendingCssInflations.options;
                });
        }
        return pendingCssInflations.options;
    }

    if (typeof globalThis.__fluentReadUserscriptCss === 'string') {
        return globalThis.__fluentReadUserscriptCss;
    }
    const compressed = globalThis.__fluentReadUserscriptCssCompressed;
    if (!compressed) return '';
    if (!pendingCssInflations.page) {
        pendingCssInflations.page = inflateGzipBase64(compressed)
            .then((css) => {
                globalThis.__fluentReadUserscriptCss = css;
                return css;
            })
            .finally(() => {
                delete pendingCssInflations.page;
            });
    }
    return pendingCssInflations.page;
}

function supportsAdoptedStyleSheets(shadow: ShadowRoot): boolean {
    return typeof CSSStyleSheet === 'function'
        && typeof CSSStyleSheet.prototype?.replaceSync === 'function'
        && 'adoptedStyleSheets' in shadow
        && Array.isArray(shadow.adoptedStyleSheets);
}

function getOrCreateSharedSheet(cacheKey: string, css: string, scopeRoot: boolean): CSSStyleSheet {
    const cached = sharedSheetCache.get(cacheKey);
    if (cached && cached.source === css) return cached.sheet;
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(getScopedCssText(cacheKey, css, scopeRoot));
    sharedSheetCache.set(cacheKey, {source: css, sheet});
    return sheet;
}

function getGuardStyleSheet(): CSSStyleSheet {
    if (!guardSheetCache) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(SUSPENDED_CONTAINER_GUARD_CSS);
        guardSheetCache = sheet;
    }
    return guardSheetCache;
}

async function installStyles(
    shadow: ShadowRoot,
    cssScope: UserscriptCssScope = 'page',
    localCss = '',
    scopeRoot = false,
): Promise<void> {
    const [pageCss, optionsCss] = cssScope === 'options'
        ? await Promise.all([ensureUserscriptCss('page'), ensureUserscriptCss('options')])
        : [await ensureUserscriptCss('page'), ''];

    if (supportsAdoptedStyleSheets(shadow)) {
        try {
            const sheets: CSSStyleSheet[] = [];
            if (pageCss) {
                sheets.push(getOrCreateSharedSheet(`page:${scopeRoot ? 'host' : 'raw'}`, pageCss, scopeRoot));
            }
            if (optionsCss) {
                sheets.push(getOrCreateSharedSheet(`options:${scopeRoot ? 'host' : 'raw'}`, optionsCss, scopeRoot));
            }
            if (localCss) {
                const localSheet = new CSSStyleSheet();
                localSheet.replaceSync(scopeRoot ? rewriteRootToHost(localCss) : localCss);
                sheets.push(localSheet);
            }
            sheets.push(getGuardStyleSheet());
            shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, ...sheets];
            return;
        } catch {
            // 某些隔离世界或旧内核声明了 CSSStyleSheet 但运行期拒绝构造，回退到 <style>。
        }
    }

    const parts = [
        pageCss ? getScopedCssText(`page:${scopeRoot ? 'host' : 'raw'}`, pageCss, scopeRoot) : '',
        optionsCss ? getScopedCssText(`options:${scopeRoot ? 'host' : 'raw'}`, optionsCss, scopeRoot) : '',
        localCss ? (scopeRoot ? rewriteRootToHost(localCss) : localCss) : '',
        SUSPENDED_CONTAINER_GUARD_CSS,
    ].filter(Boolean);
    if (!parts.length) return;
    const style = document.createElement('style');
    style.setAttribute('data-fluent-read-userscript-styles', 'true');
    style.textContent = parts.join('\n');
    shadow.appendChild(style);
}

/** 为单页 userscript runtime 提供兼容 WXT 契约的分层样式 Shadow UI 宿主。 */
export async function createShadowRootUi<T>(
    _ctx: unknown,
    options: ShadowRootUiOptions<T>,
): Promise<ShadowRootContentScriptUi<T>> {
    const shadowHost = document.createElement('div');
    shadowHost.setAttribute('data-fluent-read-userscript-host', options.name);
    // 用零尺寸固定宿主隔离网页布局；实际浮层由 ShadowRoot 子节点定位并接收事件。
    shadowHost.style.cssText = [
        'all: initial !important',
        'display: block !important',
        'position: fixed !important',
        'left: 0 !important',
        'top: 0 !important',
        options.viewport ? 'width: 100vw !important' : 'width: 0 !important',
        options.viewport ? 'height: 100vh !important; height: 100dvh !important' : 'height: 0 !important',
        options.viewport ? 'overflow: hidden !important' : 'overflow: visible !important',
        'pointer-events: auto !important',
        `z-index: ${options.zIndex ?? 2_147_483_647} !important`,
    ].join(';');

    const shadow = shadowHost.attachShadow({mode: options.mode || 'open'});
    await installStyles(shadow, options.cssScope || 'page', options.css, options.scopeRoot);
    const container = document.createElement('div');
    container.setAttribute('data-fluent-read-userscript-container', options.name);
    container.style.cssText = options.viewport
        ? 'all: initial; width: 100%; height: 100%; overflow: hidden; pointer-events: auto;'
        : 'all: initial; width: 0; height: 0; overflow: visible; pointer-events: auto;';
    shadow.appendChild(container);

    // 在 ShadowRoot 冒泡阶段阻断明确要求隔离的事件：先让内部控件（例如
    // Element Plus select）完成自己的键盘处理，再阻止事件穿过 Shadow DOM
    // 边界影响宿主页面。若在捕获阶段拦截，事件会在到达内部控件前就被截断。
    for (const eventName of options.isolateEvents || []) {
        shadow.addEventListener(eventName, (event) => event.stopPropagation());
    }

    // 每次挂载拥有独立令牌；外部 hook 可同步 remove/remount，旧调用不能清理新宿主。
    let mountOwner: {ready: boolean; value?: T} | undefined;
    const ui: ShadowRootContentScriptUi<T> = {
        shadowHost,
        shadow,
        uiContainer: container,
        mount() {
            if (mountOwner) return;
            const owner: {ready: boolean; value?: T} = {ready: false};
            mountOwner = owner;
            (document.documentElement || document.body).appendChild(shadowHost);
            try {
                const mounted = options.onMount(container);
                owner.value = mounted;
                owner.ready = true;
                if (mountOwner === owner) ui.mounted = mounted;
                // onMount 内已取消时，资源现在才返回；只释放这次取消挂载的返回值。
                else options.onRemove?.(mounted);
            } catch (error) {
                if (mountOwner === owner) {
                    mountOwner = undefined;
                    ui.mounted = undefined;
                    shadowHost.remove();
                }
                throw error;
            }
        },
        remove() {
            const owner = mountOwner;
            if (!owner) return;
            mountOwner = undefined;
            ui.mounted = undefined;
            try {
                // 尚在 onMount 中的返回值由 mount 完成后释放，避免先传 undefined 再重复清理。
                if (owner.ready) options.onRemove?.(owner.value);
            } finally {
                if (!mountOwner) shadowHost.remove();
            }
        },
    };
    return ui;
}
