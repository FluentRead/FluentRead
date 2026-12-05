import {generateKeyPairSync, sign} from 'node:crypto';
import {describe, expect, it} from 'vitest';
import {
    applySiteRuleDiffPatch,
    canonicalizeJsonValue,
    computeCanonicalPackSha256,
    createSiteRuleDiffPatch,
    parseSiteRuleDiffPatch,
    SITE_RULE_DIFF_PATCH_FORMAT,
} from '@/src/core/site-adaptation/deltaPatch';
import {
    classifySubscriptionFetchError,
    isCompatibleExtensionVersion,
    isSafeManifestArtifactPath,
    isSha256Hex,
    MANIFEST_SIGNING_CONTEXT,
    normalizeCommunitySubscriptionUrl,
    parseSiteRuleManifestPayload,
    SITE_RULE_MANIFEST_FORMAT,
    SITE_RULE_MANIFEST_MAX_BYTES,
    validateCommunitySubscriptionPack,
    verifySignedSiteRuleManifest,
    type PersistedRuleSourceState,
    type SiteRuleManifestPayload,
} from '@/src/core/site-adaptation/manifest';
import {
    advanceRuleSourceState,
    applyEmergencyDisabledRules,
    applyLocalRollbackFallback,
    mergeLayeredSiteRulePacks,
    resolveSiteRuleUpdatePlan,
    RULE_SOURCE_BACKOFF_BASE_MS,
    RULE_SOURCE_BACKOFF_MAX_MS,
    RULE_SOURCE_SUCCESS_INTERVAL_MS,
} from '@/src/core/site-adaptation/rollback';
import type {SiteRule, SiteRulePack} from '@/src/core/site-adaptation/types';

function makeKeyPair() {
    const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
    return {
        pem: privateKey.export({format: 'pem', type: 'pkcs8'}).toString(),
        publicKeyBase64: publicKey.export({format: 'der', type: 'spki'}).toString('base64'),
    };
}

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

function makeManifestPayload(overrides: Partial<SiteRuleManifestPayload> = {}): SiteRuleManifestPayload {
    return {
        channel: 'official',
        revision: 12,
        publishedAt: '2026-12-05T08:00:00Z',
        minimumExtensionVersion: '0.0.44',
        minDiffBaseRevision: 10,
        fullPack: {path: 'full/rev-12.json', sha256: SHA_B, byteLength: 4096},
        diffs: [
            {fromRevision: 10, path: 'diffs/10-to-12.patch.json', sha256: SHA_C, byteLength: 512},
            {fromRevision: 11, path: 'diffs/11-to-12.patch.json', sha256: SHA_A, byteLength: 256},
        ],
        ...overrides,
    };
}

function signManifestEnvelope(payloadObj: unknown, pem: string, keyId = 'key-2026'): string {
    const payload = typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj);
    const signature = sign('sha256', Buffer.from(MANIFEST_SIGNING_CONTEXT + payload), {
        key: pem,
        dsaEncoding: 'ieee-p1363',
    }).toString('base64');
    return JSON.stringify({
        format: SITE_RULE_MANIFEST_FORMAT,
        payload,
        signature,
        keyId,
    });
}

function makeRule(id: string, host = `${id}.example.com`, extra: Partial<SiteRule> = {}): SiteRule {
    return {id, name: `Rule ${id}`, match: {hosts: [host]}, ...extra};
}

