/**
 * @file src/app/background/personalCorrectionRuntime.ts
 * 文件职责：将个人校订接入唯一后台消息路由和现有加密存储。
 * 主要内容：验证扩展发送者与服务端推导的网页/视频规范材料身份、阻止无痕窗口读写，显式开启后才复用或保存，处理单条及有界批量查询与 CRUD/项目动作，并通过共享网页接收者端口发送无正文失效广播。
 * 模块边界：只装配独立服务和消息端口，不重写翻译调度、不读取 DOM、不信任内容脚本自报材料地址、也不污染公共 provider 缓存。
 */
import browser from 'webextension-polyfill';
import {configStorage} from '@/src/platform/storage/configStorageRuntime';
import {config, configReady} from '@/src/services/config/store';
import {PersonalCorrectionRepository} from '@/src/platform/storage/personalCorrectionRepository';
import {PersonalCorrectionService} from '@/src/services/personal-corrections/service';
import {PERSONAL_CORRECTIONS_CHANGED, PERSONAL_CORRECTIONS_MESSAGE, type PersonalCorrectionMessage} from '@/src/services/personal-corrections/protocol';
import {
    PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT,
    canonicalVideoIdentityFromUrl,
    createMaterialId,
    createVideoMaterialId,
    correctionMaterialId,
    PersonalCorrectionError,
    validateCorrectionInput,
    validateCorrectionQuery,
} from '@/src/core/personal-corrections/public';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import type {TabBroadcastRuntime} from './tabBroadcast';

export interface PersonalCorrectionContext {sender?: {id?: string; url?: string; tab?: {id?: number; incognito?: boolean}}}
export interface PersonalCorrectionRuntimeDependencies {
    service: PersonalCorrectionService;
    ready?: Promise<void>;
    extensionId: string;
    isExtensionUrl(url: string): boolean;
    privateContext(): boolean;
    enabled(): boolean;
    changed(): Promise<void>;
}

const UNDO_TOKEN_OWNERS_LIMIT = 64;

