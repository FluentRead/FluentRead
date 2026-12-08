/**
 * @file src/core/context-menu/domain.ts
 * 文件职责：定义右键菜单的产品模型，把“用户右键了什么”映射为可创建的菜单结构，并按页面类型与翻译状态解析每一项的显示文案、可见性与点击动作。
 * 主要内容：声明选区、页面和图片三类右键场景的入口目录与出现条件；单入口保持一级直达，多入口自动收进品牌分组；按普通网页、PDF、扩展阅读页、不可翻译页及停用/翻译中/已翻译状态推导展示。 可核对的公开符号包括 ContextMenuBucket、ContextMenuActionId、ContextMenuPageKind、CONTEXT_MENU_ENTRIES、CONTEXT_MENU_BUCKET_CONTEXTS、resolveContextMenuEntryToggles、buildContextMenuPlan、resolveContextMenuPresentation。
 * 模块边界：本文件是纯数据推导，不调用 browser.contextMenus、不读取配置存储、不生成本地化文案；菜单生命周期由 app/background 编排，标题渲染由 presentation.ts 完成。
 */

/** 右键场景：每个场景单入口直达，多入口自动收进品牌子菜单。 */
export type ContextMenuBucket = 'selection' | 'page' | 'image';

export type ContextMenuActionId =
    | 'translateSelection'
    | 'translatePage'
    | 'translateArea'
    | 'translateImage'
    | 'toggleSite';

export type ContextMenuItemRole = 'standalone' | 'group' | 'child';

/** 页面能力分类：普通网页、在线 PDF、扩展文档阅读页或浏览器内部/不可翻译页。 */
export type ContextMenuPageKind = 'web' | 'pdf' | 'documentReader' | 'unsupported';

/** 菜单项文案状态：分组、翻译、翻译中停止、恢复原文、打开 PDF 阅读器或切换当前网站。 */
export type ContextMenuTitleState =
    | 'group'
    | 'siteDisabled'
    | 'translate'
    | 'translating'
    | 'restore'
    | 'openPdf'
    | 'disableSite'
    | 'enableSite';

export interface ContextMenuEntryDefinition {
    readonly id: ContextMenuActionId;
    readonly buckets: readonly ContextMenuBucket[];
    /** 未被用户显式设置时的默认可见性；图片入口由图片翻译设置单独持有。 */
    readonly defaultEnabled: boolean;
    /** 该动作是否会把内容译成目标语言，决定标题能否附带语言名。 */
    readonly translatesIntoTarget: boolean;
    /** 该动作是否拥有可提示的快捷键。 */
    readonly hasShortcut: boolean;
    /** 是否由右键菜单设置持有显示开关；图片入口的开关归图片翻译设置。 */
    readonly preferenceOwned: boolean;
}

/** 目录顺序即菜单显示顺序：先处理“我右键的这个东西”，再提供页面级动作，最后才是网站级开关。 */
export const CONTEXT_MENU_ENTRIES: readonly ContextMenuEntryDefinition[] = Object.freeze([
    Object.freeze({id: 'translateSelection', buckets: Object.freeze(['selection'] as const), defaultEnabled: true, translatesIntoTarget: true, hasShortcut: false, preferenceOwned: true}),
    Object.freeze({id: 'translateImage', buckets: Object.freeze(['image'] as const), defaultEnabled: true, translatesIntoTarget: true, hasShortcut: false, preferenceOwned: false}),
    Object.freeze({id: 'translatePage', buckets: Object.freeze(['page'] as const), defaultEnabled: true, translatesIntoTarget: true, hasShortcut: true, preferenceOwned: true}),
    Object.freeze({id: 'translateArea', buckets: Object.freeze(['page'] as const), defaultEnabled: false, translatesIntoTarget: true, hasShortcut: false, preferenceOwned: true}),
    Object.freeze({id: 'toggleSite', buckets: Object.freeze(['selection', 'page'] as const), defaultEnabled: false, translatesIntoTarget: false, hasShortcut: false, preferenceOwned: true}),
]) as readonly ContextMenuEntryDefinition[];

