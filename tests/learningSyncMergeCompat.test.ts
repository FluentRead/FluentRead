import {describe, expect, it} from 'vitest';
import {
    LEARNING_SYNC_MAX_CORRECTION_PROJECTS,
    LEARNING_SYNC_MAX_MATERIAL_NOTES,
    mergeLearningPersonalCorrections,
    mergeLearningReadingMaterials,
    mergeLearningVocabulary,
    type LearningSyncCorrectionEntry,
    type LearningSyncPersonalCorrections,
    type LearningSyncReadingMaterial,
    type LearningSyncVocabularyEntry,
} from '@/src/core/config/learningSync';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const PROJ_1 = '33333333-3333-4333-8333-333333333333';
const PROJ_2 = '44444444-4444-4444-8444-444444444444';
const MAT_1 = `material-${'a'.repeat(64)}`;

function vocab(patch: Partial<LearningSyncVocabularyEntry> = {}): LearningSyncVocabularyEntry {
    return {
        id: UUID_1,
        identityKey: 'en\u0000ephemeral',
        sourceLanguage: 'en',
        term: 'ephemeral',
        normalizedTerm: 'ephemeral',
        translations: {
            'zh-CN': {text: '短暂的', updatedAt: 100},
            'ja-JP': {text: 'はかない', updatedAt: 100},
        },
        phonetic: '/ɪˈfem.ər.əl/',
        partOfSpeech: 'adj.',
        contexts: [{capturedAt: 100, text: 'An ephemeral sunset.'}],
        createdAt: 100,
        updatedAt: 100,
        lastSeenAt: 100,
        encounterCount: 1,
        masteryLevel: 1,
        status: 'learning',
        nextReviewAt: 200,
        lastReviewedAt: 100,
        reviewCount: 1,
        lapseCount: 0,
        schemaVersion: 1,
        ...patch,
    };
}

function correction(patch: Partial<LearningSyncCorrectionEntry> = {}): LearningSyncCorrectionEntry {
    return {
        id: UUID_1,
        scope: {kind: 'material', id: MAT_1, label: 'Paper'},
        source: 'latency',
        translation: '延迟',
        sourceLanguage: 'en',
        targetLanguage: 'zh-CN',
        context: 'network latency',
        revision: 1,
        updatedAt: 100,
        ...patch,
    };
}

function material(patch: Partial<LearningSyncReadingMaterial> = {}): LearningSyncReadingMaterial {
    return {
        id: 'mat-1',
        identityKey: 'article:https://example.test/post',
        kind: 'article',
        title: 'Post',
        source: {kind: 'article', url: 'https://example.test/post', title: 'Post'},
        topics: ['tech'],
        notes: [{id: 'n1', note: 'first', createdAt: 100, updatedAt: 100}],
        createdAt: 100,
        updatedAt: 100,
        lastReadAt: 100,
        archivedAt: null,
        ...patch,
    };
}

