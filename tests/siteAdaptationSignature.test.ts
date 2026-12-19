/**
 * @file tests/siteAdaptationSignature.test.ts
 * 文件职责：验证远程站点规则包 ECDSA P-256 签名验证、多密钥轮换、规范化序列化与订阅提交接线。
 * 主要内容：覆盖真实 WebCrypto P-256 密钥对的 base64/base64url/PEM/CryptoKey 导入、64 字节 IEEE P1363 验签、畸形输入与篡改拒绝，以及 subscriptions.ts 中 requireSignature 与无签名 SHA-256 兼容路径。
 * 模块边界：纯单元测试，不发起网络请求或读写持久存储。
 */
import {describe, expect, it} from 'vitest';
import {
    canonicalizeRulePackPayload,
    importEcdsaPublicKey,
    RULE_PACK_SIGNING_CONTEXT,
    verifyRulePackSignature,
} from '@/src/core/site-adaptation/signature';
import {
    commitSubscriptionSnapshot,
    commitVerifiedSubscriptionSnapshot,
    computeSiteRulePackSha256,
    createSubscriptionRegistry,
    isSignedPayloadEnvelope,
    registerSubscriptionSource,
    type SiteRuleSubscriptionRegistry,
} from '@/src/core/site-adaptation/subscriptions';
import type {SiteRulePack} from '@/src/core/site-adaptation/types';

function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

function bytesToBase64Url(bytes: Uint8Array): string {
    return bytesToBase64(bytes).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function spkiToPem(bytes: Uint8Array): string {
    const b64 = bytesToBase64(bytes);
    const lines = b64.match(/.{1,64}/gu) ?? [b64];
    return `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----`;
}

async function generateSigningKeyPair() {
    const keyPair = await crypto.subtle.generateKey(
        {name: 'ECDSA', namedCurve: 'P-256'},
        true,
        ['sign', 'verify'],
    );
    const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keyPair.publicKey));
    return {
        privateKey: keyPair.privateKey,
        publicKey: keyPair.publicKey,
        spkiBase64: bytesToBase64(spki),
        spkiBase64Url: bytesToBase64Url(spki),
        spkiPem: spkiToPem(spki),
    };
}

async function signPayload(
    privateKey: CryptoKey,
    payload: string,
    context = RULE_PACK_SIGNING_CONTEXT,
): Promise<Uint8Array> {
    const bytes = new TextEncoder().encode(context + payload);
    const raw = await crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'}, privateKey, bytes);
    return new Uint8Array(raw);
}

function makePack(host: string): SiteRulePack {
    return {
        version: 1,
        rules: [
            {
                id: 'sig-rule',
                name: 'Signed Rule',
                match: {hosts: [host]},
                mode: 'augment',
            },
        ],
    };
}