/** 三个场景的原生 contexts；不注册 link，避免链接图片同时命中全文和图片操作。 */
export const CONTEXT_MENU_BUCKET_CONTEXTS: Readonly<Record<ContextMenuBucket, readonly string[]>> = Object.freeze({
    selection: Object.freeze(['selection'] as const),
    page: Object.freeze(['page'] as const),
    image: Object.freeze(['image'] as const),
}) as Readonly<Record<ContextMenuBucket, readonly string[]>>;

const BUCKET_ORDER: readonly ContextMenuBucket[] = Object.freeze(['selection', 'page', 'image'] as const);

export type ContextMenuEntryToggles = Readonly<Record<ContextMenuActionId, boolean>>;

/** 用户显式设置过的入口偏好；未出现的入口沿用产品默认值。 */
export type ContextMenuEntryPreferences = Partial<Record<ContextMenuActionId, boolean>>;

/** 只接受已知入口的布尔值，避免旧配置或导入文件把无效键写回存储。 */
export function normalizeContextMenuEntryPreferences(value: unknown): ContextMenuEntryPreferences {
    const preferences: ContextMenuEntryPreferences = {};
    if (!value || typeof value !== 'object') return preferences;
    const source = value as Record<string, unknown>;
    for (const entry of CONTEXT_MENU_ENTRIES) {
        const preferred = source[entry.id];
        if (entry.preferenceOwned && typeof preferred === 'boolean') preferences[entry.id] = preferred;
    }
    return preferences;
}

/** 功能可用性：入口只在对应能力真正可用时出现，避免点了没有反应的菜单。 */
export interface ContextMenuFeatureAvailability {
    readonly selectionTranslation: boolean;
    readonly imageTranslation: boolean;
    readonly areaTranslation: boolean;
}

export interface ContextMenuDisplayOptions {
    readonly showTargetLanguage: boolean;
    readonly showShortcut: boolean;
}

export interface ContextMenuPageState {
    readonly isTranslated: boolean;
    readonly isSiteDisabled: boolean;
    /** 当前页全文翻译是否正在进行中；为 true 时将整页入口切换为“停止翻译”。 */
    readonly isTranslating?: boolean;
    /** 当前活动页的能力分类；缺省按普通网页处理。 */
    readonly pageKind?: ContextMenuPageKind;
}

export interface ContextMenuPlanItem {
    readonly menuItemId: string;
    readonly bucket: ContextMenuBucket;
    readonly role: ContextMenuItemRole;
    readonly action: ContextMenuActionId | null;
    /** 子菜单项所属的分组 ID；一级直达项与分组自身不包含此字段。 */
    readonly parentId?: string;
    readonly contexts: readonly string[];
}

export interface ContextMenuTitleDescriptor {
    readonly role: ContextMenuItemRole;
    readonly state: ContextMenuTitleState;
    readonly withTargetLanguage: boolean;
    readonly withShortcut: boolean;
}

export interface ContextMenuItemPresentation {
    readonly menuItemId: string;
    readonly visible: boolean;
    readonly title: ContextMenuTitleDescriptor;
    /** 实际点击动作；网站被关闭时翻译入口会改写为恢复网站。 */
    readonly action: ContextMenuActionId | null;
}

const MENU_ID_PREFIX = 'fluent-read';

export function contextMenuItemId(bucket: ContextMenuBucket, suffix: ContextMenuActionId | 'group'): string {
    return `${MENU_ID_PREFIX}:${bucket}:${suffix}`;
}

/**
 * 把用户偏好与功能可用性合并为最终的入口开关。
 *
 * 图片入口不读取偏好表：它的唯一真源是图片翻译设置里的右键开关，避免两处开关互相打架。
 */
