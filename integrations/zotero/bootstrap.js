/**
 * @file integrations/zotero/bootstrap.js
 * 文件职责：连接 Zotero 的插件生命周期与构建后的独立原生模块。
 * 主要内容：运行时注册专属 chrome 路径，加载打包脚本，失败回滚并在停用/升级/卸载时清理注册、缓存与凭据。
 * 模块边界：不包含产品逻辑、不加载远程代码；仅管理本 XPI 内的原生入口。
 */
var fluentreadChrome;
var fluentreadModule;

const FLUENTREAD_ADDON_UNINSTALL = 6;
const FLUENTREAD_ADDON_UPGRADE = 7;
const FLUENTREAD_ADDON_DOWNGRADE = 8;

async function startup(data, reason) {
    const rawRootURI = data?.rootURI || data?.resourceURI?.spec;
    if (!rawRootURI || typeof rawRootURI !== 'string') {
        throw new Error('FluentRead for Zotero: missing rootURI in bootstrap data');
    }
    const rootURI = rawRootURI.endsWith('/') ? rawRootURI : rawRootURI + '/';
    const startupService = Components.classes['@mozilla.org/addons/addon-manager-startup;1']
        .getService(Components.interfaces.amIAddonManagerStartup);
    fluentreadChrome = startupService.registerChrome(Services.io.newURI(rootURI + 'manifest.json'), [
        ['content', 'fluentread', 'content/'],
        ['locale', 'fluentread', 'zh-CN', 'locale/zh-CN/'],
        ['locale', 'fluentread', 'en-US', 'locale/en-US/'],
    ]);
    try {
        Services.scriptloader.loadSubScript(rootURI + 'content/native.js', globalThis);
        fluentreadModule = globalThis.FluentReadZotero;
        if (!fluentreadModule || typeof fluentreadModule.startup !== 'function') {
            throw new Error('FluentRead for Zotero: native module failed to initialize');
        }
        await fluentreadModule.startup({...data, rootURI}, reason);
    } catch (error) {
        try {await fluentreadModule?.shutdown?.(data, reason);} catch { /* ignore secondary rollback error */ }
        fluentreadModule = null;
        try {delete globalThis.FluentReadZotero;} catch { globalThis.FluentReadZotero = undefined; }
        try {fluentreadChrome?.destruct();} catch { /* ignore destruct error */ }
        fluentreadChrome = null;
        throw error;
    }
}
async function shutdown(data, reason) {
    try {
        await fluentreadModule?.shutdown?.(data, reason);
    } finally {
        fluentreadModule = null;
        try {delete globalThis.FluentReadZotero;} catch { globalThis.FluentReadZotero = undefined; }
        try {fluentreadChrome?.destruct();} catch { /* ignore destruct error */ }
        fluentreadChrome = null;
    }
}
function onMainWindowLoad(data) {fluentreadModule?.onMainWindowLoad?.(data);}
function onMainWindowUnload(data) {fluentreadModule?.onMainWindowUnload?.(data);}
function install(data, reason) {
    try {Services.obs?.notifyObservers?.(null, 'startupcache-invalidate');} catch { /* ignore cache invalidation error */ }
}
async function uninstall(data, reason) {
    if (reason === FLUENTREAD_ADDON_UNINSTALL) {
        try {
            const profileDir = Services.dirsvc.get('ProfD', Components.interfaces.nsIFile).path;
            await IOUtils.remove(PathUtils.join(profileDir, 'fluentread', 'credentials.json'), {ignoreAbsent: true});
        } catch { /* ignore credential cleanup error during uninstall */ }
    }
}
