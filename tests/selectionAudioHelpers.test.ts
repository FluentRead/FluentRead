/**
 * @file tests/selectionAudioHelpers.test.ts
 * 文件职责：验证划词翻译音频安全校验、Blob Audio 创建异常释放与延后 user-select 判定的全部分支。
 * 主要内容：覆盖 https 无凭据约束、new Audio 抛错即 revokeObjectURL、以及 user-select / webkitUserSelect / 异常节点的边界行为。
 * 模块边界：仅测试 src/features/selection-translation/content/selectionAudioHelpers.ts，不挂载 Vue 组件。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    createAudioFromBlobUrl,
    isAllowedExternalAudioUrl,
    isUserSelectNone,
} from '@/src/features/selection-translation/content/selectionAudioHelpers';

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('selectionAudioHelpers', () => {
    it('allows only credential-free https external audio URLs', () => {
        expect(isAllowedExternalAudioUrl('https://dict.example.com/audio.mp3')).toBe(true);
        expect(isAllowedExternalAudioUrl('http://dict.example.com/audio.mp3')).toBe(false);
        expect(isAllowedExternalAudioUrl('javascript:alert(1)')).toBe(false);
        expect(isAllowedExternalAudioUrl('data:audio/mpeg;base64,AA==')).toBe(false);
        expect(isAllowedExternalAudioUrl('https://user:pass@dict.example.com/audio.mp3')).toBe(false);
        expect(isAllowedExternalAudioUrl('https://user@dict.example.com/audio.mp3')).toBe(false);
        expect(isAllowedExternalAudioUrl('https://:pass@dict.example.com/audio.mp3')).toBe(false);
        expect(isAllowedExternalAudioUrl('   ')).toBe(false);
        expect(isAllowedExternalAudioUrl('not a valid url')).toBe(false);
        expect(isAllowedExternalAudioUrl(null as unknown as string)).toBe(false);
    });

    it('creates Audio from a blob URL and revokes the URL when construction throws', () => {
        const fakeAudio = {play: vi.fn()} as unknown as HTMLAudioElement;
        const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
        vi.stubGlobal('Audio', class { constructor() { return fakeAudio; } });

        expect(createAudioFromBlobUrl('blob:https://example.com/1')).toBe(fakeAudio);
        expect(revoke).not.toHaveBeenCalled();

        const boom = new Error('audio unsupported');
        vi.stubGlobal('Audio', class { constructor() { throw boom; } });
        expect(() => createAudioFromBlobUrl('blob:https://example.com/2')).toThrow(boom);
        expect(revoke).toHaveBeenCalledWith('blob:https://example.com/2');
    });

    it('checks user-select and webkitUserSelect safely across element, text-like, null, and throwing targets', () => {
        expect(isUserSelectNone(null)).toBe(false);
        expect(isUserSelectNone({} as EventTarget)).toBe(false);

        const el = {closest: () => null} as unknown as Element;
        const textLike = {parentElement: el} as unknown as Node;

        vi.stubGlobal('window', {
            getComputedStyle: vi.fn(() => ({userSelect: 'none', webkitUserSelect: 'auto'})),
        });
        expect(isUserSelectNone(el)).toBe(true);
        expect(isUserSelectNone(textLike)).toBe(true);

        vi.stubGlobal('window', {
            getComputedStyle: vi.fn(() => ({userSelect: 'auto', webkitUserSelect: 'none'})),
        });
        expect(isUserSelectNone(el)).toBe(true);

        vi.stubGlobal('window', {
            getComputedStyle: vi.fn(() => ({userSelect: 'text', webkitUserSelect: 'text'})),
        });
        expect(isUserSelectNone(el)).toBe(false);

        vi.stubGlobal('window', {
            getComputedStyle: vi.fn(() => { throw new Error('detached'); }),
        });
        expect(isUserSelectNone(el)).toBe(false);

        vi.stubGlobal('window', {});
        expect(isUserSelectNone(el)).toBe(false);
    });
});
