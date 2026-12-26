/**
 * @file public/popup-startup.js
 * 文件职责：在 Popup HTML 解析阶段同步恢复非敏感外观画布提示并唤醒后台，使后台初始化与界面模块加载并行。
 * 主要内容：固定皮肤或当日有效的每日随机模式下在首帧绘制前恢复缓存皮肤、宽度与明暗背景色以消除白屏/加载页闪烁；每次随机或跨日过期缓存同步明暗极性与中性启动背景色跳过旧皮肤画布以避免错肤或错明暗闪屏，并请求引导提示（兼容 Firefox Promise 与 Chromium callback API）；任意 iframe 均跳过，等待模块入口授权。
 * 模块边界：无框架依赖、不读写敏感配置或业务快照、不挂载界面；外观提示经严格格式校验且最终由 mount.ts 按权威配置覆盖，未经授权的嵌入页不唤醒配置入口。
 */
(() => {
    const globals = globalThis;
    if (globals.parent && globals.parent !== globals) return;
    try {
        const root = globals.document?.documentElement;
        const raw = root && globals.localStorage?.getItem('fluentread:popup-startup-appearance');
        if (raw) {
            const hint = JSON.parse(raw);
            const mode = hint?.mode === 'random-daily' || hint?.mode === 'random-each' ? hint.mode : 'fixed';
            const now = new Date();
            const today = `${String(now.getFullYear()).padStart(4, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
            const canApplySkin = mode === 'fixed' || (mode === 'random-daily' && hint?.dailyDate === today);
            const theme = hint?.theme === 'dark' || hint?.theme === 'light' || hint?.theme === 'auto' ? hint.theme : 'auto';
            const baseDark = theme === 'dark'
                || (theme === 'auto' && Boolean(globals.matchMedia?.('(prefers-color-scheme: dark)')?.matches));
            if (canApplySkin) {
                const skin = typeof hint?.skin === 'string' && /^[a-z0-9-]+$/u.test(hint.skin) ? hint.skin : '';
                const skinKind = hint?.skinKind === 'craft' || hint?.skinKind === 'default' ? hint.skinKind : '';
                const width = typeof hint?.width === 'number' && Number.isInteger(hint.width) && hint.width >= 260 && hint.width <= 520 ? hint.width : 0;
                const dark = hint?.darkOnly === true || baseDark;
                const bg = dark ? hint?.bgDark : hint?.bgLight;
                if (skin && skinKind && width) {
                    root.dataset.interfaceSkin = skin;
                    root.dataset.interfaceSkinKind = skinKind;
                    root.style.setProperty('--interface-popup-width', `${width}px`);
                    if (typeof bg === 'string' && /^#[0-9a-fA-F]{3,8}$/u.test(bg)) {
                        root.style.setProperty('--popup-startup-bg', bg);
                    }
                    root.classList.toggle('dark', dark);
                    root.dataset.fluentreadStartupTheme = '1';
                }
            } else {
                root.style.setProperty('--popup-startup-bg', baseDark ? '#14171c' : '#ffffff');
                root.classList.toggle('dark', baseDark);
                root.dataset.fluentreadStartupTheme = '1';
            }
        }
    } catch {
        // 无缓存或存储受限时保留默认启动背景，不能阻断预唤醒或模块加载。
    }
    try {
        const head = globals.document?.head;
        if (head && typeof globals.document.createElement === 'function' && !globals.document.getElementById?.('fr-popup-startup-center')) {
            const style = globals.document.createElement('style');
            style.id = 'fr-popup-startup-center';
            style.textContent = 'html[data-popup-root]:has(#app > .popup-startup, #app > .popup-startup-recovery){width:100%;min-width:var(--interface-popup-width,320px);min-height:max(460px,100vh)}'
                + 'html[data-popup-root]:has(#app > .popup-startup, #app > .popup-startup-recovery) body.popup-page,'
                + 'html[data-popup-root]:has(#app > .popup-startup, #app > .popup-startup-recovery) #app{width:100%;min-height:max(460px,100vh)}'
                + 'html[data-popup-root] .popup-startup,html[data-popup-root] .popup-startup-recovery{min-height:max(460px,100vh);width:100%;box-sizing:border-box}';
            head.appendChild(style);
        }
    } catch {
        // 样式注入失败不影响默认占位与预唤醒。
    }
    const vmStorageKey = 'fr_popup_vm_v1';
    const browserSession = globals.browser?.storage?.session;
    const chromeSession = globals.chrome?.storage?.session;
    try {
        if (typeof browserSession?.get === 'function') {
            globals.__fluentReadPopupVmRead = Promise.resolve(browserSession.get(vmStorageKey))
                .then(result => (result && typeof result === 'object' ? result[vmStorageKey] : undefined))
                .catch(() => undefined);
            return;
        }
        if (typeof chromeSession?.get === 'function') {
            const chromeRuntime = globals.chrome?.runtime;
            globals.__fluentReadPopupVmRead = new Promise(resolve => {
                let settled = false;
                const finish = value => {
                    if (settled) return;
                    settled = true;
                    resolve(value && typeof value === 'object' ? value[vmStorageKey] : undefined);
                };
                const maybePromise = chromeSession.get(vmStorageKey, result => {
                    if (chromeRuntime?.lastError) {
                        finish(undefined);
                        return;
                    }
                    finish(result);
                });
                if (maybePromise && typeof maybePromise.then === 'function') {
                    maybePromise.then(finish, () => finish(undefined));
                }
            }).catch(() => undefined);
            return;
        }
    } catch {
        // storage.session 不可用时安全回落至既有 popupStartup 预唤醒。
    }
    const message = {type: 'popupStartup'};
    const markWarmupFailed = () => {
        globals.__fluentReadPopupWarmupFailed = true;
    };
    try {
        if (globals.browser?.runtime) {
            globals.__fluentReadPopupWarmup = Promise.resolve(globals.browser.runtime.sendMessage(message))
                .catch(() => {
                    markWarmupFailed();
                    return undefined;
                });
        } else if (globals.chrome?.runtime) {
            const runtime = globals.chrome.runtime;
            globals.__fluentReadPopupWarmup = new Promise(resolve => {
                runtime.sendMessage(message, response => {
                    if (runtime.lastError) {
                        markWarmupFailed();
                        resolve(undefined);
                        return;
                    }
                    resolve(response);
                });
            }).catch(() => {
                markWarmupFailed();
                return undefined;
            });
        }
    } catch {
        markWarmupFailed();
        // 正常配置读取负责失败回退，预唤醒不能阻断 HTML 或模块加载。
    }
})();
