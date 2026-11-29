import {describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {placeWritingEntry, prepareWritingEntryHost} from '@/src/features/writing-assistant/entryPlacement';

function page(html: string) {
    return parseHTML(`<html><body>${html}</body></html>`).document;
}

describe('writing entry placement', () => {
    it('makes the host participate in normal inline/flex flow instead of becoming a fixed overlay', () => {
        const doc = page('<div class="actions"><button>Comment</button></div>');
        const host = doc.createElement('span');

        prepareWritingEntryHost(host);

        expect(host.style.position).toContain('static');
        expect(host.style.display).toContain('inline-flex');
        expect(host.style.flex).toContain('0 0 auto');
        expect(host.style.cssText).not.toContain('position: fixed');
    });

    it('places GitHub writing before the native Comment action and outside .BtnGroup split buttons', () => {
        const doc = page('<div class="actions"><button>Close issue</button><button id="comment">Comment</button></div>');
        const action = doc.querySelector<HTMLButtonElement>('#comment')!;
        const host = doc.createElement('span');

        expect(placeWritingEntry(action, host, 'github')).toBe(true);
        expect([...action.parentElement!.children].map(node => node.textContent)).toEqual(['Close issue', '', 'Comment']);
        expect(host.parentElement).toBe(action.parentElement);

        // GitHub .BtnGroup split-button wrapper (e.g. Create pull request + dropdown arrow): place before .BtnGroup!
        const splitDoc = page('<div class="form-actions"><div class="BtnGroup"><button id="create-pr" type="submit">Create pull request</button><button type="button">▾</button></div></div>');
        const createPr = splitDoc.querySelector<HTMLButtonElement>('#create-pr')!;
        const btnGroup = splitDoc.querySelector<HTMLElement>('.BtnGroup')!;
        const splitHost = splitDoc.createElement('span');
        expect(placeWritingEntry(createPr, splitHost, 'github')).toBe(true);
        expect(btnGroup.children).toHaveLength(2);
        expect(splitHost.parentElement).toBe(btnGroup.parentElement);
        expect(btnGroup.previousElementSibling).toBe(splitHost);
    });

    it('places Gmail writing after the native send action and beside Gmail .dC split-button groups', () => {
        const doc = page('<div class="actions"><button id="send">Send</button><button>Discard</button></div>');
        const action = doc.querySelector<HTMLButtonElement>('#send')!;
        const host = doc.createElement('span');

        expect(placeWritingEntry(action, host, 'gmail')).toBe(true);
        expect([...action.parentElement!.children].map(node => node.textContent)).toEqual(['Send', '', 'Discard']);
        const insert = vi.spyOn(action.parentElement!, 'insertBefore');
        expect(placeWritingEntry(action, host, 'gmail')).toBe(true);
        expect(insert).not.toHaveBeenCalled();

        // Gmail .dC split-button group (Send + Schedule dropdown chevron): insert after .dC, NOT inside it!
        const splitDoc = page('<div class="toolbar"><div class="dC"><div class="aoO" role="button">Send</div><div class="hG" role="button">▾</div></div><div class="discard">Discard</div></div>');
        const sendBtn = splitDoc.querySelector<HTMLElement>('.aoO')!;
        const splitGroup = splitDoc.querySelector<HTMLElement>('.dC')!;
        const splitHost = splitDoc.createElement('span');
        expect(placeWritingEntry(sendBtn, splitHost, 'gmail')).toBe(true);
        expect(splitGroup.children).toHaveLength(2);
        expect(splitHost.parentElement).toBe(splitGroup.parentElement);
        expect(splitGroup.nextElementSibling).toBe(splitHost);
    });

    it('moves an existing host with a rerendered action row without duplicating it', () => {
        const doc = page('<div id="old"><button id="old-action">Comment</button></div><div id="new"><button id="new-action">Comment</button></div>');
        const oldAction = doc.querySelector<HTMLButtonElement>('#old-action')!;
        const newAction = doc.querySelector<HTMLButtonElement>('#new-action')!;
        const host = doc.createElement('span');

        expect(placeWritingEntry(oldAction, host, 'github')).toBe(true);
        expect(placeWritingEntry(newAction, host, 'github')).toBe(true);
        expect(doc.querySelectorAll('span')).toHaveLength(1);
        expect(host.parentElement?.id).toBe('new');
        expect(placeWritingEntry(newAction, host, 'github')).toBe(true);
        expect(doc.querySelectorAll('span')).toHaveLength(1);
    });

    it('places expanded first-class sites before the native send/post action', () => {
        for (const site of ['outlook', 'x', 'reddit', 'linkedin', 'slack', 'discord', 'notion', 'youtube', 'linear', 'gitlab', 'chatgpt', 'claude', 'whatsapp', 'telegram', 'atlassian', 'feishu'] as const) {
            const doc = page('<div class="actions"><button id="send">Send</button></div>');
            const action = doc.querySelector<HTMLButtonElement>('#send')!;
            const host = doc.createElement('span');
            expect(placeWritingEntry(action, host, site)).toBe(true);
            expect(action.previousElementSibling).toBe(host);
        }
    });

    it('does not touch a detached action', () => {
        const doc = page('<button id="comment">Comment</button>');
        const action = doc.querySelector<HTMLButtonElement>('#comment')!;
        const host = doc.createElement('span');
        action.remove();

        expect(placeWritingEntry(action, host, 'github')).toBe(false);
        expect(host.parentElement).toBeNull();
    });
});

// 本次关闭必须跨同一文档内的卸载/重新挂载保持，支持显式恢复，新文档有独立模块实例。
it('keeps visit dismissal in document memory, supports restoreWritingForVisit, and starts fresh in a new document', async () => {
    const {vi} = await import('vitest');
    vi.resetModules();
    const session = await import('@/src/features/writing-assistant/entrySession');
    expect(session.isWritingDismissedForVisit()).toBe(false);
    session.dismissWritingForVisit(); expect(session.isWritingDismissedForVisit()).toBe(true);
    expect((await import('@/src/features/writing-assistant/entrySession')).isWritingDismissedForVisit()).toBe(true);
    session.restoreWritingForVisit(); expect(session.isWritingDismissedForVisit()).toBe(false);
    session.dismissWritingForVisit();
    vi.resetModules(); expect((await import('@/src/features/writing-assistant/entrySession')).isWritingDismissedForVisit()).toBe(false);
});

it('queues on-demand open targets until a surface handler registers and clears on unmount', async () => {
    const {vi} = await import('vitest');
    vi.resetModules();
    vi.doMock('@/src/services/config/store', () => ({config: {}}));
    const session = await import('@/src/features/writing-assistant/shortcutRuntime');
    const doc = page('<textarea id="first"></textarea><textarea id="second"></textarea>');
    const first = doc.querySelector<HTMLElement>('#first')!;
    const second = doc.querySelector<HTMLElement>('#second')!;
    const handler = vi.fn();

    session.requestOpenWritingForEditor(first);
    session.clearPendingWritingOpenTarget();
    session.registerWritingOpenHandler(handler);
    expect(handler).not.toHaveBeenCalled();

    session.registerWritingOpenHandler(null);
    session.requestOpenWritingForEditor(first);
    session.registerWritingOpenHandler(handler);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith(first);

    session.requestOpenWritingForEditor(second);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenLastCalledWith(second);
    session.registerWritingOpenHandler(null);
});
