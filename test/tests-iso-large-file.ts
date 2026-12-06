// test/tests-iso-large-file.ts
//
// Real-world >4 GiB regression for github.com/maugenst/zip-a-folder/issues/84
// (and #86). Archives an actual downloaded Ubuntu ISO (~6 GB) placed in
// test/largeFolder/ to zip, tgz and 7z, then validates each archive with the
// bundled 7-Zip binary and CRC-compares the extracted ISO against the original.
//
// This is the concrete file from the bug reports — larger than Node's ~2 GiB
// Buffer limit AND past the 4 GiB ZIP64 boundary — so it exercises the streaming
// writers end-to-end on genuine, incompressible content.
//
// It reads and writes ~6 GB several times (minutes of CPU + tens of GB of temp
// I/O), so it is doubly opt-in: it runs only when ZAF_ISO_TEST=1 AND the ISO is
// present at test/largeFolder/. It never runs in CI, and the ISO is git-ignored
// (test/largeFolder) and excluded from the npm package (package.json "files").
import {spawnSync} from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {path7z} from '7z-bin';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {Crc32} from '../lib/core/utils';
import {sevenZip, tar, zip} from '../lib/ZipAFolder';

const ISO_DIR = path.resolve(__dirname, 'largeFolder');
const CHUNK = 1 << 20; // 1 MiB

/** Pick the first .iso in test/largeFolder, if any. */
function findIso(): {dir: string; name: string; size: number} | undefined {
    if (!fs.existsSync(ISO_DIR)) {
        return undefined;
    }
    const iso = fs.readdirSync(ISO_DIR).find((f) => f.toLowerCase().endsWith('.iso'));
    if (!iso) {
        return undefined;
    }
    return {dir: ISO_DIR, name: iso, size: fs.statSync(path.join(ISO_DIR, iso)).size};
}

const iso = findIso();
const RUN = process.env.ZAF_ISO_TEST === '1' && !!iso;

function run7z(args: string[]): {status: number | null; stdout: string} {
    const res = spawnSync(path7z, args, {encoding: 'utf8'});
    return {status: res.status, stdout: `${res.stdout ?? ''}${res.stderr ?? ''}`};
}

/** Stream a file through CRC-32 without holding it in memory. */
async function crcOfFile(filePath: string): Promise<number> {
    const crc = new Crc32();
    const rs = fs.createReadStream(filePath, {highWaterMark: CHUNK});
    for await (const chunk of rs as AsyncIterable<Buffer>) {
        crc.update(chunk);
    }
    return crc.digest();
}

describe.skipIf(!RUN)('Ubuntu ISO (>4 GiB) archiving — issue #84 / #86', () => {
    let tmpDir: string;
    let sourceCrc: number;

    beforeAll(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaf-iso-'));
        // iso is defined here because RUN is true.
        sourceCrc = await crcOfFile(path.join(iso!.dir, iso!.name));
    }, 600_000);

    afterAll(() => {
        fs.rmSync(tmpDir, {recursive: true, force: true});
    });

    /**
     * Archive the ISO folder via `archive`, validate + extract with 7-Zip, and
     * assert the extracted ISO matches the original by size and CRC-32. Each case
     * cleans up its own archive + extraction so disk use stays bounded.
     */
    async function roundTrip(
        label: string,
        ext: string,
        archive: (src: string, out: string) => Promise<{count: number; size: number}>,
        twoStage = false
    ): Promise<void> {
        const out = path.join(tmpDir, `iso.${ext}`);
        const result = await archive(iso!.dir, out);
        expect(result.count).toBe(1);
        expect(result.size).toBe(fs.statSync(out).size);

        expect(run7z(['t', out]).stdout).toContain('Everything is Ok');

        const extracted = path.join(tmpDir, `${label}-ext`);
        expect(run7z(['x', '-y', `-o${extracted}`, out]).status).toBe(0);

        // A .tgz is gzip(tar): 7-Zip's `x` only strips the gzip layer, yielding the
        // inner .tar, which must then be extracted a second time to get the files.
        let fileDir = extracted;
        if (twoStage) {
            const innerTar = fs.readdirSync(extracted).find((f) => f.endsWith('.tar'));
            expect(innerTar).toBeDefined();
            const stage2 = path.join(tmpDir, `${label}-ext2`);
            expect(run7z(['x', '-y', `-o${stage2}`, path.join(extracted, innerTar as string)]).status).toBe(0);
            fileDir = stage2;
            fs.rmSync(extracted, {recursive: true, force: true});
        }

        const extractedIso = path.join(fileDir, iso!.name);
        expect(fs.statSync(extractedIso).size).toBe(iso!.size);
        expect(await crcOfFile(extractedIso)).toBe(sourceCrc);

        fs.rmSync(out, {force: true});
        fs.rmSync(fileDir, {recursive: true, force: true});
    }

    it(
        'zips the ISO and 7-Zip extracts it with a matching CRC',
        () => roundTrip('zip', 'zip', (s, o) => zip(s, o)),
        1_800_000
    );

    it(
        'tars (gzip) the ISO and 7-Zip extracts it with a matching CRC',
        () => roundTrip('tgz', 'tgz', (s, o) => tar(s, o), true),
        1_800_000
    );

    it(
        '7z-compresses the ISO and 7-Zip extracts it with a matching CRC',
        () => roundTrip('7z', '7z', (s, o) => sevenZip(s, o, {compressionLevel: 1})),
        1_800_000
    );
});