describe('Manifest v2 schema, ECDSA verification, and L4 community security boundary', () => {
    it('enforces SAFE_MANIFEST_ARTIFACT_PATH_RE and rejects path traversal, queries, and protocols', () => {
        expect(isSafeManifestArtifactPath('full/rev-128.json')).toBe(true);
        expect(isSafeManifestArtifactPath('diffs/127-to-128.patch.json')).toBe(true);
        for (const bad of [
            '../full/rev-1.json',
            'full/../secret.json',
            'full/a..b.json',
            '/full/rev-1.json',
            'https://evil.example/full/rev-1.json',
            'full/rev-1.json?x=1',
            'full/rev-1.json#frag',
            'full\\rev-1.json',
            'other/rev-1.json',
            'full/sub/rev-1.json',
            123,
        ]) {
            expect(isSafeManifestArtifactPath(bad), String(bad)).toBe(false);
        }
        expect(isSha256Hex(SHA_A)).toBe(true);
        expect(isSha256Hex('A'.repeat(64))).toBe(false);
        expect(isCompatibleExtensionVersion('0.0.44', '0.0.44')).toBe(true);
        expect(isCompatibleExtensionVersion('0.1.0', '0.0.44')).toBe(true);
        expect(isCompatibleExtensionVersion('0.0.43', '0.0.44')).toBe(false);
        expect(isCompatibleExtensionVersion('0.0.44-beta', '0.0.44')).toBe(false);
    });

    it('parses valid Manifest v2 payloads and rejects malformed, unknown, or unsafe fields', () => {
        const valid = parseSiteRuleManifestPayload(Object.assign(Object.create(null), makeManifestPayload({
            channel: 'community-curated',
            emergencyDisabledRuleIds: ['bad-rule', 'bad-rule'],
            revokedRevisions: [11, 11],
        })));
        expect(valid).toMatchObject({
            channel: 'community-curated',
            revision: 12,
            emergencyDisabledRuleIds: ['bad-rule'],
            revokedRevisions: [11],
        });

        const withSymbol = {...makeManifestPayload(), [Symbol('extra')]: true};
        const withGetter = Object.defineProperty({...makeManifestPayload()}, 'channel', {
            enumerable: true,
            get: () => 'official',
        });

        const invalids: unknown[] = [
            null,
            [],
            new Date(),
            withSymbol,
            withGetter,
            {...makeManifestPayload(), extraField: true},
            {...makeManifestPayload(), channel: 'unofficial'},
            {...makeManifestPayload(), revision: 0},
            {...makeManifestPayload(), publishedAt: 'not-a-date'},
            {...makeManifestPayload(), publishedAt: '2026-99-99T00:00:00Z'},
            {...makeManifestPayload(), minimumExtensionVersion: 'bad'},
            {...makeManifestPayload(), minDiffBaseRevision: 13},
            {...makeManifestPayload(), fullPack: {path: 'diffs/wrong.json', sha256: SHA_A, byteLength: 100}},
            {...makeManifestPayload(), fullPack: {path: 'full/rev.json', sha256: SHA_A, byteLength: 1}},
            {...makeManifestPayload(), fullPack: 'not-object'},
            {...makeManifestPayload(), diffs: 'not-array'},
            {...makeManifestPayload(), diffs: [{fromRevision: 11, path: 'full/wrong.json', sha256: SHA_A, byteLength: 100}]},
            {...makeManifestPayload(), diffs: [{fromRevision: 9, path: 'diffs/9-to-12.json', sha256: SHA_A, byteLength: 100}]},
            {...makeManifestPayload(), diffs: [
                {fromRevision: 11, path: 'diffs/11-a.json', sha256: SHA_A, byteLength: 100},
                {fromRevision: 11, path: 'diffs/11-b.json', sha256: SHA_B, byteLength: 100},
            ]},
            {...makeManifestPayload(), emergencyDisabledRuleIds: 'not-array'},
            {...makeManifestPayload(), emergencyDisabledRuleIds: ['__proto__']},
            {...makeManifestPayload(), revokedRevisions: 'not-array'},
            {...makeManifestPayload(), revokedRevisions: [12]},
        ];

        for (const candidate of invalids) {
            expect(parseSiteRuleManifestPayload(candidate)).toBeNull();
        }
    });

    it('verifies ECDSA P-256 manifest signatures with keyId rotation and rejects tampering or bad envelopes', async () => {
        const key1 = makeKeyPair();
        const key2 = makeKeyPair();
        const keys = {'key-2026': key1.publicKeyBase64, 'key-2027': key2.publicKeyBase64};

        const env1 = signManifestEnvelope(makeManifestPayload(), key1.pem, 'key-2026');
        const env2 = signManifestEnvelope(makeManifestPayload({revision: 13}), key2.pem, 'key-2027');

        await expect(verifySignedSiteRuleManifest(env1, keys, '0.0.44')).resolves.toMatchObject({
            keyId: 'key-2026',
            payload: {revision: 12},
        });
        await expect(verifySignedSiteRuleManifest(env2, keys, '0.0.45')).resolves.toMatchObject({
            keyId: 'key-2027',
            payload: {revision: 13},
        });

        // Tampered payload, unknown keyId, incompatible version, invalid base64, invalid JSON, size cap, missing subtle.
        const tampered = JSON.parse(env1);
        tampered.payload = tampered.payload.replace('rev-12.json', 'rev-99.json');
        await expect(verifySignedSiteRuleManifest(JSON.stringify(tampered), keys, '0.0.44')).resolves.toBeNull();
        await expect(verifySignedSiteRuleManifest(env1, {'other-key': key1.publicKeyBase64}, '0.0.44')).resolves.toBeNull();
        await expect(verifySignedSiteRuleManifest(env1, keys, '0.0.43')).resolves.toBeNull();
        await expect(verifySignedSiteRuleManifest(env1, keys, '0.0.44', null)).resolves.toBeNull();
        await expect(verifySignedSiteRuleManifest('not-json', keys, '0.0.44')).resolves.toBeNull();
        await expect(verifySignedSiteRuleManifest(' '.repeat(SITE_RULE_MANIFEST_MAX_BYTES + 1), keys, '0.0.44')).resolves.toBeNull();
        await expect(verifySignedSiteRuleManifest('中'.repeat(Math.ceil(SITE_RULE_MANIFEST_MAX_BYTES / 2)), keys, '0.0.44')).resolves.toBeNull();
        await expect(verifySignedSiteRuleManifest(JSON.stringify({...JSON.parse(env1), format: 1}), keys, '0.0.44')).resolves.toBeNull();
        await expect(verifySignedSiteRuleManifest(JSON.stringify({...JSON.parse(env1), signature: 'not-base64'}), keys, '0.0.44')).resolves.toBeNull();
        await expect(verifySignedSiteRuleManifest(env1, {'key-2026': 'AQ=='}, '0.0.44')).resolves.toBeNull();
        await expect(verifySignedSiteRuleManifest(signManifestEnvelope('not-json-payload', key1.pem), keys, '0.0.44')).resolves.toBeNull();

        // Non-canonical base64 padding bits rejected.
        const parsedEnv = JSON.parse(env1);
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        const tail = parsedEnv.signature.length - 3;
        parsedEnv.signature = parsedEnv.signature.slice(0, tail)
            + alphabet[(alphabet.indexOf(parsedEnv.signature[tail]) + 1) % alphabet.length]
            + '==';
        await expect(verifySignedSiteRuleManifest(JSON.stringify(parsedEnv), keys, '0.0.44')).resolves.toBeNull();
    });

    it('enforces L4 community SSRF checks, pack capacity/protected-rule guards, and Safari permission-required fallback', () => {
        expect(normalizeCommunitySubscriptionUrl('https://rules.example.org/community/')).toBe('https://rules.example.org/community');
        for (const blocked of [
            'http://rules.example.org/pack.json',
            'https://127.0.0.1/pack.json',
            'https://192.168.1.2/pack.json',
            'https://[::1]/pack.json',
            'https://localhost/pack.json',
            'https://user:pass@rules.example.org/pack.json',
            'https://rules.example.org/pack.json?token=1',
            null,
        ]) {
            expect(normalizeCommunitySubscriptionUrl(blocked), String(blocked)).toBeNull();
        }

        const protectedIds = new Set(['x', 'bbc-news']);
        expect(validateCommunitySubscriptionPack({
            version: 1,
            rules: [makeRule('community-blog', 'blog.example.org')],
        }, protectedIds).ok).toBe(true);

        expect(validateCommunitySubscriptionPack({version: 2, rules: []}, protectedIds)).toMatchObject({ok: false});
        expect(validateCommunitySubscriptionPack({
            version: 1,
            rules: [makeRule('x', 'x.com')],
        }, protectedIds)).toEqual({ok: false, reason: 'protected-rule-override:x'});
        expect(validateCommunitySubscriptionPack({
            version: 1,
            rules: [makeRule('wide', 'blog.example.org', {allScopes: true})],
        }, protectedIds)).toEqual({ok: false, reason: 'disallowed-all-scopes:wide'});
        expect(validateCommunitySubscriptionPack({
            version: 1,
            rules: [makeRule('tld', '*.com')],
        }, protectedIds)).toEqual({ok: false, reason: 'broad-host-rejected:*.com'});
        expect(validateCommunitySubscriptionPack({
            version: 1,
            rules: Array.from({length: 501}, (_, i) => makeRule(`r-${i}`)),
        }, protectedIds)).toEqual({ok: false, reason: 'too-many-rules'});
        expect(validateCommunitySubscriptionPack({
            version: 1,
            rules: Array.from({length: 100}, (_, i) => makeRule(`big-${i}`, `big-${i}.example.org`, {
                protect: Array.from({length: 12}, (_, j) => `.very-long-selector-padding-${i}-${j}-${'x'.repeat(500)}`),
            })),
        }, protectedIds)).toEqual({ok: false, reason: 'pack-too-large'});

        // Safari permission-required classification.
        expect(classifySubscriptionFetchError({code: 'permission-required'}, 'safari')).toBe('permission-required');
        expect(classifySubscriptionFetchError(Object.assign(new Error('denied'), {name: 'NotAllowedError'}), 'safari')).toBe('permission-required');
        expect(classifySubscriptionFetchError(Object.assign(new Error('denied'), {name: 'SecurityError'}), 'safari')).toBe('permission-required');
        expect(classifySubscriptionFetchError('Blocked by host access control', 'safari')).toBe('permission-required');
        expect(classifySubscriptionFetchError(null, 'safari')).toBe('network-error');
        expect(classifySubscriptionFetchError(new Error('offline timeout'), 'safari')).toBe('network-error');
        expect(classifySubscriptionFetchError({code: 'permission-required'}, 'chrome')).toBe('network-error');
    });
});