export function createPersonalCorrectionHandler<TContext extends PersonalCorrectionContext>(dependencies: PersonalCorrectionRuntimeDependencies): BackgroundMessageHandler<TContext, PersonalCorrectionMessage> {
    const undoTokenOwners = new Map<string, Set<string> | 'extension'>();
    const rememberUndoToken = (token: string, owners: Set<string> | null) => {
        if (!token) return;
        undoTokenOwners.delete(token);
        undoTokenOwners.set(token, owners ? new Set(owners) : 'extension');
        if (undoTokenOwners.size > UNDO_TOKEN_OWNERS_LIMIT) {
            undoTokenOwners.delete(undoTokenOwners.keys().next().value!);
        }
    };
    return {
        type: PERSONAL_CORRECTIONS_MESSAGE,
        async handle(message, context) {
            try {
                if (message.type !== PERSONAL_CORRECTIONS_MESSAGE) throw new PersonalCorrectionError('个人校订消息无效');
                const sender = context.sender;
                if (!sender || sender.id !== dependencies.extensionId || typeof sender.url !== 'string' || sender.tab?.incognito || dependencies.privateContext()) throw new PersonalCorrectionError('当前上下文无法访问个人校订');
                const extensionPage = dependencies.isExtensionUrl(sender.url);
                if (!extensionPage && (!Number.isInteger(sender.tab?.id) || (sender.tab!.id as number) < 0)) throw new PersonalCorrectionError('个人校订发送者无效');
                let allowedMaterialIds: Set<string> | null = null;
                if (!extensionPage) {
                    const ids = new Set<string>([createMaterialId(sender.url)]);
                    const videoIdentity = canonicalVideoIdentityFromUrl(sender.url);
                    if (videoIdentity) ids.add(createVideoMaterialId(videoIdentity));
                    allowedMaterialIds = ids;
                }
                if (dependencies.ready) await dependencies.ready;
                const assertMaterial = (value: unknown) => {
                    const id = correctionMaterialId(value);
                    if (allowedMaterialIds && !allowedMaterialIds.has(id)) throw new PersonalCorrectionError('校订材料与当前页面不一致');
                    return id;
                };
                const assertEnabled = () => {
                    if (!dependencies.enabled()) throw new PersonalCorrectionError('个人校订已关闭，请先在设置中开启');
                };
                let data: unknown;
                let changed = false;
                switch (message.action) {
                    case 'lookup': {
                        const query = validateCorrectionQuery(message.query); assertMaterial(query.materialId);
                        data = {suggestions: [], conflicts: []};
                        if (dependencies.enabled()) {
                            const match = await dependencies.service.lookup(query);
                            if (dependencies.enabled()) data = match;
                        }
                        break;
                    }
                    case 'lookupBatch': {
                        if (!Array.isArray(message.queries) || message.queries.length > PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT) {
                            throw new PersonalCorrectionError(`批量校订查询最多支持 ${PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT} 条`);
                        }
                        const queries = message.queries.map(item => {
                            const query = validateCorrectionQuery(item);
                            assertMaterial(query.materialId);
                            return query;
                        });
                        const empty = queries.map(() => ({suggestions: [], conflicts: []}));
                        data = empty;
                        if (dependencies.enabled() && queries.length > 0) {
                            const exactOnly = message.exactOnly === true;
                            const matches = await dependencies.service.lookupBatch(queries, exactOnly ? {exactOnly: true} : undefined);
                            if (dependencies.enabled()) data = matches;
                        }
                        break;
                    }
                    case 'list': {
                        const state = await dependencies.service.list();
                        if (!allowedMaterialIds) {
                            data = state;
                        } else {
                            const memberships = state.memberships.filter(entry => allowedMaterialIds.has(entry.materialId));
                            const allowedProjectIds = new Set(memberships.map(entry => entry.projectId));
                            const entries = state.entries.filter(entry => (
                                entry.scope.kind === 'material'
                                    ? allowedMaterialIds.has(entry.scope.id)
                                    : allowedProjectIds.has(entry.scope.id)
                            ));
                            data = {...state, entries, memberships};
                        }
                        break;
                    }
                    case 'save': {
                        const input = validateCorrectionInput(message.input);
                        assertEnabled();
                        if (input.scope.kind === 'material') assertMaterial(input.scope.id);
                        if (allowedMaterialIds && (input.scope.kind === 'project' || input.id)) {
                            const {entries, memberships} = await dependencies.service.list();
                            assertEnabled();
                            const hasProjectAccess = (projectId: string) => memberships.some(
                                entry => allowedMaterialIds.has(entry.materialId) && entry.projectId === projectId,
                            );
                            if (input.scope.kind === 'project' && !hasProjectAccess(input.scope.id)) {
                                throw new PersonalCorrectionError('请先明确选择当前材料的校订项目');
                            }
                            if (input.id) {
                                const existing = entries.find(record => record.id === input.id);
                                if (existing) {
                                    if (existing.scope.kind === 'material') assertMaterial(existing.scope.id);
                                    else if (!hasProjectAccess(existing.scope.id)) {
                                        throw new PersonalCorrectionError('请先明确选择当前材料的校订项目');
                                    }
                                }
                            }
                        }
                        const saved = await dependencies.service.save(input);
                        rememberUndoToken(saved.undoToken, allowedMaterialIds);
                        data = saved; changed = true; break;
                    }
                    case 'remove': {
                        if (allowedMaterialIds) {
                            const {entries, memberships} = await dependencies.service.list();
                            const existing = entries.find(record => record.id === message.id);
                            if (existing) {
                                if (existing.scope.kind === 'material') assertMaterial(existing.scope.id);
                                else if (!memberships.some(entry => allowedMaterialIds.has(entry.materialId) && entry.projectId === existing.scope.id)) {
                                    throw new PersonalCorrectionError('请先明确选择当前材料的校订项目');
                                }
                            }
                        }
                        const removed = await dependencies.service.remove(message.id as string, message.expectedRevision as number);
                        rememberUndoToken(removed.undoToken, allowedMaterialIds);
                        data = removed; changed = true; break;
                    }
                    case 'undo': {
                        const token = typeof message.token === 'string' ? message.token : '';
                        if (allowedMaterialIds) {
                            const owner = undoTokenOwners.get(token);
                            if (!owner || owner === 'extension' || ![...owner].some(id => allowedMaterialIds.has(id))) {
                                throw new PersonalCorrectionError('无法撤销其他页面的个人校订');
                            }
                        }
                        data = await dependencies.service.undo(message.token as string);
                        undoTokenOwners.delete(token);
                        changed = true; break;
                    }
                    case 'createProject': {
                        if (allowedMaterialIds) assertEnabled();
                        data = await dependencies.service.createProject(message.label as string); changed = true; break;
                    }
                    case 'selectProject': data = await dependencies.service.selectProject(assertMaterial(message.materialId), message.projectId as string | null); changed = true; break;
                    default: throw new PersonalCorrectionError('个人校订操作无效');
                }
                if (changed) void dependencies.changed().catch(() => undefined);
                return {success: true, data};
            } catch (error) {
                return {success: false, error: error instanceof PersonalCorrectionError ? error.message : '个人校订操作未完成，请稍后重试'};
            }
        },
    };
}
export function createPersonalCorrectionRuntimeHandlers<TContext extends PersonalCorrectionContext>(
    tabBroadcast: Pick<TabBroadcastRuntime, 'broadcastTabMessage'>,
): Array<BackgroundMessageHandler<TContext>> {
    const notifyChanged = async () => {
        const message = {type: PERSONAL_CORRECTIONS_CHANGED};
        await tabBroadcast.broadcastTabMessage(message);
        await browser.runtime.sendMessage(message).catch(() => undefined);
    };
    const service = new PersonalCorrectionService(new PersonalCorrectionRepository(configStorage, () => {
        void notifyChanged().catch(() => undefined);
    }));
    return [createPersonalCorrectionHandler<TContext>({service, ready: configReady, extensionId: browser.runtime.id,
        isExtensionUrl: url => url.startsWith(browser.runtime.getURL('/')),
        privateContext: () => Boolean(browser.extension.inIncognitoContext),
        enabled: () => config.on && config.personalCorrectionsEnabled === true,
        changed: notifyChanged,
    })];
}
