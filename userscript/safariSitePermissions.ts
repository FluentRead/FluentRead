/**
 * @file userscript/safariSitePermissions.ts
 * 文件职责：为 userscript 构建提供 Safari 主机权限模块的空实现桩，避免扩展专属权限逻辑进入油猴产物。
 * 主要内容：导出与 src/platform/browser/safariSitePermissions.ts 同名的空函数，供静态依赖在构建期替换并裁剪。
 * 模块边界：仅用于 userscript Vite 别名替换；扩展构建始终使用真实 Safari 权限模块。
 */
export type SafariOriginAccessStatus = 'granted' | 'missing' | 'invalid' | 'unavailable';

export const toOriginMatchPattern = (): null => null;
export const getOriginDisplayHost = (): string => '';
export const hasSafariOriginAccess = (): Promise<SafariOriginAccessStatus> => Promise.resolve('granted');
export const requestSafariOriginAccess = (): Promise<boolean> => Promise.resolve(true);
export const subscribeSafariOriginAccessChanges = (): (() => void) => () => undefined;
