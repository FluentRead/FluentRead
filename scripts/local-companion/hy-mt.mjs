#!/usr/bin/env node
// FOCP adapter for one local Hy-MT model. Run with a GGUF file, or --server-port for an existing native server.
import {spawn, spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {basename, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {parseArgs} from 'node:util';

const {values, positionals} = parseArgs({
    allowPositionals: true,
    options: {'server-port': {type: 'string'}, model: {type: 'string'}, port: {type: 'string', default: '18745'}},
});
const host = '127.0.0.1';
const endpoint = '/v1/fluentread/llm/chat/completions';
const pairEndpoint = '/v1/fluentread/pair';
const secret = () => randomBytes(24).toString('base64url');
const service = {id: 'hy-mt', name: 'Hy-MT', version: '1.0'};
const executable = process.env.LLAMA_SERVER || 'llama-server';

function port(value) {
    if (!/^\d+$/.test(value) || +value < 1 || +value > 65535) throw new Error(`Invalid port: ${value}`);
    return +value;
}

function modelId(name) {
    // FastFlowLM uses model tags, MLX normally returns a repository ID.
    const match = /^hy-mt([23])-flash:1\.8b$/.exec(name) ?? /^Hy-MT([23])-1\.8B(?:-|\.gguf$|$)/i.exec(basename(name));
    if (!match) throw new Error('Expected a Hy-MT2-1.8B or Hy-MT3-1.8B model.');
    return `tencent/Hy-MT${match[1]}-1.8B-GGUF`;
}

// Unlike CUDA, HIP and Metal, llama.cpp's OpenVINO backend defaults to CPU even with an NPU.
function openVinoCandidates() {
    if (process.env.GGML_OPENVINO_DEVICE) return [];
    const result = spawnSync(executable, ['--list-devices'], {encoding: 'utf8', timeout: 10_000});
    if (result.error?.code === 'ENOENT') throw new Error('Install llama-server or set LLAMA_SERVER to its path.');
    // With several adapters OpenVINO accepts GPU.0, GPU.1, etc. but not the bare GPU alias.
    const listed = `${result.stdout}\n${result.stderr}`.matchAll(/GGML_OPENVINO_DEVICE=((?:NPU|GPU)(?:\.\d+)?)(?=\s|$)/g);
    const devices = [...new Set(Array.from(listed, match => match[1]))];
    return devices.sort((a, b) => Number(b.startsWith('NPU')) - Number(a.startsWith('NPU')));
}

async function startServer(file, model, openVinoDevice) {
    const key = secret();
    const env = {...process.env, LLAMA_API_KEY: key};
    if (openVinoDevice) env.GGML_OPENVINO_DEVICE = openVinoDevice;
    const child = spawn(executable, [
        '--host', host, '--port', '0', '--no-webui', '--verbosity', '4',
        '-m', resolve(file), '--alias', model, '-ngl', 'auto',
        ...(env.GGML_OPENVINO_DEVICE ? ['-c', '2048', '--parallel', '1'] : ['-c', '4096', '--parallel', '2']),
    ], {env, stdio: ['ignore', 'inherit', 'pipe']});
    const stop = () => child.kill();
    process.once('exit', stop);
    child.once('error', error => child.stderr.destroy(error));
    let device, selected;
    for await (const line of createInterface({input: child.stderr})) {
        const openVino = /OpenVINO: using device (\S+)/.exec(line);
        if (openVino) selected = openVino[1];
        // Even CPU-only builds can print "offloaded … to GPU". Pinned host memory isn't VRAM.
        const buffer = /load_tensors:\s+(\S+) model buffer size\s*=\s*([\d.]+)/.exec(line);
        if (buffer && Number(buffer[2]) > 0 && !/host/i.test(buffer[1])) {
            if (buffer[1].startsWith('CPU')) device ??= 'CPU';
            else device = buffer[1];
        }
        const listening = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(line);
        if (listening) {
            if (device) service.hardware = selected && /openvino/i.test(device) ? `OpenVINO ${selected}` : device;
            child.once('exit', code => process.exit(code ?? 1));
            child.stderr.resume();
            return {port: port(listening[1]), name: model, key};
        }
        if (/error|failed/i.test(line)) console.error(line);
    }
    process.off('exit', stop);
    throw new Error('llama-server exited before loading the model.');
}

async function launch(file) {
    const model = modelId(file);
    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));
    for (const device of openVinoCandidates()) {
        try { return await startServer(file, model, device); }
        catch (error) { console.error(`OpenVINO ${device}: ${error.message} Trying the next device.`); }
    }
    return startServer(file, model);
}

async function connect(value) {
    const serverPort = port(value);
    const response = await fetch(`http://${host}:${serverPort}/v1/models`, {
        redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Model discovery failed: HTTP ${response.status}`);
    const {data} = await response.json();
    const selected = values.model ? data.find(item => item.id === values.model) : data.length === 1 && data[0];
    if (!selected) throw new Error('Specify the exact Hy-MT model ID from /v1/models with --model.');
    if (selected.owned_by === 'FastFlowLM') service.name = 'Hy-MT · FastFlowLM';
    return {port: serverPort, name: selected.id};
}

if (positionals.length !== (values['server-port'] ? 0 : 1) || values.model && !values['server-port']) {
    throw new Error('Usage: node scripts/local-companion/hy-mt.mjs <model.gguf> | --server-port <port> [--model <id>]');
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
        if (!response.ok) return reply(response.status === 429 ? 429 : 502);
        reply(200, await response.json());
    } catch (error) {
        if (!res.destroyed) reply(error instanceof SyntaxError ? 400 : 502);
    }
});
server.listen(values.port === '0' ? 0 : port(values.port), host, () => {
    console.log(`${model} · ${service.hardware ?? 'local'} · http://${host}:${server.address().port}`);
    resetPairing();
});
