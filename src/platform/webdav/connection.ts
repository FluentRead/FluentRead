/**
 * @file src/platform/webdav/connection.ts
 * 文件职责：规范化 WebDAV 连接并把应用密码保存在后台专属加密配置仓库。
 * 主要内容：校验目录、备份子目录和凭据；为新设置的 Koofr 挂载列表选择可写的个人目录；保留已有连接，按修订号防止多页覆盖。
 * 模块边界：不访问服务器，不导出完整配置；记录独立于配置快照，因此连接凭据不会进入云备份。
 */
import {CloudSyncError, type CloudSyncSession} from '@/src/core/config/cloudSync';
import type {ConfigStoragePort} from '@/src/platform/storage/configStorage';

export const WEBDAV_CONNECTION_KEY = 'local:webdavBackupConnection';
export const WEBDAV_SYNC_STATE_KEY = 'local:webdavEncryptedSyncState';
export const WEBDAV_DEFAULT_BACKUP_PATH = 'FluentRead/';
export type WebDavErrorCode = 'url' | 'path' | 'credentials' | 'insecure' | 'missing' | 'changed' | 'auth' | 'forbidden' | 'notFound' | 'locked' | 'quota' | 'conflict' | 'etag' | 'network' | 'timeout' | 'tooLarge' | 'invalidDav' | 'http' | 'encryptedOnly' | 'verify';
export class WebDavError extends CloudSyncError {
    constructor(readonly code: WebDavErrorCode, readonly status?: number) {super(`WebDAV ${code}`);}
}
export interface WebDavConnection {url: string; backupPath?: string; username: string; password: string; allowInsecure: boolean; revision: string}
export interface WebDavConnectionSummary {url: string; backupPath?: string; username: string; allowInsecure: boolean; hasPassword: boolean; revision: string}
export interface WebDavConnectionInput {url?: unknown; backupPath?: unknown; username?: unknown; password?: unknown; allowInsecure?: unknown; revision?: unknown}

export function normalizeWebDavBackupPath(value: unknown): string {
    if (value === undefined) return WEBDAV_DEFAULT_BACKUP_PATH;
    if (typeof value !== 'string' || value.length > 4096 || /[\\\x00-\x1f\x7f?#]/u.test(value)) throw new WebDavError('path');
    const path = value.trim().replace(/\/+$/u, '');
    if (!path) return '';
    const parts = path.split('/');
    if (parts.length > 16) throw new WebDavError('path');
    let decodedLength = -1;
    try {
        const encoded = parts.map(part => {
            const decoded = decodeURIComponent(part);
            decodedLength += decoded.length + 1;
            if (decodedLength > 1024) throw new WebDavError('path');
            if (!decoded || decoded === '.' || decoded === '..' || /[/\\\x00-\x1f\x7f]/u.test(decoded)) throw new WebDavError('path');
            return encodeURIComponent(decoded);
        }).join('/') + '/';
        if (encoded.length > 4096) throw new WebDavError('path');
        return encoded;
    } catch {throw new WebDavError('path');}
}

export function normalizeWebDavUrl(value: unknown, allowInsecure = false): string {
    if (typeof value !== 'string' || value.length > 4096 || !value.trim() || /[\\\x00-\x1f\x7f]/u.test(value)) throw new WebDavError('url');
    let url: URL;
    try {url = new URL(value.trim());} catch {throw new WebDavError('url');}
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || /%(?:2f|5c|00|0a|0d)/iu.test(url.pathname)) throw new WebDavError('url');
    if (url.protocol === 'http:' && !allowInsecure) throw new WebDavError('insecure');
    url.pathname = url.pathname.replace(/\/+$/u, '') + '/';
    return url.href;
}
function normalizeWebDavConnection(input: WebDavConnectionInput, previous: WebDavConnection | null): Omit<WebDavConnection, 'revision'> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new WebDavError('credentials');
    if (input.revision !== (previous?.revision ?? null)) throw new WebDavError('changed');
    const allowInsecure = input.allowInsecure === true;
    const url = normalizeWebDavUrl(input.url, allowInsecure);
    const backupPath = normalizeWebDavBackupPath(input.backupPath === undefined ? previous?.backupPath : input.backupPath);
    if (typeof input.username !== 'string' || !input.username.trim() || input.username.length > 512 || /[:\x00-\x1f\x7f]/u.test(input.username)) throw new WebDavError('credentials');
    const username = input.username.trim();
    const password = input.password === '' && previous?.url === url && previous.username === username ? previous.password : input.password;
    if (typeof password !== 'string' || !password || password.length > 4096 || /[\x00-\x1f\x7f]/u.test(password)) throw new WebDavError('credentials');
    return {url, backupPath, username, password, allowInsecure};
}
export function parseWebDavConnection(input: WebDavConnectionInput, previous: WebDavConnection | null): WebDavConnection {
    const connection = normalizeWebDavConnection(input, previous);
    // Koofr 的 /dav/ 只列出挂载点。新设置的默认路径从个人目录开始，旧连接和自定义挂载仍使用原路径。
    if (connection.url === 'https://app.koofr.net/dav/' && connection.url !== previous?.url
        && (!connection.backupPath || connection.backupPath === WEBDAV_DEFAULT_BACKUP_PATH)) {
        connection.url = 'https://app.koofr.net/dav/Koofr/';
    }
    return {...connection, revision: crypto.randomUUID()};
}
export function webDavConnectionSummary(value: WebDavConnection | null): WebDavConnectionSummary | null {
    return value ? {url: value.url, backupPath: value.backupPath ?? WEBDAV_DEFAULT_BACKUP_PATH, username: value.username, allowInsecure: value.allowInsecure, hasPassword: Boolean(value.password), revision: value.revision} : null;
}
export function createWebDavConnectionStore(storage: Pick<ConfigStoragePort, 'getItem' | 'setItem' | 'removeItem'>) {
    return {
        async read(): Promise<WebDavConnection | null> {
            const value = await storage.getItem<WebDavConnection>(WEBDAV_CONNECTION_KEY);
            if (!value) return null;
            // 仓库中损坏的数据必须停止操作，不能退回匿名请求或默认地址。
            if (typeof value.revision !== 'string' || !value.revision) throw new WebDavError('credentials');
            return {...normalizeWebDavConnection(value, value), revision: value.revision};
        },
        write: (value: WebDavConnection) => storage.setItem(WEBDAV_CONNECTION_KEY, value),
        remove: () => storage.removeItem(WEBDAV_CONNECTION_KEY),
    };
}
export function webDavAccountId(connection: Pick<WebDavConnection, 'url' | 'backupPath' | 'username'>): string {
    return `webdav:${connection.url}${connection.backupPath ?? WEBDAV_DEFAULT_BACKUP_PATH}:${connection.username}`;
}
export function isLegacyWebDavAccountId(storedAccountId: string, connection: Pick<WebDavConnection, 'revision'>): boolean {
    return storedAccountId === `webdav:${connection.revision}`;
}
export interface WebDavSession extends CloudSyncSession {connection: WebDavConnection}
export function createWebDavSession(connection: WebDavConnection, current: () => Promise<WebDavConnection | null>): WebDavSession {
    const bytes = new TextEncoder().encode(`${connection.username}:${connection.password}`);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const authorization = `Basic ${btoa(binary)}`;
    return {
        connection,
        account: {id: webDavAccountId(connection), email: `${connection.username} · ${new URL(connection.url).host}`},
        async request(operation) {
            if ((await current())?.revision !== connection.revision) throw new WebDavError('changed');
            return operation(authorization);
        },
    };
}
