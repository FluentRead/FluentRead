/**
 * @file src/core/config/cloudSync.ts
 * 文件职责：定义多供应商配置云备份共用的账号、会话、文件版本、供应商能力元数据与安全错误契约。
 * 主要内容：声明六类云同步供应商标识与能力表、账号身份隔离、强 ETag、内容核验与条件版本锁（如 Dropbox rev、Gist SHA、浏览器同步 revision）校验，以及只读能力和受控异常。
 * 模块边界：只声明纯类型、常量元数据与校验函数，不访问浏览器、配置存储或网络；各供应商实现具体会话和条件写入。
 */
export class CloudSyncError extends Error {}

export type CloudSyncProviderId =
    | 'google-drive'
    | 'webdav'
    | 'onedrive'
    | 'dropbox'
    | 'github-gist'
    | 'browser-sync';

export type CloudSyncAuthKind = 'oauth' | 'credentials' | 'native';

export type CloudSyncStorageVisibility =
    | 'hidden-app-data'
    | 'visible-app-folder'
    | 'secret-gist'
    | 'browser-profile-sync'
    | 'custom-server';

export interface CloudSyncProviderDescriptor {
    readonly id: CloudSyncProviderId;
    readonly authKind: CloudSyncAuthKind;
    readonly supportsAutoSync: boolean;
    readonly supportsLearningSync: boolean;
    readonly supportsQuotaTelemetry: boolean;
    readonly requireCustomPassphraseForSensitive: boolean;
    readonly storageVisibility: CloudSyncStorageVisibility;
    readonly crossBrowser: boolean;
}

export const CLOUD_SYNC_PROVIDER_IDS: readonly CloudSyncProviderId[] = [
    'google-drive',
    'onedrive',
    'dropbox',
    'github-gist',
    'browser-sync',
    'webdav',
] as const;

export const CLOUD_SYNC_PROVIDERS: Readonly<Record<CloudSyncProviderId, CloudSyncProviderDescriptor>> = Object.freeze({
    'google-drive': Object.freeze({
        id: 'google-drive',
        authKind: 'oauth',
        supportsAutoSync: false,
        supportsLearningSync: true,
        supportsQuotaTelemetry: false,
        requireCustomPassphraseForSensitive: false,
        storageVisibility: 'hidden-app-data',
        crossBrowser: false,
    }),
    'onedrive': Object.freeze({
        id: 'onedrive',
        authKind: 'oauth',
        supportsAutoSync: false,
        supportsLearningSync: true,
        supportsQuotaTelemetry: false,
        requireCustomPassphraseForSensitive: false,
        storageVisibility: 'visible-app-folder',
        crossBrowser: true,
    }),
    'dropbox': Object.freeze({
        id: 'dropbox',
        authKind: 'oauth',
        supportsAutoSync: false,
        supportsLearningSync: true,
        supportsQuotaTelemetry: false,
        requireCustomPassphraseForSensitive: false,
        storageVisibility: 'visible-app-folder',
        crossBrowser: true,
    }),
    'github-gist': Object.freeze({
        id: 'github-gist',
        authKind: 'credentials',
        supportsAutoSync: true,
        supportsLearningSync: true,
        supportsQuotaTelemetry: false,
        requireCustomPassphraseForSensitive: false,
        storageVisibility: 'secret-gist',
        crossBrowser: true,
    }),
    'browser-sync': Object.freeze({
        id: 'browser-sync',
        authKind: 'native',
        supportsAutoSync: true,
        supportsLearningSync: true,
        supportsQuotaTelemetry: true,
        requireCustomPassphraseForSensitive: true,
        storageVisibility: 'browser-profile-sync',
        crossBrowser: true,
    }),
    'webdav': Object.freeze({
        id: 'webdav',
        authKind: 'credentials',
        supportsAutoSync: true,
        supportsLearningSync: true,
        supportsQuotaTelemetry: false,
        requireCustomPassphraseForSensitive: false,
        storageVisibility: 'custom-server',
        crossBrowser: true,
    }),
});

export function isCloudSyncProviderId(value: unknown): value is CloudSyncProviderId {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CLOUD_SYNC_PROVIDERS, value);
}

export function getCloudSyncProviderDescriptor(id: CloudSyncProviderId): CloudSyncProviderDescriptor {
    return CLOUD_SYNC_PROVIDERS[id];
}

export interface CloudSyncAccount {id: string; email: string}
export interface CloudSyncSession {
    account: CloudSyncAccount;
    request<T>(operation: (credential: string) => Promise<T>, signal?: AbortSignal): Promise<T>;
}
export interface CloudSyncFile {
    id: string;
    version: string;
    modifiedTime: string;
    etag?: string;
    readOnly?: true;
    contentGuard?: true;
    /** 供应商显式支持基于非 ETag 版本号的条件写入/删除（如 Dropbox rev、GitHub Gist SHA、浏览器同步 revision）。 */
    conditionalVersion?: true;
    /** WebDAV 返回的无引号 ETag，仅在重新核对密文后原样用于条件请求，不作为标准强 ETag。 */
    unquotedEtag?: string;
}
export interface CloudSyncRemote {file: CloudSyncFile; content: string}

/** RFC 9110 强实体标识；弱标识和自算摘要不能用于服务器版本条件。 */
export function strongCloudEtag(value: string | null | undefined): string | undefined {
    return value && value.length <= 512 && /^"[\x21\x23-\x7e\x80-\xff]*"$/u.test(value) ? value : undefined;
}

/** 非 ETag 条件版本标识（如 Dropbox rev、GitHub Gist commit SHA、Browser Sync revision）。 */
export function isConditionalCloudVersion(value: string | null | undefined): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 256 && /^[\x21-\x7e]+$/u.test(value);
}

/** 内容核验与条件版本锁仅供显式声明兼容能力的供应商使用，readOnly 始终阻止覆盖或删除。 */
export function canMutateCloudFile(file: CloudSyncFile): boolean {
    return !file.readOnly && Boolean(
        strongCloudEtag(file.etag)
        || (file.contentGuard === true && /^[a-f0-9]{64}$/u.test(file.version))
        || (file.conditionalVersion === true && isConditionalCloudVersion(file.version)),
    );
}