describe('site-adaptation ECDSA P-256 rule pack signature verification', () => {
    it('canonicalizes raw strings and plain objects deterministically while rejecting invalid inputs', () => {
        expect(canonicalizeRulePackPayload('{"b":1,"a":2}')).toBe('{"b":1,"a":2}');
        expect(canonicalizeRulePackPayload('')).toBeNull();
        expect(canonicalizeRulePackPayload(null)).toBeNull();
        expect(canonicalizeRulePackPayload([1, 2])).toBeNull();
        expect(canonicalizeRulePackPayload(42)).toBeNull();

        const nullProto = Object.create(null) as Record<string, unknown>;
        nullProto.z = true;
        nullProto.a = null;
        expect(canonicalizeRulePackPayload({
            b: [1, 'x', null, false],
            a: nullProto,
            ignored: undefined,
        })).toBe('{"a":{"a":null,"z":true},"b":[1,"x",null,false]}');

        expect(canonicalizeRulePackPayload({bad: Number.NaN})).toBeNull();
        expect(canonicalizeRulePackPayload({bad: Number.POSITIVE_INFINITY})).toBeNull();
        expect(canonicalizeRulePackPayload({bad: 10n})).toBeNull();
        expect(canonicalizeRulePackPayload({bad: [1, undefined]})).toBeNull();
        expect(canonicalizeRulePackPayload({bad: new Date()})).toBeNull();

        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        expect(canonicalizeRulePackPayload(cyclic)).toBeNull();
    });

    it('imports base64, base64url, PEM, and pre-imported CryptoKey SPKI keys and rejects malformed keys', async () => {
        const kp = await generateSigningKeyPair();

        expect(await importEcdsaPublicKey(kp.spkiBase64)).not.toBeNull();
        expect(await importEcdsaPublicKey(kp.spkiBase64Url)).not.toBeNull();
        expect(await importEcdsaPublicKey(kp.spkiPem)).not.toBeNull();
        expect(await importEcdsaPublicKey(kp.publicKey)).toBe(kp.publicKey);

        // 畸形或不匹配的输入应返回 null。
        expect(await importEcdsaPublicKey(null as unknown as string)).toBeNull();
        expect(await importEcdsaPublicKey({type: 'private'} as unknown as CryptoKey)).toBeNull();
        expect(await importEcdsaPublicKey(kp.spkiBase64, null)).toBeNull();
        expect(await importEcdsaPublicKey('   ')).toBeNull();
        expect(await importEcdsaPublicKey('ab+c-d')).toBeNull(); // 混用 base64 与 base64url 字符集
        expect(await importEcdsaPublicKey('abcde')).toBeNull(); // length % 4 === 1
        expect(await importEcdsaPublicKey('ab!c')).toBeNull(); // 非法字符
        expect(await importEcdsaPublicKey('AB==')).toBeNull(); // 非规范尾位
        expect(await importEcdsaPublicKey(bytesToBase64(new Uint8Array(300)))).toBeNull(); // 超出 SPKI 字节上限
        expect(await importEcdsaPublicKey('AAA')).toBeNull(); // 合法 3 字符 base64url（remainder === 3），但非合法 SPKI
        expect(await importEcdsaPublicKey(
            '-----BEGIN PUBLIC KEY-----\nnot!valid\n-----END PUBLIC KEY-----',
        )).toBeNull();
    });

    it('verifies ECDSA P-256 signatures across multiple rotated keys and both base64/base64url encodings', async () => {
        const keyV1 = await generateSigningKeyPair();
        const keyV2 = await generateSigningKeyPair();
        const trustedKeys = {
            'official-2026-q1': keyV1.spkiBase64,
            'official-2026-q2': keyV2.spkiPem,
            'official-preimported': keyV2.publicKey,
        };

        const payload = JSON.stringify(makePack('docs.example.com'));
        const sigV1 = await signPayload(keyV1.privateKey, payload);
        const sigV2 = await signPayload(keyV2.privateKey, payload);

        const resV1 = await verifyRulePackSignature(
            {keyId: 'official-2026-q1', signature: bytesToBase64(sigV1), payload},
            {trustedKeys},
        );
        expect(resV1).toEqual({ok: true, keyId: 'official-2026-q1', canonicalPayload: payload});

        const resV2Url = await verifyRulePackSignature(
            {keyId: 'official-2026-q2', signature: bytesToBase64Url(sigV2), payload},
            {trustedKeys},
        );
        expect(resV2Url).toEqual({ok: true, keyId: 'official-2026-q2', canonicalPayload: payload});

        // 支持无域分隔前缀及对象载荷确定性规范化验签。
        const objA = {rules: [], version: 1};
        const objB = {version: 1, rules: []};
        const canonical = canonicalizeRulePackPayload(objA)!;
        const rawSig = await signPayload(keyV2.privateKey, canonical, '');
        const resObj = await verifyRulePackSignature(
            {keyId: 'official-preimported', signature: bytesToBase64Url(rawSig), payload: objB},
            {trustedKeys, signingContext: ''},
        );
        expect(resObj).toEqual({ok: true, keyId: 'official-preimported', canonicalPayload: canonical});
    });

    it('rejects missing crypto, bad keyId, unknown keyId, bad payload, bad signature, bad key, and tampered payloads', async () => {
        const keyV1 = await generateSigningKeyPair();
        const keyV2 = await generateSigningKeyPair();
        const payload = JSON.stringify(makePack('news.example.com'));
        const sigV1 = bytesToBase64(await signPayload(keyV1.privateKey, payload));

        const trustedKeys: Record<string, string> = {
            'key-1': keyV1.spkiBase64,
            'key-2': keyV2.spkiBase64,
            'corrupt-key': 'not-a-key!!!',
        };

        expect(await verifyRulePackSignature(
            {keyId: 'key-1', signature: sigV1, payload},
            {trustedKeys, subtle: null},
        )).toEqual({ok: false, code: 'crypto-unavailable', reason: 'crypto-unavailable'});

        expect(await verifyRulePackSignature(
            {keyId: 'bad key id!', signature: sigV1, payload},
            {trustedKeys},
        )).toEqual({ok: false, code: 'invalid-key-id', reason: 'invalid-key-id'});

        expect(await verifyRulePackSignature(
            {keyId: 'toString', signature: sigV1, payload},
            {trustedKeys},
        )).toEqual({ok: false, code: 'unknown-key-id', reason: 'unknown-key-id:toString'});

        expect(await verifyRulePackSignature(
            {keyId: 'key-1', signature: sigV1, payload: ''},
            {trustedKeys},
        )).toEqual({ok: false, code: 'invalid-payload', reason: 'invalid-payload'});

        expect(await verifyRulePackSignature(
            {keyId: 'key-1', signature: bytesToBase64(new Uint8Array(32)), payload},
            {trustedKeys},
        )).toEqual({ok: false, code: 'invalid-signature', reason: 'invalid-signature'});

        expect(await verifyRulePackSignature(
            {keyId: 'key-1', signature: '', payload},
            {trustedKeys},
        )).toEqual({ok: false, code: 'invalid-signature', reason: 'invalid-signature'});

        expect(await verifyRulePackSignature(
            {keyId: 'key-1', signature: '!!!', payload},
            {trustedKeys},
        )).toEqual({ok: false, code: 'invalid-signature', reason: 'invalid-signature'});

        expect(await verifyRulePackSignature(
            {keyId: 'corrupt-key', signature: sigV1, payload},
            {trustedKeys},
        )).toEqual({ok: false, code: 'invalid-public-key', reason: 'invalid-public-key'});

        // 篡改载荷或使用错误密钥均应被拒。
        expect(await verifyRulePackSignature(
            {keyId: 'key-1', signature: sigV1, payload: payload.replace('news.example.com', 'evil.example.com')},
            {trustedKeys},
        )).toEqual({ok: false, code: 'signature-mismatch', reason: 'signature-mismatch'});

        expect(await verifyRulePackSignature(
            {keyId: 'key-2', signature: sigV1, payload},
            {trustedKeys},
        )).toEqual({ok: false, code: 'signature-mismatch', reason: 'signature-mismatch'});

        // subtle.verify 抛出异常时安全收敛为 signature-mismatch。
        const throwingSubtle = {
            importKey: crypto.subtle.importKey.bind(crypto.subtle),
            verify: async () => { throw new Error('verify-failed'); },
        } as unknown as SubtleCrypto;
        expect(await verifyRulePackSignature(
            {keyId: 'key-1', signature: sigV1, payload},
            {trustedKeys, subtle: throwingSubtle},
        )).toEqual({ok: false, code: 'signature-mismatch', reason: 'signature-mismatch'});
    });

    it('wires ECDSA verification into subscriptions.ts while keeping unsigned SHA-256 fixtures backwards-compatible', async () => {
        const kp = await generateSigningKeyPair();
        const trustedKeys = {'official-k1': kp.spkiBase64};

        let registry = createSubscriptionRegistry();
        registry = (registerSubscriptionSource(registry, {
            id: 'official-signed',
            name: 'Official Signed',
            url: 'https://read.thinkstu.com/site-rules/official.json',
            tier: 'official',
            requireSignature: true,
        }) as {ok: true; value: SiteRuleSubscriptionRegistry}).value;
        registry = (registerSubscriptionSource(registry, {
            id: 'community-legacy',
            name: 'Community Legacy',
            url: 'https://community.example.com/legacy.json',
            tier: 'community',
        }) as {ok: true; value: SiteRuleSubscriptionRegistry}).value;

        const pack = makePack('docs.example.com');
        const rawText = JSON.stringify(pack);
        const expectedSha256 = computeSiteRulePackSha256(rawText);
        const signature = bytesToBase64Url(await signPayload(kp.privateKey, rawText));

        expect(isSignedPayloadEnvelope({version: 1, payload: rawText, keyId: 'official-k1', signature})).toBe(true);

        // 同步 commitSubscriptionSnapshot 不允许绕过 requireSignature 源。
        expect(commitSubscriptionSnapshot(registry, 'official-signed', {
            rawText, pack, version: 1, expectedSha256, now: 100,
        })).toEqual({ok: false, reason: 'signature-required'});

        // 未知源直接返回 source-not-found。
        expect(await commitVerifiedSubscriptionSnapshot(registry, 'missing', {
            rawText, pack, version: 1, now: 100,
        })).toEqual({ok: false, reason: 'source-not-found'});

        // 无签名 SHA-256 社区源在 requireSignature 未启用时保持完全兼容。
        const legacyCommit = await commitVerifiedSubscriptionSnapshot(registry, 'community-legacy', {
            rawText, pack, version: 1, expectedSha256, now: 100,
        });
        expect(legacyCommit.ok).toBe(true);
        if (legacyCommit.ok) {
            registry = legacyCommit.value;
            expect(registry.sources[1]?.active?.signatureKeyId).toBeUndefined();
        }

        // requireSignature 源缺少签名元数据或受信密钥表时拒绝提交。
        expect(await commitVerifiedSubscriptionSnapshot(registry, 'official-signed', {
            rawText, pack, version: 1, now: 110,
        })).toEqual({ok: false, reason: 'signature-required'});

        expect(await commitVerifiedSubscriptionSnapshot(registry, 'community-legacy', {
            rawText, pack, version: 2, keyId: 'official-k1', now: 110,
        })).toEqual({ok: false, reason: 'signature-required'});

        expect(await commitVerifiedSubscriptionSnapshot(registry, 'community-legacy', {
            rawText, pack, version: 2, signature, now: 110,
        })).toEqual({ok: false, reason: 'signature-required'});

        expect(await commitVerifiedSubscriptionSnapshot(registry, 'official-signed', {
            rawText, pack, version: 1, keyId: 'official-k1', signature, now: 110,
        })).toEqual({ok: false, reason: 'signature-trusted-keys-missing'});

        // 携带签名元数据或 requireSignature 时拒绝篡改/未知密钥，放行合法签名并记录 signatureKeyId。
        expect(await commitVerifiedSubscriptionSnapshot(registry, 'official-signed', {
            rawText, pack, version: 1, keyId: 'unknown', signature, trustedKeys, now: 120,
        })).toEqual({ok: false, reason: 'invalid-signature:unknown-key-id'});

        const signedCommit = await commitVerifiedSubscriptionSnapshot(registry, 'official-signed', {
            rawText, pack, version: 1, expectedSha256, keyId: 'official-k1', signature, trustedKeys, now: 130,
        });
        expect(signedCommit.ok).toBe(true);
        if (signedCommit.ok) {
            registry = signedCommit.value;
            expect(registry.sources[0]?.active?.signatureKeyId).toBe('official-k1');
        }

        // 非 requireSignature 源若携带签名元数据或调用方显式 requireSignature，同样强制验签。
        const optSignedCommunity = await commitVerifiedSubscriptionSnapshot(registry, 'community-legacy', {
            rawText, pack, version: 2, requireSignature: true, keyId: 'official-k1', signature, trustedKeys, now: 140,
        });
        expect(optSignedCommunity.ok).toBe(true);
        if (optSignedCommunity.ok) {
            expect(optSignedCommunity.value.sources[1]?.active?.signatureKeyId).toBe('official-k1');
        }
    });
});
