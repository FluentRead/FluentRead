import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    createThunderbirdBackgroundHandlers,
    createThunderbirdPopupTranslateHandler,
    installThunderbirdMessageRuntime,
    THUNDERBIRD_MESSAGE_CONTENT_SCRIPT,
    THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE,
    type ThunderbirdMessageApi,
} from '@/src/app/background/thunderbirdMessageRuntime';
import {TabTranslationStateStore} from '@/src/app/background/tabTranslationState';

function deferred<T = void>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return {promise, resolve, reject};
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('Thunderbird message display runtime', () => {
    it('does not touch ordinary Firefox or Chromium without MailExtension APIs', async () => {
        const sendMessage = vi.fn();
        const runtime = installThunderbirdMessageRuntime({tabs: {sendMessage}});
        expect(runtime.isSupported).toBe(false);
        await expect(runtime.update(1)).resolves.toBeUndefined();
        expect(sendMessage).not.toHaveBeenCalled();

        const partial = installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn()},
            tabs: {sendMessage},
        });
        expect(partial.isSupported).toBe(false);
    });

    it('registers the shared content script only for displayed mail and toggles translation', async () => {
        const register = vi.fn().mockResolvedValue({});
        const listeners: Array<(tab: {id?: number}) => void> = [];
        const sendMessage = vi.fn()
            .mockResolvedValueOnce({status: 'success', isTranslated: false})
            .mockResolvedValueOnce({status: 'success'})
            .mockResolvedValueOnce({status: 'success', isTranslated: true})
            .mockResolvedValueOnce({status: 'success'});
        const api: ThunderbirdMessageApi = {
            messageDisplayScripts: {register},
            messageDisplayAction: {onClicked: {addListener: listener => listeners.push(listener)}},
            tabs: {sendMessage},
        };

        const runtime = installThunderbirdMessageRuntime(api);
        expect(runtime.isSupported).toBe(true);
        expect(register).toHaveBeenCalledWith({
            js: [{file: THUNDERBIRD_MESSAGE_CONTENT_SCRIPT}],
            runAt: 'document_start',
        });
        expect(listeners).toHaveLength(1);
        listeners[0]({});
        listeners[0]({id: -1});
        expect(sendMessage).not.toHaveBeenCalled();

        listeners[0]({id: 7});
        await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
        expect(sendMessage.mock.calls.slice(0, 2)).toEqual([
            [7, {type: 'getFullPageTranslationState'}],
            [7, {type: 'contextMenuTranslate', action: 'fullPage'}],
        ]);

        listeners[0]({id: 7});
        await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(4));
        expect(sendMessage.mock.calls[3]).toEqual([7, {type: 'contextMenuTranslate', action: 'restore'}]);
    });

    it('probes already-open mail tabs on startup, skips booted scripts, and handles display API variants and query errors', async () => {
        const executeScript = vi.fn()
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('cannot inject'));
        const getDisplayedMessages = vi.fn()
            .mockResolvedValueOnce({messages: [{id: 1}]})
            .mockResolvedValueOnce({messages: []})
            .mockResolvedValueOnce([{id: 2}])
            .mockResolvedValueOnce([{id: 3}])
            .mockResolvedValueOnce(null);
        const sendMessage = vi.fn()
            // Tab 1: probe fails -> inject
            .mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
            // Tab 3: probe succeeds -> already booted, do NOT inject!
            .mockResolvedValueOnce({status: 'success', isTranslated: true})
            // Tab 5: probe fails -> inject (which rejects and is caught)
            .mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'));
        const query = vi.fn().mockResolvedValue([
            {id: 1, type: 'mail'},
            {id: 2, type: 'mail'},
            {id: 3, type: 'messageDisplay'},
            {id: 4, type: 'content'},
            {id: 5, type: 'messageDisplay'},
            {id: 6, type: 'mail'},
            {id: 8},
            {id: -1, type: 'mail'},
        ]);
        installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {onClicked: {addListener: vi.fn()}},
            messageDisplay: {getDisplayedMessages},
            tabs: {query, executeScript, sendMessage},
        });

        await vi.waitFor(() => expect(executeScript).toHaveBeenCalledTimes(2));
        expect(executeScript.mock.calls).toEqual([
            [1, {file: THUNDERBIRD_MESSAGE_CONTENT_SCRIPT}],
            [5, {file: THUNDERBIRD_MESSAGE_CONTENT_SCRIPT}],
        ]);
        expect(sendMessage.mock.calls).toEqual([
            [1, {type: 'getFullPageTranslationState'}],
            [3, {type: 'getFullPageTranslationState'}],
            [5, {type: 'getFullPageTranslationState'}],
        ]);
        expect(getDisplayedMessages.mock.calls).toEqual([[1], [2], [3], [5], [6]]);

        // Supports legacy getDisplayedMessage and missing messageDisplay gracefully.
        const legacyExecute = vi.fn().mockResolvedValue(undefined);
        const legacySend = vi.fn().mockRejectedValue(new Error('Could not establish connection. Receiving end does not exist.'));
        installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {onClicked: {addListener: vi.fn()}},
            messageDisplay: {getDisplayedMessage: vi.fn().mockResolvedValueOnce({id: 9}).mockResolvedValueOnce(null)},
            tabs: {
                query: vi.fn().mockResolvedValue([{id: 11, type: 'mail'}, {id: 12, type: 'mail'}]),
                executeScript: legacyExecute,
                sendMessage: legacySend,
            },
        });
        await vi.waitFor(() => expect(legacyExecute).toHaveBeenCalledTimes(1));
        expect(legacyExecute).toHaveBeenCalledWith(11, {file: THUNDERBIRD_MESSAGE_CONTENT_SCRIPT});

        // Missing messageDisplay assumes a message may be displayed and still probes before injecting.
        const noDisplayExecute = vi.fn().mockResolvedValue(undefined);
        installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {onClicked: {addListener: vi.fn()}},
            tabs: {
                query: vi.fn().mockResolvedValue([{id: 13, type: 'mail'}]),
                executeScript: noDisplayExecute,
                sendMessage: vi.fn().mockRejectedValue(new Error('Receiving end does not exist.')),
            },
        });
        await vi.waitFor(() => expect(noDisplayExecute).toHaveBeenCalledTimes(1));
        expect(noDisplayExecute).toHaveBeenCalledWith(13, {file: THUNDERBIRD_MESSAGE_CONTENT_SCRIPT});

        // Startup tabs.query rejection stays silent and does not throw.
        const queryFailWarn = vi.fn();
        installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {onClicked: {addListener: vi.fn()}},
            tabs: {
                query: vi.fn().mockRejectedValue(new Error('query unavailable')),
                executeScript: vi.fn(),
                sendMessage: vi.fn(),
            },
        }, {warn: queryFailWarn});
        await Promise.resolve();
        await Promise.resolve();
        expect(queryFailWarn).not.toHaveBeenCalled();
    });

    it('serializes clicks per tab and polls after on-demand executeScript until async ESM content loader is ready', async () => {
        const clickListeners: Array<(tab: {id?: number}) => void> = [];
        const firstRead = deferred<{status: string; isTranslated: boolean}>();
        const executeScript = vi.fn().mockResolvedValue(undefined);
        const wait = vi.fn().mockResolvedValue(undefined);
        const sendMessage = vi.fn()
            // Tab 5 click 1: initial query fails -> executeScript -> 2 missing-receiver polls -> 3rd succeeds via firstRead -> fullPage
            .mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
            .mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
            .mockRejectedValueOnce('Could not establish connection. Receiving end does not exist.')
            .mockReturnValueOnce(firstRead.promise)
            .mockResolvedValueOnce({status: 'success'})
            // Tab 5 click 2 (queued behind click 1): queries state -> restore
            .mockResolvedValueOnce({status: 'success', isTranslated: true})
            .mockResolvedValueOnce({status: 'success'});
        installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {onClicked: {addListener: fn => clickListeners.push(fn)}},
            tabs: {sendMessage, executeScript},
        }, {wait});

        clickListeners[0]({id: 5});
        clickListeners[0]({id: 5});
        await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(2));
        expect(executeScript).toHaveBeenCalledTimes(1);
        expect(executeScript).toHaveBeenCalledWith(5, {file: THUNDERBIRD_MESSAGE_CONTENT_SCRIPT});
        expect(wait.mock.calls).toEqual([[50], [100]]);
        // Second click must wait until first click finishes.
        expect(sendMessage).toHaveBeenCalledTimes(4);

        firstRead.resolve({status: 'success', isTranslated: false});
        await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(7));
        expect(sendMessage.mock.calls.map(([, msg]) => msg)).toEqual([
            {type: 'getFullPageTranslationState'},
            {type: 'getFullPageTranslationState'},
            {type: 'getFullPageTranslationState'},
            {type: 'getFullPageTranslationState'},
            {type: 'contextMenuTranslate', action: 'fullPage'},
            {type: 'getFullPageTranslationState'},
            {type: 'contextMenuTranslate', action: 'restore'},
        ]);
    });

    it('uses default setTimeout wait, stops polling on non-receiver error, stale switch, or exhausted retries', async () => {
        vi.useFakeTimers();
        const clickListeners: Array<(tab: {id?: number}) => void> = [];
        const displayedListeners: Array<(tab: {id?: number}) => void> = [];
        const executeScript = vi.fn().mockResolvedValue(undefined);
        const warn = vi.fn();
        const sendMessage = vi.fn()
            // Click 1 (default setTimeout wait): initial fails -> executeScript -> 1st poll fails -> 50ms -> 2nd succeeds -> fullPage
            .mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
            .mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
            .mockResolvedValueOnce({status: 'success', isTranslated: false})
            .mockResolvedValueOnce({status: 'success'});

        installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {onClicked: {addListener: fn => clickListeners.push(fn)}},
            messageDisplay: {onMessagesDisplayed: {addListener: fn => displayedListeners.push(fn)}},
            tabs: {sendMessage, executeScript},
        }, {warn});

        clickListeners[0]({id: 1});
        await vi.advanceTimersByTimeAsync(50);
        expect(sendMessage).toHaveBeenCalledTimes(4);
        expect(sendMessage).toHaveBeenLastCalledWith(1, {type: 'contextMenuTranslate', action: 'fullPage'});
        expect(warn).not.toHaveBeenCalled();

        // Click 2: non-missing-receiver error (non-object / null) stops polling immediately without waiting.
        vi.useRealTimers();
        const waitSpy = vi.fn().mockResolvedValue(undefined);
        const clickListeners2: Array<(tab: {id?: number}) => void> = [];
        const displayedListeners2: Array<(tab: {id?: number}) => void> = [];
        const warn2 = vi.fn();
        const sendMessage2 = vi.fn()
            // Non-receiver error right after executeScript
            .mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
            .mockRejectedValueOnce(null);
        installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {onClicked: {addListener: fn => clickListeners2.push(fn)}},
            messageDisplay: {onMessagesDisplayed: {addListener: fn => displayedListeners2.push(fn)}},
            tabs: {sendMessage: sendMessage2, executeScript: vi.fn().mockResolvedValue(undefined)},
        }, {warn: warn2, wait: waitSpy});

        clickListeners2[0]({id: 2});
        await vi.waitFor(() => expect(warn2).toHaveBeenCalledTimes(1));
        expect(waitSpy).not.toHaveBeenCalled();

        // Click 3: exhausted retries (initial + 5 waits = 6 post-inject attempts) reports warning.
        sendMessage2.mockRejectedValue(new Error('Receiving end does not exist.'));
        clickListeners2[0]({id: 2});
        await vi.waitFor(() => expect(warn2).toHaveBeenCalledTimes(2));
        expect(waitSpy.mock.calls).toEqual([[50], [100], [150], [250], [400]]);

        // Stale cancellation: (a) initial query rejects after switch, (b) executeScript finishes after switch,
        // (c) post-inject query rejects after switch, and (d) queued click starts after switch.
        const initialGate = deferred<unknown>();
        const injectGate = deferred<void>();
        const pollGate = deferred<unknown>();
        const pollWaitGate = deferred<void>();
        const warn3 = vi.fn();
        const clickListeners3: Array<(tab: {id?: number}) => void> = [];
        const displayedListeners3: Array<(tab: {id?: number}) => void> = [];
        const exec3 = vi.fn()
            .mockReturnValueOnce(injectGate.promise)
            .mockResolvedValue(undefined);
        const send3 = vi.fn()
            // Case (a): initial query rejects after switch -> skips executeScript
            .mockReturnValueOnce(initialGate.promise)
            // Case (b): initial fails -> executeScript resolves after switch -> stops at start of queryStateAfterInject
            .mockRejectedValueOnce(new Error('Receiving end does not exist.'))
            // Case (c): initial fails -> executeScript resolves -> post-inject query rejects after switch -> stops inside catch
            .mockRejectedValueOnce(new Error('Receiving end does not exist.'))
            .mockReturnValueOnce(pollGate.promise)
            // Case (d): initial fails -> executeScript resolves -> post-inject query fails -> wait resolves after switch
            .mockRejectedValueOnce(new Error('Receiving end does not exist.'))
            .mockRejectedValueOnce(new Error('Receiving end does not exist.'));

        installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {onClicked: {addListener: fn => clickListeners3.push(fn)}},
            messageDisplay: {onMessagesDisplayed: {addListener: fn => displayedListeners3.push(fn)}},
            tabs: {sendMessage: send3, executeScript: exec3},
        }, {warn: warn3, wait: () => pollWaitGate.promise});

        // Case (a) + queued click invalidated before execute() begins
        clickListeners3[0]({id: 3});
        clickListeners3[0]({id: 3});
        await vi.waitFor(() => expect(send3).toHaveBeenCalledTimes(1));
        displayedListeners3[0]({id: 3});
        initialGate.reject(new Error('Receiving end does not exist.'));
        await Promise.resolve();
        await Promise.resolve();
        expect(exec3).not.toHaveBeenCalled();

        // Case (b)
        clickListeners3[0]({id: 3});
        await vi.waitFor(() => expect(exec3).toHaveBeenCalledTimes(1));
        displayedListeners3[0]({id: 3});
        injectGate.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(send3).toHaveBeenCalledTimes(2);

        // Case (c)
        clickListeners3[0]({id: 3});
        await vi.waitFor(() => expect(send3).toHaveBeenCalledTimes(4));
        displayedListeners3[0]({id: 3});
        pollGate.reject(new Error('Receiving end does not exist.'));
        await Promise.resolve();
        await Promise.resolve();

        // Case (d)
        clickListeners3[0]({id: 3});
        await vi.waitFor(() => expect(send3).toHaveBeenCalledTimes(6));
        displayedListeners3[0]({id: 3});
        pollWaitGate.resolve();
        await Promise.resolve();
        await Promise.resolve();

        // Also cover stale error on contextMenuTranslate (no warn when stale in outer catch)
        const staleErrGate = deferred<unknown>();
        const staleWarn = vi.fn();
        const staleSend = vi.fn()
            .mockResolvedValueOnce({status: 'success', isTranslated: false})
            .mockReturnValueOnce(staleErrGate.promise);
        const clickListeners4: Array<(tab: {id?: number}) => void> = [];
        const displayedListeners4: Array<(tab: {id?: number}) => void> = [];
        installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {onClicked: {addListener: fn => clickListeners4.push(fn)}},
            messageDisplay: {onMessagesDisplayed: {addListener: fn => displayedListeners4.push(fn)}},
            tabs: {sendMessage: staleSend},
        }, {warn: staleWarn});
        clickListeners4[0]({id: 4});
        await vi.waitFor(() => expect(staleSend).toHaveBeenCalledTimes(2));
        displayedListeners4[0]({id: 4});
        staleErrGate.reject(new Error('late error'));
        await Promise.resolve();
        await Promise.resolve();

        expect(warn3).not.toHaveBeenCalled();
        expect(staleWarn).not.toHaveBeenCalled();
    });

    it('prefers onMessagesDisplayed over onMessageDisplayed, avoids redundant badge updates, and supports legacy fallback', async () => {
        const clickListeners: Array<(tab: {id?: number}) => void> = [];
        const addSingleDisplayed = vi.fn();
        const multiDisplayedListeners: Array<(tab: {id?: number}) => void> = [];
        const removedListeners: Array<(tabId: number) => void> = [];
        const setBadgeText = vi.fn().mockResolvedValue(undefined);
        const setBadgeBackgroundColor = vi.fn().mockResolvedValue(undefined);
        const setBadgeTextColor = vi.fn().mockResolvedValue(undefined);
        const states = new TabTranslationStateStore();
        const onStateChanged = vi.fn();
        const inflightRead = deferred<{status: string; isTranslated: boolean}>();
        const sendMessage = vi.fn().mockReturnValueOnce(inflightRead.promise);

        const runtime = installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {
                onClicked: {addListener: fn => clickListeners.push(fn)},
                setBadgeText,
                setBadgeBackgroundColor,
                setBadgeTextColor,
            },
            messageDisplay: {
                onMessageDisplayed: {addListener: addSingleDisplayed},
                onMessagesDisplayed: {addListener: fn => multiDisplayedListeners.push(fn)},
            },
            tabs: {
                sendMessage,
                onRemoved: {addListener: fn => removedListeners.push(fn)},
            },
        }, {tabTranslationStates: states, onStateChanged});

        // Must register ONLY onMessagesDisplayed when both are available (no double reset!).
        expect(multiDisplayedListeners).toHaveLength(1);
        expect(addSingleDisplayed).not.toHaveBeenCalled();

        // Invalid tab IDs are no-ops for update and display change.
        await runtime.update(-1);
        multiDisplayedListeners[0]({});
        expect(setBadgeText).not.toHaveBeenCalled();
        expect(onStateChanged).not.toHaveBeenCalled();

        states.setTranslated(7, true, 'translating');
        await runtime.update(7);
        expect(setBadgeBackgroundColor).toHaveBeenLastCalledWith({tabId: 7, color: '#2563eb'});
        expect(setBadgeTextColor).toHaveBeenLastCalledWith({tabId: 7, color: '#ffffff'});
        expect(setBadgeText).toHaveBeenLastCalledWith({tabId: 7, text: '…'});

        states.setTranslated(7, true, 'translated');
        await runtime.update(7);
        expect(setBadgeBackgroundColor).toHaveBeenLastCalledWith({tabId: 7, color: '#15803d'});
        expect(setBadgeText).toHaveBeenLastCalledWith({tabId: 7, text: '✓'});

        states.setTranslated(7, true, 'error');
        await runtime.update(7);
        expect(setBadgeBackgroundColor).toHaveBeenLastCalledWith({tabId: 7, color: '#b45309'});
        expect(setBadgeText).toHaveBeenLastCalledWith({tabId: 7, text: '!'});

        // Site-disabled tab clears badge to idle.
        states.setSiteDisabled(7, true);
        await runtime.update(7);
        expect(setBadgeText).toHaveBeenLastCalledWith({tabId: 7, text: ''});
        states.setSiteDisabled(7, false);

        // Start a click, then switch displayed message in 3-pane before read resolves.
        setBadgeText.mockClear();
        states.setTranslated(7, true, 'translated');
        clickListeners[0]({id: 7});
        await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
        multiDisplayedListeners[0]({id: 7});
        expect(states.get(7).isTranslated).toBe(false);
        expect(onStateChanged).toHaveBeenCalledTimes(1);
        expect(onStateChanged).toHaveBeenCalledWith(7);
        // When onStateChanged is supplied, runtime delegates badge refresh instead of double-calling update().
        expect(setBadgeText).not.toHaveBeenCalled();

        // Stale click reply must NOT trigger contextMenuTranslate on the new email.
        inflightRead.resolve({status: 'success', isTranslated: false});
        await Promise.resolve();
        await Promise.resolve();
        expect(sendMessage).toHaveBeenCalledTimes(1);

        // Closing the tab deletes state cleanly.
        states.setTranslated(7, true, 'translated');
        removedListeners[0](7);
        expect(states.hasCompleteState(7)).toBe(false);

        // Fallback: when only onMessageDisplayed exists and onStateChanged is omitted, runtime updates badge directly.
        const legacyDisplayedListeners: Array<(tab: {id?: number}) => void> = [];
        const legacySetBadgeText = vi.fn().mockResolvedValue(undefined);
        const legacyStates = new TabTranslationStateStore();
        installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {
                onClicked: {addListener: vi.fn()},
                setBadgeText: legacySetBadgeText,
            },
            messageDisplay: {
                onMessageDisplayed: {addListener: fn => legacyDisplayedListeners.push(fn)},
            },
            tabs: {sendMessage: vi.fn()},
        }, {tabTranslationStates: legacyStates});
        expect(legacyDisplayedListeners).toHaveLength(1);
        legacyStates.setTranslated(9, true, 'translated');
        legacyDisplayedListeners[0]({id: 9});
        await vi.waitFor(() => expect(legacySetBadgeText).toHaveBeenCalledWith({tabId: 9, text: ''}));
        expect(legacyStates.get(9).isTranslated).toBe(false);
    });

    it('deduplicates identical badge updates, handles mid-flight preemption, optional color setters, and badge errors', async () => {
        const bgGate1 = deferred<void>();
        const textColorGate = deferred<void>();
        const failGate = deferred<void>();
        const setBadgeBackgroundColor = vi.fn()
            .mockReturnValueOnce(bgGate1.promise)
            .mockResolvedValueOnce(undefined)
            .mockReturnValueOnce(failGate.promise)
            .mockRejectedValueOnce(new Error('current badge failure'));
        const setBadgeTextColor = vi.fn()
            .mockReturnValueOnce(textColorGate.promise)
            .mockResolvedValue(undefined);
        const setBadgeText = vi.fn().mockResolvedValue(undefined);
        const states = new TabTranslationStateStore();
        const warn = vi.fn();

        const runtime = installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {
                onClicked: {addListener: vi.fn()},
                setBadgeText,
                setBadgeBackgroundColor,
                setBadgeTextColor,
            },
            tabs: {sendMessage: vi.fn()},
        }, {tabTranslationStates: states, warn});

        // Dedup: calling update twice for the same status while in-flight returns the same job promise.
        states.setTranslated(1, true, 'translating');
        const firstJob = runtime.update(1);
        const dedupJob = runtime.update(1);
        expect(dedupJob).toBe(firstJob);
        await vi.waitFor(() => expect(setBadgeBackgroundColor).toHaveBeenCalledTimes(1));

        // Queue two newer updates while firstJob is waiting on setBadgeBackgroundColor:
        // job2 is preempted BEFORE its body starts; firstJob is preempted right AFTER setBadgeBackgroundColor;
        // job3 runs setBadgeBackgroundColor -> pauses at setBadgeTextColor, then preempted by job4 (idle).
        states.setTranslated(1, true, 'error');
        const preemptedQueuedJob = runtime.update(1);
        states.setTranslated(1, true, 'translated');
        const midTextColorJob = runtime.update(1);
        bgGate1.resolve();
        await firstJob;
        await preemptedQueuedJob;
        await vi.waitFor(() => expect(setBadgeTextColor).toHaveBeenCalledTimes(1));

        states.reset(1);
        const finalIdleJob = runtime.update(1);
        textColorGate.resolve();
        await midTextColorJob;
        await finalIdleJob;
        expect(setBadgeText).toHaveBeenCalledTimes(1);
        expect(setBadgeText).toHaveBeenLastCalledWith({tabId: 1, text: ''});

        // Superseded error must NOT warn; active error MUST warn.
        states.setTranslated(1, true, 'translating');
        const supersededErrJob = runtime.update(1);
        await vi.waitFor(() => expect(setBadgeBackgroundColor).toHaveBeenCalledTimes(3));
        states.setTranslated(1, true, 'error');
        const activeErrJob = runtime.update(1);
        failGate.reject(new Error('stale badge failure'));
        await supersededErrJob;
        await activeErrJob;
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain('角标失败');

        // Minimal action without setBadgeBackgroundColor / setBadgeTextColor still sets badge text.
        const minimalText = vi.fn().mockResolvedValue(undefined);
        const minimalStates = new TabTranslationStateStore();
        const minimalRuntime = installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {
                onClicked: {addListener: vi.fn()},
                setBadgeText: minimalText,
            },
            tabs: {sendMessage: vi.fn()},
        }, {tabTranslationStates: minimalStates});
        minimalStates.setTranslated(2, true, 'translated');
        await minimalRuntime.update(2);
        expect(minimalText).toHaveBeenCalledWith({tabId: 2, text: '✓'});
    });

    it('does not start translation when the displayed message has no content runtime', async () => {
        const listener = vi.fn();
        const sendMessage = vi.fn().mockResolvedValue({status: 'disabled'});
        installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {onClicked: {addListener: listener}},
            tabs: {sendMessage},
        });
        listener.mock.calls[0][0]({id: 9});
        await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    });

    it('reports registration and interaction failures via custom warn or default console.warn without throwing', async () => {
        const warnings = vi.fn();
        const listener = vi.fn();
        const sendMessage = vi.fn().mockRejectedValue(new Error('no message display'));
        installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockRejectedValue(new Error('no permission'))},
            messageDisplayAction: {onClicked: {addListener: listener}},
            tabs: {sendMessage},
        }, warnings);
        listener.mock.calls[0][0]({id: 4});
        await vi.waitFor(() => expect(warnings).toHaveBeenCalledTimes(2));
        expect(warnings.mock.calls[0][0]).toContain('注册 Thunderbird');
        expect(warnings.mock.calls[1][0]).toContain('邮件翻译操作失败');

        const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        installThunderbirdMessageRuntime({
            messageDisplayScripts: {register: vi.fn().mockRejectedValue(new Error('default warn check'))},
            messageDisplayAction: {onClicked: {addListener: vi.fn()}},
            tabs: {sendMessage: vi.fn()},
        });
        await vi.waitFor(() => expect(consoleWarn).toHaveBeenCalledTimes(1));
        expect(consoleWarn.mock.calls[0][0]).toContain('注册 Thunderbird');
    });

    it('routes Thunderbird popup translate/restore through on-demand executeScript fallback and syncs badge state', async () => {
        const executeScript = vi.fn().mockResolvedValue(undefined);
        const wait = vi.fn().mockResolvedValue(undefined);
        const setBadgeText = vi.fn().mockResolvedValue(undefined);
        const setBadgeBackgroundColor = vi.fn().mockResolvedValue(undefined);
        const setBadgeTextColor = vi.fn().mockResolvedValue(undefined);
        const states = new TabTranslationStateStore();
        const sendMessage = vi.fn()
            // fullPage: missing receiver -> executeScript -> 1st poll fails -> 2nd succeeds -> contextMenuTranslate(fullPage)
            .mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
            .mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
            .mockResolvedValueOnce({status: 'success', isTranslated: false})
            .mockResolvedValueOnce({status: 'success', isTranslated: true, toolbarStatus: 'translating', documentToken: 'tb-doc-1'})
            // restore: already injected -> contextMenuTranslate(restore)
            .mockResolvedValueOnce({status: 'success', isTranslated: true})
            .mockResolvedValueOnce({status: 'success', isTranslated: false, toolbarStatus: 'idle', documentToken: 'tb-doc-1'});

        const api: ThunderbirdMessageApi = {
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {
                onClicked: {addListener: vi.fn()},
                setBadgeText,
                setBadgeBackgroundColor,
                setBadgeTextColor,
            },
            messageDisplay: {
                getDisplayedMessages: vi.fn().mockResolvedValue({messages: [{id: 42}]}),
            },
            tabs: {
                get: vi.fn().mockResolvedValue({id: 7, type: 'mail'}),
                executeScript,
                sendMessage,
            },
        };

        const runtime = installThunderbirdMessageRuntime(api, {tabTranslationStates: states});
        const onStateChanged = vi.fn((tabId: number) => { void runtime.update(tabId); });
        const handler = createThunderbirdPopupTranslateHandler(api, {
            runtimeId: 'ext-tb',
            extensionOrigin: 'moz-extension://ext-tb/',
            tabTranslationStates: states,
            onStateChanged,
            wait,
        });

        const sender = {id: 'ext-tb', url: 'moz-extension://ext-tb/popup.html'};
        const translated = await handler.handle(
            {type: THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE, tabId: 7, action: 'fullPage'},
            {sender},
        );
        expect(translated).toEqual({status: 'success', isTranslated: true, toolbarStatus: 'translating', documentToken: 'tb-doc-1'});
        expect(executeScript).toHaveBeenCalledTimes(1);
        expect(executeScript).toHaveBeenCalledWith(7, {file: THUNDERBIRD_MESSAGE_CONTENT_SCRIPT});
        expect(wait).toHaveBeenCalledWith(50);
        expect(states.get(7)).toMatchObject({isTranslated: true, toolbarStatus: 'translating'});
        expect(onStateChanged).toHaveBeenCalledWith(7);
        await vi.waitFor(() => expect(setBadgeText).toHaveBeenLastCalledWith({tabId: 7, text: '…'}));

        const restored = await handler.handle(
            {type: THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE, tabId: 7, action: 'restore'},
            {sender},
        );
        expect(restored).toEqual({status: 'success', isTranslated: false, toolbarStatus: 'idle', documentToken: 'tb-doc-1'});
        expect(executeScript).toHaveBeenCalledTimes(1);
        expect(states.get(7)).toMatchObject({isTranslated: false, toolbarStatus: 'idle'});
        await vi.waitFor(() => expect(setBadgeText).toHaveBeenLastCalledWith({tabId: 7, text: ''}));
    });

    it('rejects untrusted senders, non-mail tabs, empty displays, and mid-inject email switches gracefully', async () => {
        const executeScript = vi.fn().mockResolvedValue(undefined);
        const sendMessage = vi.fn();
        const getTab = vi.fn();
        const getDisplayedMessages = vi.fn();
        const warn = vi.fn();
        const api: ThunderbirdMessageApi = {
            messageDisplayScripts: {register: vi.fn().mockResolvedValue({})},
            messageDisplayAction: {onClicked: {addListener: vi.fn()}},
            messageDisplay: {getDisplayedMessages},
            tabs: {get: getTab, executeScript, sendMessage},
        };
        const handler = createThunderbirdPopupTranslateHandler(api, {
            runtimeId: 'ext-tb',
            extensionOrigin: 'moz-extension://ext-tb/',
            wait: vi.fn().mockResolvedValue(undefined),
            warn,
        });
        const trustedSender = {id: 'ext-tb', url: 'moz-extension://ext-tb/popup.html'};

        // Untrusted sender / bad origin / invalid args
        await expect(handler.handle({type: THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE, tabId: 7, action: 'fullPage'}, {sender: {id: 'other'}}))
            .resolves.toEqual({status: 'unavailable', reason: 'untrusted-sender'});
        await expect(handler.handle({type: THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE, tabId: 7, action: 'fullPage'}, {sender: {id: 'ext-tb', url: 'https://evil.example/'}}))
            .resolves.toEqual({status: 'unavailable', reason: 'untrusted-sender'});
        await expect(handler.handle({type: THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE, tabId: -1, action: 'fullPage'}, {sender: trustedSender}))
            .resolves.toEqual({status: 'unavailable', reason: 'invalid-tab'});
        await expect(handler.handle({type: THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE, tabId: 7, action: 'section'}, {sender: trustedSender}))
            .resolves.toEqual({status: 'unavailable', reason: 'invalid-action'});

        // Non-mail tab (e.g. Calendar / Settings / Add-ons) must NOT call executeScript
        getTab.mockResolvedValueOnce({id: 7, type: 'content'});
        await expect(handler.handle({type: THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE, tabId: 7, action: 'fullPage'}, {sender: trustedSender}))
            .resolves.toEqual({status: 'unavailable', reason: 'not-mail-tab'});

        // Empty 3-pane selection (no email open) must NOT call executeScript
        getTab.mockResolvedValueOnce({id: 7, type: 'mail'});
        getDisplayedMessages.mockResolvedValueOnce({messages: []});
        await expect(handler.handle({type: THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE, tabId: 7, action: 'fullPage'}, {sender: trustedSender}))
            .resolves.toEqual({status: 'unavailable', reason: 'no-displayed-message'});
        expect(executeScript).not.toHaveBeenCalled();

        // Switched email mid-injection aborts cleanly without translating the new email
        getTab.mockResolvedValueOnce({id: 7, type: 'mail'});
        getDisplayedMessages.mockResolvedValueOnce({messages: [{id: 100}]}).mockResolvedValueOnce({messages: [{id: 101}]});
        sendMessage.mockRejectedValueOnce(new Error('Receiving end does not exist.'))
            .mockResolvedValueOnce({status: 'success', isTranslated: false});
        await expect(handler.handle({type: THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE, tabId: 7, action: 'fullPage'}, {sender: trustedSender}))
            .resolves.toEqual({status: 'unavailable', reason: 'stale-message'});
        expect(executeScript).toHaveBeenCalledTimes(1);
        expect(sendMessage).toHaveBeenCalledTimes(2);

        // Missing MailExtension API returns unsupported
        const unsupportedHandler = createThunderbirdPopupTranslateHandler({tabs: {sendMessage}}, {
            runtimeId: 'ext-tb',
            extensionOrigin: 'moz-extension://ext-tb/',
        });
        await expect(unsupportedHandler.handle({type: THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE, tabId: 7, action: 'fullPage'}, {sender: trustedSender}))
            .resolves.toEqual({status: 'unavailable', reason: 'unsupported'});
        expect(warn).not.toHaveBeenCalled();

        expect(createThunderbirdBackgroundHandlers({browser: 'chrome'}, api, {runtimeId: 'ext-tb'})).toEqual([]);
        expect(createThunderbirdBackgroundHandlers({browser: 'thunderbird'}, api, {runtimeId: 'ext-tb'}).map(item => item.type))
            .toEqual([THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE]);
    });
});
