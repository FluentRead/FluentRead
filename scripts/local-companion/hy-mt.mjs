#!/usr/bin/env node
// FOCP adapter for one local Hy-MT model. Run with a GGUF file, or --server-port for an existing native server.
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {basename, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {parseArgs} from 'node:util';

const {values, positionals} = parseArgs({
    allowPositionals: true,
    options: {'server-port': {type: 'string'}, port: {type: 'string', default: '18745'}},
});
const host = '127.0.0.1';
const endpoint = '/v1/fluentread/llm/chat/completions';
const pairEndpoint = '/v1/fluentread/pair';
const secret = () => randomBytes(24).toString('base64url');
const service = {id: 'hy-mt', name: 'Hy-MT', version: '1.0'};

function port(value) {
    if (!/^\d+$/.test(value) || +value < 1 || +value > 65535) throw new Error(`Invalid port: ${value}`);
    return +value;
}

function modelId(name) {
    const match = /^Hy-MT([23])-1\.8B(?:-|\.gguf$|$)/i.exec(basename(name));
    if (!match) throw new Error('Expected a Hy-MT2-1.8B or Hy-MT3-1.8B model.');
    return `tencent/Hy-MT${match[1]}-1.8B-GGUF`;
}

async function launch(file) {
    const model = modelId(file);
    const key = secret();
    const child = spawn(process.env.LLAMA_SERVER || 'llama-server', [
        '--host', host, '--port', '0', '--no-webui', '--verbosity', '4',
        '-m', resolve(file), '--alias', model, '-ngl', 'auto', '-c', '4096', '--parallel', '2',
    ], {env: {...process.env, LLAMA_API_KEY: key}, stdio: ['ignore', 'inherit', 'pipe']});
    process.on('exit', () => child.kill());
    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));
    child.on('exit', code => process.exit(code ?? 1));
    let device;
    for await (const line of createInterface({input: child.stderr})) {
        const buffer = /load_tensors:\s+(\S+) model buffer size/.exec(line);
        if (buffer && !buffer[1].startsWith('CPU')) device = buffer[1];
        if (/offloaded [1-9]/.test(line)) console.log(line);
        const listening = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(line);
        if (listening) {
            if (device) service.hardware = device;
            child.stderr.resume();
            return {port: port(listening[1]), name: model, key};
        }
        if (/error|failed/i.test(line)) console.error(line);
    }
    throw new Error('llama-server exited before loading the model.');
}

async function connect(value) {
    const serverPort = port(value);
    const response = await fetch(`http://${host}:${serverPort}/v1/models`, {
        redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Model discovery failed: HTTP ${response.status}`);
    const {data} = await response.json();
    if (data.length !== 1) throw new Error('Use a dedicated server with one local Hy-MT model.');
    return {port: serverPort, name: data[0].id};
}

if (positionals.length !== (values['server-port'] ? 0 : 1)) {
    throw new Error('Usage: node scripts/local-companion/hy-mt.mjs <model.gguf> | --server-port <port>');
}
const backend = values['server-port'] ? await connect(values['server-port']) : await launch(positionals[0]);
const model = modelId(backend.name);
const manifest = {
    protocol: 'fluentread-open-capability', version: '1.1', service,
    auth: {type: 'bearer', required: true, pairEndpoint},
    capabilities: {llm: {protocol: 'openai-chat-completions', model, endpoint}},
};
let code, token;
function resetPairing() {
    token = undefined;
    code = secret();
    console.log(`Pairing code: ${code}`);
}

const server = createServer(async (req, res) => {
    function reply(status, value = {}) {
        res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
        res.end(JSON.stringify(value));
    }
    const origin = req.headers.origin;
    if (origin && !/^(?:chrome|moz|safari-web)-extension:\/\//.test(origin)) return reply(403);
    if (req.method === 'GET' && req.url === '/.well-known/fluentread-capabilities.json') return reply(200, manifest);
    if (req.method === 'GET' && req.url === '/health') return reply(200, service);
    if (req.method !== 'POST') return reply(404);
    try {
        let input = '';
        for await (const chunk of req.setEncoding('utf8')) {
            input += chunk;
            if (input.length > 16384) return reply(413);
        }
        const body = JSON.parse(input);
        if (req.url === pairEndpoint) {
            if (!code || body.code !== code) return reply(403);
            code = undefined;
            token = secret();
            return reply(200, {bridgeToken: token});
        }
        if (!token || req.headers.authorization !== `Bearer ${token}`) return reply(401);
        if (req.url === '/v1/fluentread/unpair') {
            resetPairing();
            return reply(200);
        }
        if (req.url !== endpoint || body.model !== model) return reply(404);
        const controller = new AbortController();
        res.on('close', () => controller.abort());
        const response = await fetch(`http://${host}:${backend.port}/v1/chat/completions`, {
            method: 'POST', redirect: 'error', signal: controller.signal,
            headers: {'Content-Type': 'application/json', ...(backend.key ? {Authorization: `Bearer ${backend.key}`} : {})},
            body: JSON.stringify({...body, model: backend.name, stream: false}),
        });
        if (!response.ok) return reply(response.status);
        reply(200, await response.json());
    } catch (error) {
        if (!res.destroyed) reply(error instanceof SyntaxError ? 400 : 502);
    }
});
server.listen(values.port === '0' ? 0 : port(values.port), host, () => {
    console.log(`${model} · ${service.hardware ?? 'local'} · http://${host}:${server.address().port}`);
    resetPairing();
});