export function resolveContextMenuEntryToggles(
    preferences: ContextMenuEntryPreferences | undefined,
    availability: ContextMenuFeatureAvailability,
): ContextMenuEntryToggles {
    const capable: Readonly<Record<ContextMenuActionId, boolean>> = {
        translateSelection: availability.selectionTranslation,
        translatePage: true,
        translateArea: availability.areaTranslation,
        translateImage: availability.imageTranslation,
        toggleSite: true,
    };
    const toggles = {} as Record<ContextMenuActionId, boolean>;
    for (const entry of CONTEXT_MENU_ENTRIES) {
        const preferred = entry.preferenceOwned
            ? preferences?.[entry.id] ?? entry.defaultEnabled
            : true;
        toggles[entry.id] = preferred && capable[entry.id];
    }
    return Object.freeze(toggles);
}

const ENTRIES_BY_BUCKET: Readonly<Record<ContextMenuBucket, readonly ContextMenuEntryDefinition[]>> = Object.freeze({
    selection: Object.freeze(CONTEXT_MENU_ENTRIES.filter((entry) => entry.buckets.includes('selection'))),
    page: Object.freeze(CONTEXT_MENU_ENTRIES.filter((entry) => entry.buckets.includes('page'))),
    image: Object.freeze(CONTEXT_MENU_ENTRIES.filter((entry) => entry.buckets.includes('image'))),
});

const DEFINITION_BY_ACTION: Readonly<Record<ContextMenuActionId, ContextMenuEntryDefinition>> = Object.freeze(
    Object.fromEntries(CONTEXT_MENU_ENTRIES.map((entry) => [entry.id, entry])) as Record<ContextMenuActionId, ContextMenuEntryDefinition>,
);

const BUCKETS_WITH_SITE_TOGGLE: ReadonlySet<ContextMenuBucket> = new Set(
    BUCKET_ORDER.filter((bucket) => ENTRIES_BY_BUCKET[bucket].some((entry) => entry.id === 'toggleSite')),
);

function buildBucketPlan(bucket: ContextMenuBucket, toggles: ContextMenuEntryToggles): ContextMenuPlanItem[] {
    const enabled = ENTRIES_BY_BUCKET[bucket].filter((entry) => toggles[entry.id]);
    if (enabled.length === 0) return [];
    const contexts = CONTEXT_MENU_BUCKET_CONTEXTS[bucket];
    if (enabled.length === 1) {
        const entry = enabled[0];
        return [Object.freeze({
            menuItemId: contextMenuItemId(bucket, entry.id),
            bucket,
            role: 'standalone',
            action: entry.id,
            contexts,
        })];
    }
    const groupId = contextMenuItemId(bucket, 'group');
    return [
        Object.freeze({
            menuItemId: groupId,
            bucket,
            role: 'group',
            action: null,
            contexts,
        }),
        ...enabled.map((entry) => Object.freeze({
            menuItemId: contextMenuItemId(bucket, entry.id),
            bucket,
            role: 'child' as const,
            action: entry.id,
            parentId: groupId,
            contexts,
        })),
    ];
}

/** 依据启用项生成菜单结构；结构在设置变化时重建，页面状态变化只更新标题与可见性。 */
export function buildContextMenuPlan(toggles: ContextMenuEntryToggles): readonly ContextMenuPlanItem[] {
    return Object.freeze(BUCKET_ORDER.flatMap((bucket) => buildBucketPlan(bucket, toggles)));
}

function isActionSupportedOnPage(action: ContextMenuActionId, pageKind: ContextMenuPageKind): boolean {
    if (pageKind === 'unsupported') return false;
    if (pageKind === 'documentReader') return action === 'translateSelection';
    if (pageKind === 'pdf') return action === 'translatePage' || action === 'translateSelection' || action === 'toggleSite';
    return true;
}

function resolveActionTitleState(
    action: ContextMenuActionId,
    state: ContextMenuPageState,
    pageKind: ContextMenuPageKind,
): ContextMenuTitleState {
    if (action === 'toggleSite') return 'disableSite';
    if (action === 'translatePage') {
        if (pageKind === 'pdf') return 'openPdf';
        if (state.isTranslated) return state.isTranslating ? 'translating' : 'restore';
    }
    return 'translate';
}

