/**
 * @file src/services/config/githubGistSyncClient.ts
 * 文件职责：为 GitHub Gist 云同步设置页提供类型化的可信后台请求客户端。
 * 主要内容：组合共用云备份预览事务客户端、连接管理助手（读取脱敏摘要、测试、保存、清除）与定时自动同步控制助手。
 * 模块边界：不持有完整配置或 PAT 持久化；仅在可信设置页发送请求，令牌仅由后台加密存储保存且从不回显。
 */
import {GITHUB_GIST_MESSAGE_TYPE} from '@/src/platform/github-gist/constants';
import type {GitHubGistConnectionInput, GitHubGistConnectionSummary} from '@/src/platform/github-gist/connection';
import {
    createCloudAutoSyncClientHelpers,
    createCloudBackupClient,
    createCloudConnectionClientHelpers,
} from './cloudBackupClient';

export {GITHUB_GIST_MESSAGE_TYPE};
export type {GitHubGistConnectionInput, GitHubGistConnectionSummary};

const client = createCloudBackupClient(GITHUB_GIST_MESSAGE_TYPE);

export const githubGistSyncClient = {
    ...client,
    ...createCloudConnectionClientHelpers<GitHubGistConnectionSummary, GitHubGistConnectionInput>(client.request),
    ...createCloudAutoSyncClientHelpers(client.request),
};
