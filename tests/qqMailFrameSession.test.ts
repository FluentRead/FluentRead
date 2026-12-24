import {describe, expect, it, vi} from 'vitest';

import {MODEL_THINKING_MODES} from '@/src/core/config/modelThinking';
import {createFrameSessionController, isFrameTranslationState, type FrameTranslationState} from '@/src/features/full-page-translation/content/frameSession';

const config = {service: 'freeTranslation', model: '', thinking: false, sourceLanguage: 'en', targetLanguage: 'zh-CN', useCache: true, enableAIContext: false, enableAIMultiSegment: false, displayMode: 'bilingual' as const, style: 0, profileId: 'default', requestOverridesApplied: true as const};
const state = (overrides: Partial<FrameTranslationState> = {}): FrameTranslationState => ({enabled: true, revision: 1, sessionId: 1, translationConfig: config, fullPageMode: 'all', ...overrides});
const deferred = <T>() => {let resolve!: (value: T) => void; let reject!: (reason?: unknown) => void; const promise = new Promise<T>((r, j) => {resolve = r; reject = j;}); return {promise, resolve, reject};};

describe('QQ mail frame session snapshots', () => {
    it('re-reads after start synchronously requests a new revision and makes disposal idempotent', async () => {
        const deps={readState:vi.fn().mockResolvedValueOnce(state()).mockResolvedValue(state({revision:2})),isEnabled:()=>true,setAvailable:vi.fn(),start:vi.fn(),restore:vi.fn()};
        const c=createFrameSessionController(deps);deps.start.mockImplementationOnce(()=>{void c.refresh();});
        await c.refresh();expect(deps.start.mock.calls.map(([value])=>value.revision)).toEqual([1,2]);
        c.dispose();const calls=deps.restore.mock.calls.length;c.dispose();c.suspend();await c.refresh();
        expect(deps.restore).toHaveBeenCalledTimes(calls);expect(deps.readState).toHaveBeenCalledTimes(2);
    });
    it('accepts valid single/bilingual snapshots and optional fields', () => {
        expect(isFrameTranslationState(state())).toBe(true);
        expect(isFrameTranslationState(state({scope: 'content'}))).toBe(true);
        expect(isFrameTranslationState(state({scope: 'all'}))).toBe(true);
        for (const browserDefaultFont of [true, false]) expect(isFrameTranslationState(state({browserDefaultFont}))).toBe(true);
        expect(isFrameTranslationState({...state(), browserDefaultFont: 'true'})).toBe(false);
        for (const enableNativeBatch of [true, false]) {
            expect(isFrameTranslationState(state({translationConfig: {...config, enableNativeBatch}}))).toBe(true);
        }
        expect(isFrameTranslationState(state({translationConfig: {...config, displayMode: 'single', profileId: undefined, requestOverridesApplied: undefined}, fullPageMode: 'viewport'}))).toBe(true);
    });

    it.each([false, true, ...MODEL_THINKING_MODES])('子页面接受模型思考偏好 %s 并原样启动翻译', async thinking => {
        const snapshot = state({translationConfig: {...config, thinking}, fullPageMode: 'viewport'});
        const start = vi.fn();
        const controller = createFrameSessionController({
            readState: async () => snapshot, isEnabled: () => true,
            setAvailable: vi.fn(), start, restore: vi.fn(),
        });
        await controller.refresh();
        expect(start).toHaveBeenCalledExactlyOnceWith(snapshot);
        controller.dispose();
    });

    it('拒绝协议参数、未知档位和非偏好值', () => {
        for (const thinking of ['none', 'false', 'other', 0, null, undefined, {}]) {
            expect(isFrameTranslationState({...state(), translationConfig: {...config, thinking}})).toBe(false);
        }
    });

    it('validates bounded excluded languages in shared snapshots', () => {
        for (const sourceLanguageOnly of [undefined, true as const]) {
            expect(isFrameTranslationState(state({translationConfig: {...config, sourceLanguageOnly}}))).toBe(true);
        }
        for (const sourceLanguageOnly of [false, 'true', 1, null]) {
            expect(isFrameTranslationState(state({translationConfig: {...config, sourceLanguageOnly} as never}))).toBe(false);
        }
        for (const excludedLanguages of [undefined, [], ['zh-Hant', 'en']]) {
            expect(isFrameTranslationState(state({translationConfig: {...config, excludedLanguages}}))).toBe(true);
        }
        for (const excludedLanguages of ['en', null, [null], ['a'.repeat(33)], Array(53).fill('en'), new Array(1)]) {
            expect(isFrameTranslationState(state({translationConfig: {...config, excludedLanguages} as never}))).toBe(false);
        }
    });

    it('validates optional AI batch budgets as bounded integers without coercion', () => {
        for (const aiMultiSegmentMaxSegments of [undefined, 2, 8, 32]) {
            for (const aiMultiSegmentMaxCharacters of [undefined, 500, 2_000, 12_000]) {
                expect(isFrameTranslationState(state({translationConfig: {
                    ...config, aiMultiSegmentMaxSegments, aiMultiSegmentMaxCharacters,
                }}))).toBe(true);
            }
        }
        for (const aiMultiSegmentMaxSegments of [null, '8', 1, 33, 8.5, NaN, Infinity]) {
            expect(isFrameTranslationState(state({translationConfig: {...config, aiMultiSegmentMaxSegments} as never}))).toBe(false);
        }
        for (const aiMultiSegmentMaxCharacters of [null, '2000', 499, 12_001, 500.5, NaN, Infinity]) {
            expect(isFrameTranslationState(state({translationConfig: {...config, aiMultiSegmentMaxCharacters} as never}))).toBe(false);
        }
    });

    it('validates glossary versions and bounded selections before sharing a full-page session', () => {
        for (const glossaryIds of [null, [], ['technical']]) {
            expect(isFrameTranslationState(state({translationConfig: {...config, glossaryIds, glossaryRevision: 'glossary-v1:disabled'}}))).toBe(true);
        }
        for (const glossaryRevision of [1, 'forged']) {
            expect(isFrameTranslationState(state({translationConfig: {...config, glossaryRevision} as never}))).toBe(false);
        }
        for (const glossaryIds of ['all', Array(101).fill('a'), [1], ['a'.repeat(129)], new Array(1)]) {
            expect(isFrameTranslationState(state({translationConfig: {...config, glossaryIds} as never}))).toBe(false);
        }
    });

    it.each([
        null, {}, {enabled: 'yes', revision: 1, sessionId: null}, {enabled: true, revision: -1, sessionId: null},
        {enabled: true, revision: 1.2, sessionId: null}, {enabled: true, revision: 1, sessionId: 0}, {enabled: true, revision: 1, sessionId: '1'},
        {...state(), scope: 'invalid'}, {...state(), fullPageMode: 'bad'}, {...state(), translationConfig: undefined}, {...state(), translationConfig: {...config, service: 1}},
        {...state(), translationConfig: {...config, thinking: 'false'}}, {...state(), translationConfig: {...config, displayMode: 'bad'}},
        {...state(), translationConfig: {...config, style: Infinity}}, {...state(), translationConfig: {...config, profileId: 4}},
        {...state(), translationConfig: {...config, requestOverridesApplied: false}},
        {...state(), translationConfig: {...config, enableNativeBatch: 'false'}},
    ])('rejects malformed snapshot %#', value => expect(isFrameTranslationState(value)).toBe(false));

    it('starts once, marks availability, and ignores repeated state', async () => {
        const deps = {readState: vi.fn(async () => state()), isEnabled: vi.fn(() => true), setAvailable: vi.fn(), start: vi.fn(), restore: vi.fn()};
        const controller = createFrameSessionController(deps); await controller.refresh(); await controller.refresh();
        expect(deps.setAvailable).toHaveBeenCalledWith(true); expect(deps.start).toHaveBeenCalledTimes(1); expect(deps.restore).toHaveBeenCalledTimes(1);
    });

    it('同步当前页字体不恢复同一会话，空闲时也可先选择字体', async () => {
        let next = state({browserDefaultFont: true});
        const deps = {readState: vi.fn(async () => next), isEnabled: () => true, setAvailable: vi.fn(),
            syncState: vi.fn(), start: vi.fn(), restore: vi.fn()};
        const controller = createFrameSessionController(deps);
        await controller.refresh();
        next = state({browserDefaultFont: false});
        await controller.refresh();
        expect(deps.syncState).toHaveBeenLastCalledWith(expect.objectContaining({browserDefaultFont: false}));
        expect(deps.start).toHaveBeenCalledOnce();
        expect(deps.restore).toHaveBeenCalledOnce();
        next = state({sessionId: null, browserDefaultFont: true});
        await controller.refresh();
        expect(deps.syncState).toHaveBeenLastCalledWith(expect.objectContaining({sessionId: null, browserDefaultFont: true}));
    });

    it.each(['suspend', 'refresh'] as const)('字体同步中的同步 %s 不提交旧会话', async action => {
        const deps = {readState: vi.fn().mockResolvedValueOnce(state({revision: 1})).mockResolvedValue(state({revision: 2})),
            isEnabled: () => true, setAvailable: vi.fn(), syncState: vi.fn(), start: vi.fn(), restore: vi.fn()};
        const controller = createFrameSessionController(deps);
        deps.syncState.mockImplementationOnce(() => { void controller[action](); });
        await controller.refresh();
        if (action === 'suspend') expect(deps.start).not.toHaveBeenCalled();
        else {
            expect(deps.start).toHaveBeenCalledOnce();
            expect(deps.start).toHaveBeenCalledWith(expect.objectContaining({revision: 2}));
        }
    });

    it('restores and starts a new session or revision, and clears disabled/bad/rejected reads', async () => {
        let next: unknown = state(); const deps = {readState: vi.fn(async () => next), isEnabled: vi.fn(() => true), setAvailable: vi.fn(), start: vi.fn(), restore: vi.fn()}; const c = createFrameSessionController(deps);
        await c.refresh(); next = state({revision: 2}); await c.refresh(); expect(deps.start).toHaveBeenCalledTimes(2);
        next = {...state({sessionId: null, revision: 3})}; await c.refresh(); expect(deps.restore).toHaveBeenCalledTimes(3);
        next = null; await c.refresh(); expect(deps.setAvailable).toHaveBeenLastCalledWith(false); expect(deps.restore).toHaveBeenCalledTimes(4);
        next = state(); deps.isEnabled.mockReturnValue(false); await c.refresh(); expect(deps.restore).toHaveBeenCalledTimes(5);
        deps.readState.mockRejectedValueOnce(new Error('gone')); deps.isEnabled.mockReturnValue(true); await c.refresh(); expect(deps.restore).toHaveBeenCalledTimes(6);
    });

    it('lets the newest refresh win and prevents pending work after suspend/dispose', async () => {
        const first = deferred<unknown>(); const second = deferred<unknown>(); const deps = {readState: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise), isEnabled: vi.fn(() => true), setAvailable: vi.fn(), start: vi.fn(), restore: vi.fn()}; const c = createFrameSessionController(deps);
        const a = c.refresh(); await Promise.resolve(); const b = c.refresh(); first.resolve(state({revision: 1})); second.resolve(state({revision: 2})); await Promise.all([a, b]); expect(deps.start).toHaveBeenCalledTimes(1); expect(deps.start).toHaveBeenCalledWith(expect.objectContaining({revision: 2}));
        const pending = deferred<unknown>(); deps.readState.mockReturnValueOnce(pending.promise); const stale = c.refresh(); await Promise.resolve(); c.suspend(); pending.resolve(state({revision: 9})); await stale; expect(deps.start).toHaveBeenCalledTimes(1);
        const disposed = deferred<unknown>(); deps.readState.mockReturnValueOnce(disposed.promise); const late = c.refresh(); await Promise.resolve(); c.dispose(); disposed.resolve(state({revision: 10})); await late; expect(deps.setAvailable).toHaveBeenLastCalledWith(false);
        await c.refresh(); expect(deps.readState).toHaveBeenCalledTimes(4);
    });

    it('coalesces a burst of frame notifications into one in-flight read and one fresh follow-up', async () => {
        const first = deferred<unknown>();
        const latest = deferred<unknown>();
        const deps = {readState: vi.fn().mockReturnValueOnce(first.promise).mockReturnValue(latest.promise),
            isEnabled: vi.fn(() => true), setAvailable: vi.fn(), start: vi.fn(), restore: vi.fn()};
        const c = createFrameSessionController(deps);
        const tasks = [c.refresh()];
        await Promise.resolve();
        for (let index = 0; index < 20; index += 1) tasks.push(c.refresh());
        expect(deps.readState).toHaveBeenCalledOnce();
        first.resolve(state({revision: 1}));
        await Promise.resolve(); await Promise.resolve();
        expect(deps.start).not.toHaveBeenCalled();
        expect(deps.readState).toHaveBeenCalledTimes(2);
        latest.resolve(state({revision: 2}));
        await Promise.all(tasks);
        expect(deps.start).toHaveBeenCalledOnce();
        expect(deps.start).toHaveBeenCalledWith(expect.objectContaining({revision: 2}));
    });

    it('does not read authorization while disabled, and a new activation is not held by an old read', async () => {
        const old = deferred<unknown>();
        const deps = {readState: vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue(state({revision: 2})),
            isEnabled: vi.fn(() => false), setAvailable: vi.fn(), start: vi.fn(), restore: vi.fn()};
        const c = createFrameSessionController(deps);
        await c.refresh();
        expect(deps.readState).not.toHaveBeenCalled();
        deps.isEnabled.mockReturnValue(true);
        const stale = c.refresh();
        await Promise.resolve();
        c.suspend();
        await c.refresh();
        expect(deps.start).toHaveBeenCalledWith(expect.objectContaining({revision: 2}));
        old.resolve(state({revision: 1})); await stale;
        expect(deps.start).toHaveBeenCalledOnce();
    });

    it('does not start a stale session if restoring DOM synchronously suspends the frame', async () => {
        const deps = {readState: vi.fn(async () => state()), isEnabled: vi.fn(() => true),
            setAvailable: vi.fn(), start: vi.fn(), restore: vi.fn()};
        const c = createFrameSessionController(deps);
        deps.restore.mockImplementationOnce(() => c.suspend());
        await c.refresh();
        expect(deps.start).not.toHaveBeenCalled();
        expect(deps.setAvailable).toHaveBeenLastCalledWith(false);
        await c.refresh();
        expect(deps.start).toHaveBeenCalledOnce();
    });

    it('does not send a queued state read if the short-lived frame was already disposed', async () => {
        const deps = {readState: vi.fn(async () => state()), isEnabled: vi.fn(() => true),
            setAvailable: vi.fn(), start: vi.fn(), restore: vi.fn()};
        const c = createFrameSessionController(deps);
        const queued = c.refresh(); c.dispose();
        await queued;
        expect(deps.readState).not.toHaveBeenCalled();
        expect(deps.start).not.toHaveBeenCalled();
    });

    it('settles frame initialization on suspend without waiting for an abandoned authorization response', async () => {
        const abandoned = deferred<unknown>();
        const deps = {readState: vi.fn(() => abandoned.promise), isEnabled: vi.fn(() => true),
            setAvailable: vi.fn(), start: vi.fn(), restore: vi.fn()};
        const c = createFrameSessionController(deps);
        const initializing = c.refresh();
        await Promise.resolve();
        let settled = false;
        void initializing.then(() => { settled = true; });
        c.suspend();
        for (let tick = 0; tick < 12; tick += 1) await Promise.resolve();
        expect(settled).toBe(true);
        abandoned.resolve(state());
        await initializing;
        expect(deps.start).not.toHaveBeenCalled();
    });

    it.each(['enabled', 'availability', 'restore'] as const)('a synchronous %s refresh commits only the newly read revision', async phase => {
        const deps = {readState: vi.fn().mockResolvedValueOnce(state({revision: 1})).mockResolvedValue(state({revision: 2})),
            isEnabled: vi.fn(() => true), setAvailable: vi.fn(), start: vi.fn(), restore: vi.fn()};
        const c = createFrameSessionController(deps);
        const refresh = () => { void c.refresh(); };
        if (phase === 'enabled') deps.isEnabled.mockImplementationOnce(() => true).mockImplementationOnce(() => { refresh(); return true; });
        else if (phase === 'availability') deps.setAvailable.mockImplementationOnce(refresh);
        else deps.restore.mockImplementationOnce(refresh);
        await c.refresh();
        expect(deps.readState).toHaveBeenCalledTimes(2);
        expect(deps.start).toHaveBeenCalledOnce();
        expect(deps.start).toHaveBeenCalledWith(expect.objectContaining({revision: 2}));
    });

    it.each(['read', 'enabled', 'availability'] as const)('synchronous %s invalidation prevents frame reactivation', async phase => {
        const deps = {readState: vi.fn(async () => state()), isEnabled: vi.fn(() => true),
            setAvailable: vi.fn(), start: vi.fn(), restore: vi.fn()};
        const c = createFrameSessionController(deps);
        if (phase === 'read') deps.readState.mockImplementationOnce(() => { c.dispose(); return Promise.resolve(state()); });
        else if (phase === 'enabled') deps.isEnabled.mockImplementationOnce(() => true).mockImplementationOnce(() => { c.dispose(); return true; });
        else deps.setAvailable.mockImplementationOnce(() => c.dispose());
        await c.refresh();
        expect(deps.start).not.toHaveBeenCalled();
        expect(deps.setAvailable).toHaveBeenLastCalledWith(false);
    });

    it('synchronous authorization transport failure clears availability and permits a later retry', async () => {
        const deps = {readState: vi.fn(async () => state()), isEnabled: vi.fn(() => true),
            setAvailable: vi.fn(), start: vi.fn(), restore: vi.fn()};
        const c = createFrameSessionController(deps);
        deps.readState.mockImplementationOnce(() => { throw new Error('Extension message port disappeared'); });
        await c.refresh();
        expect(deps.setAvailable).toHaveBeenLastCalledWith(false);
        await c.refresh();
        expect(deps.start).toHaveBeenCalledOnce();
    });

    it('enabled-state evaluation can synchronously dispose initialization before any transport is opened', async () => {
        const deps = {readState: vi.fn(async () => state()), isEnabled: vi.fn(() => true),
            setAvailable: vi.fn(), start: vi.fn(), restore: vi.fn()};
        const c = createFrameSessionController(deps);
        deps.isEnabled.mockImplementationOnce(() => { c.dispose(); return true; });
        await c.refresh();
        expect(deps.readState).not.toHaveBeenCalled();
        expect(deps.start).not.toHaveBeenCalled();
    });
});