function resolveActionItem(
    item: ContextMenuPlanItem,
    state: ContextMenuPageState,
    options: ContextMenuDisplayOptions,
    pageKind: ContextMenuPageKind,
    siteRecoveryMenuItemId: string | null,
): ContextMenuItemPresentation {
    const action = item.action!;
    if (!isActionSupportedOnPage(action, pageKind)) {
        return Object.freeze<ContextMenuItemPresentation>({
            menuItemId: item.menuItemId,
            visible: false,
            title: {role: item.role, state: resolveActionTitleState(action, state, pageKind), withTargetLanguage: false, withShortcut: false},
            action,
        });
    }
    if (state.isSiteDisabled && (pageKind === 'web' || pageKind === 'pdf')) {
        // 网站被关闭时不留死入口：优先复用已有网站开关，否则改写该场景首个入口为恢复使用，其余项隐藏。
        const canRecover = BUCKETS_WITH_SITE_TOGGLE.has(item.bucket)
            && (item.role === 'standalone' || item.menuItemId === siteRecoveryMenuItemId);
        return Object.freeze<ContextMenuItemPresentation>({
            menuItemId: item.menuItemId,
            visible: canRecover,
            title: {role: item.role, state: 'enableSite', withTargetLanguage: false, withShortcut: false},
            action: canRecover ? 'toggleSite' : action,
        });
    }
    const definition = DEFINITION_BY_ACTION[action];
    const titleState = resolveActionTitleState(action, state, pageKind);
    return Object.freeze<ContextMenuItemPresentation>({
        menuItemId: item.menuItemId,
        visible: true,
        title: {
            role: item.role,
            state: titleState,
            withTargetLanguage: false,
            // PDF 入口跳转阅读器而非页面快捷键触发，不附带页面快捷键提示。
            withShortcut: options.showShortcut && definition.hasShortcut && titleState !== 'openPdf',
        },
        action,
    });
}

/** 把页面状态映射为每个菜单项的标题描述与可见性；结构保持不变，只做就地更新。 */
export function resolveContextMenuPresentation(
    plan: readonly ContextMenuPlanItem[],
    state: ContextMenuPageState,
    options: ContextMenuDisplayOptions,
): readonly ContextMenuItemPresentation[] {
    const pageKind: ContextMenuPageKind = state.pageKind ?? 'web';
    const recoveryByBucket: Record<ContextMenuBucket, string | null> = {
        selection: null,
        page: null,
        image: null,
    };
    const explicitToggleBucket: Record<ContextMenuBucket, boolean> = {
        selection: false,
        page: false,
        image: false,
    };
    for (let i = 0; i < plan.length; i += 1) {
        const entry = plan[i]!;
        if (entry.role !== 'child') continue;
        if (entry.action === 'toggleSite') {
            recoveryByBucket[entry.bucket] = entry.menuItemId;
            explicitToggleBucket[entry.bucket] = true;
        } else if (!explicitToggleBucket[entry.bucket] && recoveryByBucket[entry.bucket] === null) {
            recoveryByBucket[entry.bucket] = entry.menuItemId;
        }
    }

    const result = new Array<ContextMenuItemPresentation>(plan.length);
    const visibleGroups = new Set<string>();
    const groupIndices: number[] = [];
    for (let i = 0; i < plan.length; i += 1) {
        const item = plan[i]!;
        if (item.role === 'group') {
            groupIndices.push(i);
            continue;
        }
        const presentation = resolveActionItem(item, state, options, pageKind, recoveryByBucket[item.bucket]);
        result[i] = presentation;
        if (presentation.visible && item.parentId) visibleGroups.add(item.parentId);
    }
    const siteDisabled = state.isSiteDisabled && (pageKind === 'web' || pageKind === 'pdf');
    for (let g = 0; g < groupIndices.length; g += 1) {
        const index = groupIndices[g]!;
        const item = plan[index]!;
        result[index] = Object.freeze<ContextMenuItemPresentation>({
            menuItemId: item.menuItemId,
            visible: visibleGroups.has(item.menuItemId),
            title: {
                role: 'group',
                state: siteDisabled ? 'siteDisabled' : 'group',
                withTargetLanguage: false,
                withShortcut: false,
            },
            action: null,
        });
    }
    return result;
}