describe('学习资产同步合并兼容性与零幻影差异', () => {
    it('单词本合并保留缺少 noteUpdatedAt 的旧版笔记，且键顺序不同不产生幻影变更', () => {
        // 本机有旧版 note（无 noteUpdatedAt），远端无笔记 -> 保留本机 note
        const localOnlyNote = mergeLearningVocabulary(
            {includesContext: true, entries: [vocab({note: 'local legacy note'})]},
            {includesContext: true, entries: [vocab()]},
            true,
        );
        expect(localOnlyNote.merged.entries[0]?.note).toBe('local legacy note');
        expect(localOnlyNote.merged.entries[0]?.noteUpdatedAt).toBeUndefined();
        expect(localOnlyNote.diff.updatedToRemote).toBe(1);

        // 本机无笔记，远端有旧版 note（无 noteUpdatedAt） -> 保留远端 note
        const remoteOnlyNote = mergeLearningVocabulary(
            {includesContext: true, entries: [vocab()]},
            {includesContext: true, entries: [vocab({note: 'remote legacy note'})]},
            true,
        );
        expect(remoteOnlyNote.merged.entries[0]?.note).toBe('remote legacy note');
        expect(remoteOnlyNote.diff.updatedFromRemote).toBe(1);

        // 本机时间戳更高时保留本机笔记（即使远端也有笔记）
        const localNewerNote = mergeLearningVocabulary(
            {includesContext: true, entries: [vocab({note: 'local newer', noteUpdatedAt: 300})]},
            {includesContext: true, entries: [vocab({note: 'remote older', noteUpdatedAt: 200})]},
            true,
        );
        expect(localNewerNote.merged.entries[0]).toMatchObject({note: 'local newer', noteUpdatedAt: 300});

        // 远端显式清空笔记（note: undefined + noteUpdatedAt 更高）保留空串语义
        const remoteClearedNote = mergeLearningVocabulary(
            {includesContext: true, entries: [vocab({note: 'old', noteUpdatedAt: 100})]},
            {includesContext: true, entries: [vocab({note: undefined, noteUpdatedAt: 200})]},
            true,
        );
        expect(remoteClearedNote.merged.entries[0]).toMatchObject({note: '', noteUpdatedAt: 200});

        // 翻译映射键顺序不同但语义等价 -> 0 变更
        const reorderedRemote = vocab({
            translations: {
                'ja-JP': {updatedAt: 100, text: 'はかない'},
                'zh-CN': {updatedAt: 100, text: '短暂的'},
            },
        });
        const noPhantom = mergeLearningVocabulary(
            {includesContext: true, entries: [vocab()]},
            {includesContext: true, entries: [reorderedRemote]},
            true,
        );
        expect(noPhantom.diff.hasChanges).toBe(false);
        expect(noPhantom.diff.updatedFromRemote).toBe(0);
        expect(noPhantom.diff.updatedToRemote).toBe(0);

        // 覆盖数组长度不等、非对象对比与对象键数/缺失键不等的结构相等分支
        const diffContexts = mergeLearningVocabulary(
            {includesContext: true, entries: [vocab({contexts: [{capturedAt: 100, text: 'a'}, {capturedAt: 101, text: 'b'}]})]},
            {includesContext: true, entries: [vocab({contexts: [{capturedAt: 100, text: 'a'}]})]},
            true,
        );
        expect(diffContexts.diff.updatedToRemote).toBe(1);

        const diffKeyCount = mergeLearningVocabulary(
            {includesContext: true, entries: [vocab({translations: {'zh-CN': {text: '短暂的', updatedAt: 100}}})]},
            {includesContext: true, entries: [vocab()]},
            true,
        );
        expect(diffKeyCount.diff.updatedFromRemote).toBe(1);

        const diffMissingKey = mergeLearningVocabulary(
            {includesContext: true, entries: [vocab({translations: {'fr-FR': {text: 'éphémère', updatedAt: 100}}})]},
            {includesContext: true, entries: [vocab({translations: {'de-DE': {text: 'flüchtig', updatedAt: 100}}})]},
            true,
        );
        expect(diffMissingKey.diff.updatedFromRemote).toBe(1);
        expect(diffMissingKey.diff.updatedToRemote).toBe(1);
    });

    it('个人校订合并识别高版本项目重命名、同数量归属重分配，并忽略键序差异', () => {
        const left: LearningSyncPersonalCorrections = {
            version: 1,
            revision: 2,
            entries: [correction()],
            projects: [{id: PROJ_1, label: 'Old Name'}, {id: PROJ_2, label: 'Other'}],
            memberships: [{materialId: MAT_1, projectId: PROJ_1}],
        };
        const right: LearningSyncPersonalCorrections = {
            version: 1,
            revision: 5,
            entries: [{
                updatedAt: 100,
                revision: 1,
                context: 'network latency',
                targetLanguage: 'zh-CN',
                sourceLanguage: 'en',
                translation: '延迟',
                source: 'latency',
                scope: {label: 'Paper', id: MAT_1, kind: 'material'},
                id: UUID_1,
            }],
            projects: [{id: PROJ_1, label: 'Renamed Project'}, {id: PROJ_2, label: 'Other'}],
            memberships: [{materialId: MAT_1, projectId: PROJ_2}],
        };

        const result = mergeLearningPersonalCorrections(left, right);
        expect(result.merged.projects.find(p => p.id === PROJ_1)?.label).toBe('Renamed Project');
        expect(result.merged.memberships).toEqual([{materialId: MAT_1, projectId: PROJ_2}]);
        expect(result.diff.hasChanges).toBe(true);
        expect(result.diff.updatedToRemote).toBe(0);

        // 仅键序不同、项目与归属完全一致 -> hasChanges 为 false
        const sameData: LearningSyncPersonalCorrections = {
            ...right,
            revision: 2,
            projects: [{id: PROJ_1, label: 'Old Name'}, {id: PROJ_2, label: 'Other'}],
            memberships: [{materialId: MAT_1, projectId: PROJ_1}],
        };
        const noChange = mergeLearningPersonalCorrections(left, sameData);
        expect(noChange.diff.hasChanges).toBe(false);

        // 仅归属变更（数量不变、项目名不变）仍触发 hasChanges
        const membershipOnly = mergeLearningPersonalCorrections(left, {
            ...sameData,
            revision: 3,
            memberships: [{materialId: MAT_1, projectId: PROJ_2}],
        });
        expect(membershipOnly.diff.hasChanges).toBe(true);

        // 仅项目重命名（低版本不覆盖、高版本覆盖且触发 hasChanges）
        const lowerRevRename = mergeLearningPersonalCorrections(left, {
            ...sameData,
            revision: 1,
            projects: [{id: PROJ_1, label: 'Stale Name'}, {id: PROJ_2, label: 'Other'}],
        });
        expect(lowerRevRename.merged.projects.find(p => p.id === PROJ_1)?.label).toBe('Old Name');
        expect(lowerRevRename.diff.hasChanges).toBe(true);

        // 本地项目数已达 LEARNING_SYNC_MAX_CORRECTION_PROJECTS 上限时，忽略远端超出上限的新项目
        const fullProjects = Array.from({length: LEARNING_SYNC_MAX_CORRECTION_PROJECTS}, (_, idx) => ({
            id: `00000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
            label: `Project ${idx}`,
        }));
        const cappedProjects = mergeLearningPersonalCorrections(
            {version: 1, revision: 1, entries: [], projects: fullProjects, memberships: []},
            {version: 1, revision: 2, entries: [], projects: [{id: PROJ_1, label: 'Overflow'}], memberships: []},
        );
        expect(cappedProjects.merged.projects).toHaveLength(LEARNING_SYNC_MAX_CORRECTION_PROJECTS);
        expect(cappedProjects.merged.projects.some(p => p.id === PROJ_1)).toBe(false);
    });

    it('阅读材料合并按最新时间排序截断超限笔记，且空 aliases 或不同笔记顺序不触发幻影差异', () => {
        const localEmptyAliases = material({
            aliases: [],
            notes: [
                {id: 'b', note: 'older', createdAt: 100, updatedAt: 100},
                {id: 'a', note: 'newer', createdAt: 200, updatedAt: 200},
            ],
        });
        const remoteNoAliases = material({
            notes: [
                {id: 'a', note: 'newer', createdAt: 200, updatedAt: 200},
                {id: 'b', note: 'older', createdAt: 100, updatedAt: 100},
            ],
        });
        const noPhantom = mergeLearningReadingMaterials([localEmptyAliases], [remoteNoAliases]);
        expect(noPhantom.diff.hasChanges).toBe(false);
        expect(noPhantom.merged[0]?.aliases).toBeUndefined();

        // 显式 undefined 字段与缺省字段等价（与 JSON 序列化语义一致），不产生幻影变更
        const withUndefinedLocator = mergeLearningReadingMaterials(
            [material({locator: undefined})],
            [material()],
        );
        expect(withUndefinedLocator.diff.hasChanges).toBe(false);

        // 非空 aliases 正常保留且参与比较
        const withAlias = mergeLearningReadingMaterials(
            [material({aliases: ['article:https://old.example.test/post']})],
            [material({aliases: ['article:https://old.example.test/post']})],
        );
        expect(withAlias.diff.hasChanges).toBe(false);
        expect(withAlias.merged[0]?.aliases).toEqual(['article:https://old.example.test/post']);

        // 合并超过 200 条笔记时按 updatedAt ?? createdAt ?? 0 倒序保留最新 200 条（不丢弃较新的远端笔记）
        const oldLocalNotes = Array.from({length: LEARNING_SYNC_MAX_MATERIAL_NOTES}, (_, i) => ({
            id: `local-${String(i).padStart(3, '0')}`,
            note: `old-${i}`,
            createdAt: i + 1,
        }));
        const newerRemoteNotes = [
            {id: 'remote-new-2', note: 'brand new 2', updatedAt: 10_000},
            {id: 'remote-new-1', note: 'brand new 1', updatedAt: 10_000},
            {id: 'remote-tie-zero-b', note: 'zero time b'},
            {id: 'remote-tie-zero-a', note: 'zero time a'},
        ];
        const capped = mergeLearningReadingMaterials(
            [material({notes: oldLocalNotes})],
            [material({notes: newerRemoteNotes})],
        );
        expect(capped.merged[0]?.notes).toHaveLength(LEARNING_SYNC_MAX_MATERIAL_NOTES);
        expect(capped.merged[0]?.notes[0]?.id).toBe('remote-new-1');
        expect(capped.merged[0]?.notes[1]?.id).toBe('remote-new-2');
        expect(capped.merged[0]?.notes.some(n => n.id === 'local-000')).toBe(false);
        expect(capped.merged[0]?.notes.some(n => n.id === 'remote-tie-zero-a')).toBe(false);
        expect(capped.merged[0]?.notes.some(n => n.id === 'remote-tie-zero-b')).toBe(false);

        // 无时间戳的笔记按 id 稳定排序（同时覆盖 sortMaterialNotes 中 a/b 两侧的 ?? 0 回退分支）
        const timeless = mergeLearningReadingMaterials(
            [material({notes: [{id: 'z-note', note: 'z'}, {id: 'a-note', note: 'a'}]})],
            [material({notes: [{id: 'a-note', note: 'a'}, {id: 'z-note', note: 'z'}]})],
        );
        expect(timeless.merged[0]?.notes.map(n => n.id)).toEqual(['a-note', 'z-note']);
        expect(timeless.diff.hasChanges).toBe(false);
    });
});
