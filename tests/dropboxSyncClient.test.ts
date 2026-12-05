import {describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({send: vi.fn()}));
vi.mock('webextension-polyfill', () => ({default: {runtime: {sendMessage: mocks.send}}}));

import {dropboxSyncClient as client} from '@/src/services/config/dropboxSyncClient';
import {DROPBOX_SYNC_MESSAGE_TYPE} from '@/src/platform/dropbox/constants';

describe('Dropbox sync message client', () => {
    it('routes all sync, delete, and passphrase operations under the isolated Dropbox message type', async () => {
        mocks.send.mockReset();
        mocks.send.mockResolvedValue({success: true, data: {ok: true}});

        await client.status();
        await client.prepare(false);
        await client.commit('preview-1', 'merge', {'0': 'remote'});
        await client.cancel('preview-1');
        await client.prepareDelete();
        await client.commitDelete('delete-1');
        await client.passphraseStatus();

        expect(mocks.send.mock.calls.map(([msg]) => msg.type)).toEqual(
            Array(7).fill(DROPBOX_SYNC_MESSAGE_TYPE),
        );
        expect(mocks.send.mock.calls.map(([msg]) => msg.action)).toEqual([
            'status',
            'prepare',
            'commit',
            'cancel',
            'prepareDelete',
            'commitDelete',
            'passphraseStatus',
        ]);
        expect(mocks.send.mock.calls.every(([msg]) => typeof msg.clientId === 'string')).toBe(true);
    });

    it('preserves structured errorKey from background responses', async () => {
        mocks.send.mockResolvedValueOnce({
            success: false,
            error: 'Dropbox 授权已取消',
            errorKey: 'settings.dropbox.error.canceled',
        });
        await expect(client.prepare(false)).rejects.toMatchObject({
            message: 'Dropbox 授权已取消',
            errorKey: 'settings.dropbox.error.canceled',
        });
    });
});