describe('Semantic Delta Patch creation, verification, and SHA-256 guarded application', () => {
    it('canonicalizes JSON deterministically and applies round-trip semantic patches immutably', async () => {
        expect(canonicalizeJsonValue({b: 1, a: [undefined, 2], c: undefined})).toBe('{"a":[null,2],"b":1}');
        await expect(computeCanonicalPackSha256({version: 1, rules: []}, null)).resolves.toBeNull();

        const basePack: SiteRulePack = {
            version: 1,
            profiles: {
                unchanged: {mode: 'augment'},
                article: {mode: 'augment', protect: ['.meta']},
                obsolete: {mode: 'augment', protect: ['.old']},
            },
            rules: [
                makeRule('keep', 'keep.example.com', {profile: 'article'}),
                makeRule('update', 'update.example.com', {protect: ['.a']}),
                makeRule('remove', 'remove.example.com'),
            ],
        };
        const nextPack: SiteRulePack = {
            version: 1,
            profiles: {
                unchanged: {mode: 'augment'},
                article: {mode: 'augment', protect: ['.meta', '.author']},
                news: {mode: 'augment', exclude: ['.ad']},
            },
            rules: [
                makeRule('keep', 'keep.example.com', {profile: 'article'}),
                makeRule('update', 'update.example.com', {protect: ['.a', '.b']}),
                makeRule('added', 'added.example.com', {profile: 'news'}),
            ],
        };

        const snapshotBefore = JSON.stringify(basePack);
        const patch = await createSiteRuleDiffPatch(basePack, nextPack, 10, 11);
        expect(patch).not.toBeNull();
        expect(patch?.removeProfileIds).toEqual(['obsolete']);
        expect(patch?.removeRuleIds).toEqual(['remove']);
        expect(Object.keys(patch?.upsertProfiles ?? {}).sort()).toEqual(['article', 'news']);
        expect(patch?.upsertRules?.map((rule) => rule.id)).toEqual(['update', 'added']);

        const applied = await applySiteRuleDiffPatch(basePack, patch);
        expect(applied.ok).toBe(true);
        if (applied.ok) {
            expect(applied.pack).toEqual(nextPack);
            expect(applied.sha256).toBe(patch!.toPackSha256);
        }
        // Immutability check.
        expect(JSON.stringify(basePack)).toBe(snapshotBefore);

        // Removing all profiles omits profiles property cleanly.
        const noProfilePack: SiteRulePack = {version: 1, rules: [makeRule('solo')]};
        const dropProfilesPatch = await createSiteRuleDiffPatch(basePack, noProfilePack, 10, 11);
        const dropped = await applySiteRuleDiffPatch(basePack, dropProfilesPatch);
        expect(dropped.ok).toBe(true);
        if (dropped.ok) expect(dropped.pack).toEqual(noProfilePack);
    });

    it('rejects invalid patches, hash mismatches, broken result schemas, and missing subtle crypto', async () => {
        const basePack: SiteRulePack = {version: 1, rules: [makeRule('alpha')]};
        const nextPack: SiteRulePack = {version: 1, rules: [makeRule('alpha'), makeRule('beta')]};
        const validPatch = (await createSiteRuleDiffPatch(basePack, nextPack, 1, 2))!;

        await expect(createSiteRuleDiffPatch(basePack, nextPack, 2, 2)).resolves.toBeNull();
        await expect(createSiteRuleDiffPatch(basePack, nextPack, 1, 2, null)).resolves.toBeNull();

        // No-op diff (identical packs) omits optional arrays/maps and still applies cleanly.
        const noopPatch = await createSiteRuleDiffPatch(basePack, basePack, 1, 2);
        expect(noopPatch).toBeDefined();
        expect(noopPatch?.upsertRules).toBeUndefined();
        expect(noopPatch?.removeRuleIds).toBeUndefined();
        await expect(applySiteRuleDiffPatch(basePack, noopPatch)).resolves.toMatchObject({ok: true, pack: basePack});

        // Null-prototype patch object is also accepted cleanly.
        const nullProtoPatch = Object.assign(Object.create(null), validPatch);
        expect(parseSiteRuleDiffPatch(nullProtoPatch)).toEqual(validPatch);

        // Parser rejection cases.
        const withSymbol = {...validPatch, [Symbol('s')]: 1};
        const withGetter = Object.defineProperty({...validPatch}, 'format', {enumerable: true, get: () => 2});
        const profilesWithSymbol = {good: {mode: 'augment'}, [Symbol('p')]: true};
        for (const bad of [
            null,
            [],
            new Date(),
            withSymbol,
            withGetter,
            {...validPatch, unknownKey: true},
            {...validPatch, format: 1},
            {...validPatch, fromRevision: 2, toRevision: 2},
            {...validPatch, fromPackSha256: 'bad'},
            {...validPatch, removeProfileIds: ['__proto__']},
            {...validPatch, removeRuleIds: 'not-array'},
            {...validPatch, upsertProfiles: 'bad'},
            {...validPatch, upsertProfiles: profilesWithSymbol},
            {...validPatch, upsertProfiles: {bad: {mode: 'invalid'}}},
            {...validPatch, upsertRules: 'bad'},
            {...validPatch, upsertRules: ['not-object']},
            {...validPatch, upsertRules: [{id: 123}]},
            {...validPatch, upsertRules: [makeRule('dup'), makeRule('dup')]},
        ]) {
            expect(parseSiteRuleDiffPatch(bad)).toBeNull();
        }

        await expect(applySiteRuleDiffPatch(basePack, {format: SITE_RULE_DIFF_PATCH_FORMAT})).resolves.toEqual({
            ok: false,
            reason: 'invalid-patch',
        });
        await expect(applySiteRuleDiffPatch(basePack, validPatch, null)).resolves.toEqual({
            ok: false,
            reason: 'crypto-unavailable',
        });
        await expect(applySiteRuleDiffPatch(nextPack, validPatch)).resolves.toEqual({
            ok: false,
            reason: 'base-hash-mismatch',
        });
        await expect(applySiteRuleDiffPatch(basePack, {
            ...validPatch,
            toPackSha256: SHA_C,
        })).resolves.toEqual({
            ok: false,
            reason: 'target-hash-mismatch',
        });

        // Patch producing invalid result pack (missing referenced profile).
        const baseSha = (await computeCanonicalPackSha256(basePack))!;
        await expect(applySiteRuleDiffPatch(basePack, {
            format: 2,
            fromRevision: 1,
            toRevision: 2,
            fromPackSha256: baseSha,
            toPackSha256: SHA_A,
            upsertRules: [makeRule('broken', 'broken.example.com', {profile: 'nonexistent'})],
        })).resolves.toEqual({
            ok: false,
            reason: 'invalid-result-pack',
        });
    });
});

