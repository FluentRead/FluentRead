import {cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {deflateRawSync, gunzipSync} from 'node:zlib';
import {describe,expect,it} from 'vitest';
import {
    CONSOLIDATED_NOTICES_FILENAME,
    consolidatePublicAssetNotices,
    consolidateThirdPartyNotices,
    DEFAULT_UNSHIPPED_EXTENSION_NOTICES,
    type PublicAssetNoticeEntry,
} from '../scripts/wasm/consolidate-notices-build';

describe('reading annotation license provenance',()=>{
    it('preserves the fixed upstream license and its readable normalized grant',()=>{
        const directory='public/third-party-notices/';
        const provenance=JSON.parse(readFileSync(`${directory}reading-annotation-PROVENANCE.json`,'utf8')).koroman;
        const original=gunzipSync(readFileSync(provenance.upstreamLicenseArchive));
        const sha256=createHash('sha256').update(original).digest('hex');
        const blob=createHash('sha1').update(`blob ${original.length}\0`).update(original).digest('hex');
        expect(sha256).toBe('8e140c804d0226d197db528f1653ede195ab254935b4fa18bc81f1ea455614ca');
        expect(sha256).toBe(provenance.upstreamLicenseSha256);
        expect(blob).toBe(provenance.upstreamLicenseBlob);
        const normalized=original.toString('utf8').replace(/^<<<<<<< HEAD\nMIT License\n=======\n/,'').replace(/^>>>>>>> [^\n]+\n/m,'');
        expect(readFileSync(`${directory}reading-koroman-MIT.txt`,'utf8')).toBe(normalized);
        expect(existsSync(`${directory}reading-koroman-upstream-LICENSE.txt.gz`)).toBe(false);
        expect(readFileSync(`${directory}reading-annotation-NOTICE.md`,'utf8')).toContain(provenance.upstreamLicenseArchive);
    });

    it('losslessly consolidates extension third-party-notices into a single file and saves substantial compressed bytes', () => {
        const scratch = mkdtempSync(join(tmpdir(), 'fr-notices-'));
        try {
            // 缺失目录安全返回零结果
            expect(consolidateThirdPartyNotices(scratch).mergedCount).toBe(0);

            const noticesDir = join(scratch, 'third-party-notices');
            cpSync('public/third-party-notices', noticesDir, {recursive: true});
            const beforeFiles = readdirSync(noticesDir);
            const beforeDef9 = beforeFiles.reduce((sum, name) => sum + deflateRawSync(readFileSync(join(noticesDir, name)), {level: 9}).length, 0);

            const result = consolidateThirdPartyNotices(scratch);
            expect(result.mergedCount).toBeGreaterThan(25);
            expect(result.omittedCount).toBeGreaterThanOrEqual(1);
            expect(readdirSync(noticesDir)).toEqual([CONSOLIDATED_NOTICES_FILENAME]);

            const consolidated = readFileSync(result.outputPath, 'utf8');
            expect(consolidated).toContain('=== reading-koroman-MIT.txt ===');
            expect(consolidated).toContain('=== lobe-icons-MIT.txt ===');
            for (const omitted of DEFAULT_UNSHIPPED_EXTENSION_NOTICES) {
                expect(consolidated).not.toContain(`=== ${omitted} ===`);
            }
            const afterDef9 = deflateRawSync(Buffer.from(consolidated, 'utf8'), {level: 9}).length;
            expect(beforeDef9 - afterDef9).toBeGreaterThan(20_000);

            // 重复调用保持幂等
            const repeat = consolidateThirdPartyNotices(scratch);
            expect(repeat.mergedCount).toBe(0);
            expect(repeat.totalBytes).toBe(result.totalBytes);

            // 空目录（无已生成文件）也返回 0
            rmSync(result.outputPath);
            expect(consolidateThirdPartyNotices(scratch).totalBytes).toBe(0);

            // 显式保留全部文件（omitUnshippedNotices: []）
            writeFileSync(join(noticesDir, 'b.txt'), 'B');
            writeFileSync(join(noticesDir, 'a.txt'), 'A');
            const custom = consolidateThirdPartyNotices(scratch, {omitUnshippedNotices: []});
            expect(custom.mergedCount).toBe(2);
            expect(custom.omittedCount).toBe(0);
            expect(readFileSync(custom.outputPath, 'utf8')).toBe('=== a.txt ===\nA\n\n=== b.txt ===\nB\n');

            // build:publicAssets 就地合并保持与磁盘合并字节一致且不留下待删零散项
            const aFile = join(scratch, 'a-src.txt');
            writeFileSync(aFile, 'A-disk\n');
            const publicFiles: PublicAssetNoticeEntry[] = [
                {relativeDest: 'icon/16.png', contents: 'png'},
                {relativeDest: 'third-party-notices/b.txt', contents: 'B-old'},
                {relativeDest: 'third-party-notices/b.txt', contents: 'B-latest'},
                {absoluteSrc: aFile, relativeDest: 'third-party-notices/a.txt'},
                {relativeDest: 'third-party-notices/pdfjs-cmaps-Apache-2.0.txt', contents: 'omitted'},
            ];
            const inMemory = consolidatePublicAssetNotices(publicFiles);
            expect(inMemory).toMatchObject({mergedCount: 2, omittedCount: 1, outputPath: `third-party-notices/${CONSOLIDATED_NOTICES_FILENAME}`});
            expect(publicFiles).toEqual([
                {relativeDest: 'icon/16.png', contents: 'png'},
                {relativeDest: `third-party-notices/${CONSOLIDATED_NOTICES_FILENAME}`, contents: '=== a.txt ===\nA-disk\n\n=== b.txt ===\nB-latest\n'},
            ]);
            // 再次调用无零散文件时幂等
            expect(consolidatePublicAssetNotices([{relativeDest: 'icon/16.png', contents: 'png'}]).mergedCount).toBe(0);
        } finally {
            rmSync(scratch, {recursive: true, force: true});
        }
    });
});
