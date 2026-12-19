import {describe, expect, it, vi} from 'vitest';

import {
  LOCAL_VIDEO_MODEL_BUSY_ERROR,
  LOCAL_VIDEO_MODEL_CANCELLED_ERROR,
  LOCAL_VIDEO_MODEL_DOWNLOAD_ERROR,
  LOCAL_VIDEO_MODEL_SHARED_DIRECTORY_PERMISSION_ERROR,
  LOCAL_VIDEO_MODEL_STATUS_ERROR,
  LOCAL_VIDEO_MODEL_STORAGE_QUOTA_ERROR,
  LOCAL_VIDEO_MODEL_TIMEOUT_ERROR,
  requestDownloadedLocalVideoModels,
  requestLocalVideoModelDownload,
} from '@/src/features/video-subtitle/content/localModelReadiness';

describe('local video model readiness port', () => {
  it('returns the normalized, de-duplicated list of cached models', async () => {
    const sendMessage = vi.fn(async (message: {type: string}) => {
      expect(message).toEqual({type: 'fluentReadGetLocalVideoModelState'});
      return {success: true, models: ['base', 'tiny', 'tiny']};
    });

    await expect(requestDownloadedLocalVideoModels(sendMessage)).resolves.toEqual(['base', 'tiny']);
  });

  it('treats a valid empty list as nothing downloaded without confusing it with a failed read', async () => {
    await expect(requestDownloadedLocalVideoModels(vi.fn(async () => ({success: true, models: []})))).resolves.toEqual([]);
  });

  it.each([
    undefined,
    null,
    {success: false, models: []},
    {success: true},
    {success: true, models: null},
    {success: true, models: 'tiny'},
    {success: true, models: ['tiny', 'not-a-model']},
    {success: true, models: ['']},
    {success: true, models: [42]},
  ])('rejects malformed or unsuccessful response %#', async (response) => {
    await expect(requestDownloadedLocalVideoModels(vi.fn(async () => response))).rejects.toThrow(LOCAL_VIDEO_MODEL_STATUS_ERROR);
  });

  it('maps a rejected message port to the actionable status error', async () => {
    await expect(requestDownloadedLocalVideoModels(
      vi.fn(async () => { throw new Error('background unavailable'); }),
    )).rejects.toThrow(LOCAL_VIDEO_MODEL_STATUS_ERROR);
  });
});

describe('local video model download port', () => {
  it('requests only the confirmed normalized model and returns the recorded list', async () => {
    const sendMessage = vi.fn(async (message: {type: string; model: string}) => {
      expect(message).toEqual({type: 'fluentReadPrepareLocalVideoModel', model: 'small'});
      return {success: true, model: 'small', models: ['base', 'small']};
    });
    await expect(requestLocalVideoModelDownload('unknown', sendMessage)).resolves.toEqual(['base', 'small']);
    await expect(requestLocalVideoModelDownload('base', vi.fn(async () => ({success: true}))))
      .resolves.toEqual(['base']);
  });

  it.each([
    '模型文件下载失败（404）',
    'Hugging Face / HF Mirror / ModelScope connection failed',
    'https://hf-mirror.com/onnx-community/whisper-tiny/resolve/main/config.json returned 503',
  ])('shows an actionable error without exposing background diagnostics: %s', async error => {
    await expect(requestLocalVideoModelDownload('tiny', vi.fn(async () => ({success: false, error}))))
      .rejects.toThrow(LOCAL_VIDEO_MODEL_DOWNLOAD_ERROR);
  });

  it.each([
    [LOCAL_VIDEO_MODEL_SHARED_DIRECTORY_PERMISSION_ERROR, LOCAL_VIDEO_MODEL_SHARED_DIRECTORY_PERMISSION_ERROR],
    ['共享模型目录需要重新授权，请在设置中重新选择同一文件夹', LOCAL_VIDEO_MODEL_SHARED_DIRECTORY_PERMISSION_ERROR],
    ['模型存储空间不足', LOCAL_VIDEO_MODEL_STORAGE_QUOTA_ERROR],
    ['QuotaExceededError: disk full', LOCAL_VIDEO_MODEL_STORAGE_QUOTA_ERROR],
    ['模型下载超过总等待时限', LOCAL_VIDEO_MODEL_TIMEOUT_ERROR],
    ['模型下载已取消', LOCAL_VIDEO_MODEL_CANCELLED_ERROR],
    ['正在清除模型，请稍后重试', LOCAL_VIDEO_MODEL_BUSY_ERROR],
  ])('preserves actionable non-diagnostic download errors (%s)', async (rawError, expectedError) => {
    await expect(requestLocalVideoModelDownload('small', vi.fn(async () => ({success: false, error: rawError}))))
      .rejects.toThrow(expectedError);
  });

  it('maps missing responses and rejected message ports to the actionable download error', async () => {
    await expect(requestLocalVideoModelDownload('tiny', vi.fn(async () => undefined)))
      .rejects.toThrow(LOCAL_VIDEO_MODEL_DOWNLOAD_ERROR);
    await expect(requestLocalVideoModelDownload('tiny', vi.fn(async () => { throw new Error('Extension context invalidated'); })))
      .rejects.toThrow(LOCAL_VIDEO_MODEL_DOWNLOAD_ERROR);
    await expect(requestLocalVideoModelDownload('tiny', vi.fn(async () => { throw new Error('https://huggingface.co/ unavailable'); })))
      .rejects.toThrow(LOCAL_VIDEO_MODEL_DOWNLOAD_ERROR);
    await expect(requestLocalVideoModelDownload('tiny', vi.fn(async () => { throw 'port closed'; })))
      .rejects.toThrow(LOCAL_VIDEO_MODEL_DOWNLOAD_ERROR);
  });

  it('times out hung status and download messages so the X player never stays stuck checking or downloading', async () => {
    vi.useFakeTimers();
    try {
      const pendingStatus = requestDownloadedLocalVideoModels(
        vi.fn(() => new Promise(() => undefined)),
        50,
      );
      const statusCheck = expect(pendingStatus).rejects.toThrow(LOCAL_VIDEO_MODEL_STATUS_ERROR);
      await vi.advanceTimersByTimeAsync(51);
      await statusCheck;
      expect(vi.getTimerCount()).toBe(0);

      const pendingDownload = requestLocalVideoModelDownload(
        'small',
        vi.fn(() => new Promise(() => undefined)),
        50,
      );
      const downloadCheck = expect(pendingDownload).rejects.toThrow(LOCAL_VIDEO_MODEL_DOWNLOAD_ERROR);
      await vi.advanceTimersByTimeAsync(51);
      await downloadCheck;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