describe('Deterministic zero-network rollback state machine & 5-layer priority merge', () => {
    const goodPack: SiteRulePack = {version: 1, rules: [makeRule('good')]};
    const badPack: SiteRulePack = {version: 1, rules: [makeRule('bad')]};
    const builtinPack: SiteRulePack = {
        version: 1,
        profiles: {base: {mode: 'augment'}},
        rules: [makeRule('protected-core'), makeRule('regular')],
    };

    const baseState: PersistedRuleSourceState = {
        sourceId: 'official',
        etag: '"v11"',
        lastManifestRevision: 11,
        activePackRevision: 11,
        activePackSha256: SHA_A,
        lastSuccessAt: 1000,
        nextRetryAt: 2000,
        consecutiveFailures: 0,
        lastStatus: 'ok',
    };

    it('handles stale revision, zero-network revoked rollback, full fallback, keep-active, and diff selection', () => {
        // Stale revision ignored.
        expect(resolveSiteRuleUpdatePlan(makeManifestPayload({revision: 11}), {
            state: baseState,
            active: {revision: 11, sha256: SHA_A, pack: badPack},
            previousGood: null,
        })).toEqual({action: 'ignore', reason: 'stale-revision'});

        // Active revision revoked & previousGood matches manifest.fullPack.sha256 -> zero-network local rollback!
        expect(resolveSiteRuleUpdatePlan(makeManifestPayload({
            revision: 12,
            revokedRevisions: [11],
            fullPack: {path: 'full/rev-10.json', sha256: SHA_B, byteLength: 512},
            emergencyDisabledRuleIds: ['bad'],
        }), {
            state: baseState,
            active: {revision: 11, sha256: SHA_A, pack: badPack},
            previousGood: {revision: 10, sha256: SHA_B, pack: goodPack},
        })).toEqual({
            action: 'rollback-local',
            targetRevision: 10,
            targetSha256: SHA_B,
            targetPack: goodPack,
            emergencyDisabledRuleIds: ['bad'],
            nextManifestRevision: 12,
        });

        // Active revision revoked but previousGood does NOT match -> fetch full (never diff from bad baseline!).
        expect(resolveSiteRuleUpdatePlan(makeManifestPayload({
            revision: 12,
            revokedRevisions: [11],
            fullPack: {path: 'full/rev-10.json', sha256: SHA_C, byteLength: 512},
        }), {
            state: baseState,
            active: {revision: 11, sha256: SHA_A, pack: badPack},
            previousGood: {revision: 10, sha256: SHA_B, pack: goodPack},
        })).toMatchObject({action: 'fetch-full', reason: 'revoked-no-matching-previous-good'});

        // No active pack -> fetch full.
        expect(resolveSiteRuleUpdatePlan(makeManifestPayload(), {
            state: baseState,
            active: null,
            previousGood: null,
        })).toMatchObject({action: 'fetch-full', reason: 'no-active-pack'});

        // Active SHA already matches fullPack -> keep-active (zero download, applies kill-switch).
        expect(resolveSiteRuleUpdatePlan(makeManifestPayload({
            fullPack: {path: 'full/rev-12.json', sha256: SHA_A, byteLength: 512},
            emergencyDisabledRuleIds: ['kill-me'],
        }), {
            state: baseState,
            active: {revision: 11, sha256: SHA_A, pack: goodPack},
            previousGood: null,
        })).toEqual({
            action: 'keep-active',
            emergencyDisabledRuleIds: ['kill-me'],
            nextManifestRevision: 12,
        });

        // Active revision below minDiffBaseRevision -> fetch full.
        expect(resolveSiteRuleUpdatePlan(makeManifestPayload({minDiffBaseRevision: 12}), {
            state: baseState,
            active: {revision: 11, sha256: SHA_A, pack: goodPack},
            previousGood: null,
        })).toMatchObject({action: 'fetch-full', reason: 'below-min-diff-base'});

        // No matching diff entry -> fetch full.
        expect(resolveSiteRuleUpdatePlan(makeManifestPayload({diffs: []}), {
            state: baseState,
            active: {revision: 11, sha256: SHA_A, pack: goodPack},
            previousGood: null,
        })).toMatchObject({action: 'fetch-full', reason: 'no-compatible-diff'});

        // Compatible diff -> fetch-diff.
        expect(resolveSiteRuleUpdatePlan(makeManifestPayload(), {
            state: baseState,
            active: {revision: 11, sha256: SHA_A, pack: goodPack},
            previousGood: null,
        })).toMatchObject({
            action: 'fetch-diff',
            diff: {fromRevision: 11, path: 'diffs/11-to-12.patch.json'},
        });
    });

    it('supports local fallback, emergency kill-switch, 5-layer priority merge, and per-source exponential backoff', () => {
        expect(applyLocalRollbackFallback({previousGood: {revision: 10, sha256: SHA_B, pack: goodPack}}, builtinPack, 11))
            .toEqual({pack: goodPack, source: 'previous-good', blacklistedRevision: 11});
        expect(applyLocalRollbackFallback({previousGood: {revision: 11, sha256: SHA_B, pack: goodPack}}, builtinPack, 11))
            .toEqual({pack: builtinPack, source: 'builtin', blacklistedRevision: 11});

        expect(applyEmergencyDisabledRules(builtinPack, [])).toBe(builtinPack);
        expect(applyEmergencyDisabledRules(builtinPack, ['regular']).rules.map((r) => r.id)).toEqual(['protected-core']);
        expect(applyEmergencyDisabledRules({version: 1, rules: [makeRule('a'), makeRule('b')]}, ['a']).profiles).toBeUndefined();

        const merged = mergeLayeredSiteRulePacks({
            builtinPack,
            communityPacks: [{
                version: 1,
                rules: [
                    makeRule('protected-core', 'hijack.example.com'),
                    makeRule('community-extra', 'community.example.com'),
                ],
            }],
            officialPack: {
                version: 1,
                rules: [
                    makeRule('regular', 'official-regular.example.com'),
                    makeRule('broken-official', 'broken.example.com'),
                ],
            },
            emergencyDisabledRuleIds: ['broken-official'],
            customPack: {
                version: 1,
                rules: [makeRule('user-rule', 'user.example.com')],
            },
            disabledRuleIds: ['community-extra'],
            protectedBuiltinRuleIds: new Set(['protected-core']),
        });
        expect(merged.rules.map((r) => [r.id, r.match.hosts[0]])).toEqual([
            ['protected-core', 'protected-core.example.com'],
            ['regular', 'official-regular.example.com'],
            ['user-rule', 'user.example.com'],
        ]);

        const mergedWithoutProfiles = mergeLayeredSiteRulePacks({
            builtinPack: {version: 1, rules: [makeRule('solo')]},
        });
        expect(mergedWithoutProfiles.profiles).toBeUndefined();

        // State machine transitions.
        const now = 10_000;
        const updated = advanceRuleSourceState(baseState, {
            kind: 'updated',
            etag: '"v12"',
            manifestRevision: 12,
            activePackRevision: 12,
            activePackSha256: SHA_B,
        }, now);
        expect(updated).toMatchObject({
            etag: '"v12"',
            lastManifestRevision: 12,
            consecutiveFailures: 0,
            lastStatus: 'ok',
            nextRetryAt: now + RULE_SOURCE_SUCCESS_INTERVAL_MS,
        });

        const notModified = advanceRuleSourceState(updated, {kind: 'not-modified', etag: null}, now + 100);
        expect(notModified.etag).toBe('"v12"');
        expect(notModified.lastStatus).toBe('not-modified');

        const err1 = advanceRuleSourceState(notModified, {kind: 'error', status: 'network-error'}, now + 200);
        expect(err1.consecutiveFailures).toBe(1);
        expect(err1.nextRetryAt).toBe(now + 200 + RULE_SOURCE_BACKOFF_BASE_MS);

        const permErr = advanceRuleSourceState(err1, {kind: 'error', status: 'permission-required'}, now + 300);
        expect(permErr.lastStatus).toBe('permission-required');
        expect(permErr.nextRetryAt).toBe(now + 300 + RULE_SOURCE_BACKOFF_MAX_MS);
    });
});
