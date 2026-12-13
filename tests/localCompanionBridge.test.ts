/**
 * @file tests/localCompanionBridge.test.ts
 * 文件职责：经真实临时回环端口检查伴侣 CLI 与扩展客户端之间的配对、模型映射和撤销。
 * 主要内容：仅在原生模型服务边界返回固定结果。
 * 模块边界：不下载模型、不访问外网或用户服务。
 */
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {createInterface} from 'node:readline';
import {expect, it} from 'vitest';
import {createLocalCompanionClient} from '@/src/platform/local-companion/client';
import {LOCAL_TRANSLATION_MODEL_IDS} from '@/src/core/config/localTranslation';

it.each([
    {id: 'netprojects/Hy-MT3-1.8B-MLX-4bit', model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan3},
    {id: 'hy-mt3-flash:1.8b', model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan3, owned_by: 'FastFlowLM'},
    {id: 'hy-mt2-flash:1.8b', model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan, owned_by: 'FastFlowLM'},
])('pairs once, forwards only $id, and revokes access on unpair', async ({id, model, owned_by}) => {
    const received: unknown[] = [];
    const backend = createServer(async (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/v1/models') return res.end(JSON.stringify({data: [{id: 'other'}, {id, owned_by}]}));
        let input = '';
        for await (const chunk of req) input += chunk;
        received.push({url: req.url, auth: req.headers.authorization, body: JSON.parse(input)});
        res.end(JSON.stringify({choices: [{message: {content: '语法'}, finish_reason: 'stop'}]}));
    }).listen(0, '127.0.0.1');
    await once(backend, 'listening');
    const address = backend.address() as {port: number};
    const child = spawn(process.execPath, ['scripts/local-companion/hy-mt.mjs', '--server-port', String(address.port), '--model', id, '--port', '0']);
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    try {
        const baseUrl = (await lines.next()).value.split(' ').at(-1);
        const code = (await lines.next()).value.split(' ').at(-1);
        let token: string | undefined;
        const client = createLocalCompanionClient({tokenStore: {
            read: async () => token, write: async value => {token = value;}, clear: async () => {token = undefined;},
        }});
        const {capabilities, service} = await client.discoverCapabilities(baseUrl);
        expect(service.hardware).toBeUndefined();
        expect(service.name).toBe(owned_by ? 'Hy-MT · FastFlowLM' : 'Hy-MT');
        expect(capabilities.llm?.model).toBe(model);
        const endpoint = capabilities.llm!.endpoint;
        await client.pair(baseUrl, code);
        const old = token;
        await expect(client.pair(baseUrl, code)).rejects.toMatchObject({code: 'auth-failed'});
        await expect(client.invokeCapability(baseUrl, endpoint, {model: 'other'})).rejects.toMatchObject({code: 'invalid-response'});
        const messages = [{role: 'user', content: 'Syntax'}];
        await expect(client.invokeCapability(baseUrl, endpoint, {model, messages})).resolves.toMatchObject({
            choices: [{message: {content: '语法'}}],
        });
        await client.unpair(baseUrl);
        token = old;
        await expect(client.invokeCapability(baseUrl, endpoint, {model, messages})).rejects.toMatchObject({code: 'auth-failed'});
        expect((await client.getPairingStatus()).paired).toBe(false);
        expect(received).toEqual([{url: '/v1/chat/completions', auth: undefined, body: {model: id, messages, stream: false}}]);
    } finally {
        child.kill();
        backend.close();
        backend.closeAllConnections();
    }
});
