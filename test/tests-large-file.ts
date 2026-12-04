// test/tests-large-file.ts
//
// Real-content, CRC-verified round-trip for github.com/maugenst/zip-a-folder/issues/84:
// files larger than Node's ~2 GiB Buffer limit could not be archived because each
// file was read whole with fs.readFile (RangeError ERR_FS_FILE_TOO_LARGE). The
// writers now stream file contents, so a >2 GiB file archives without buffering.
//
// Unlike a sparse (all-zero) placeholder, this test writes REAL pseudo-random
// bytes so the CRC is non-trivial, then: records the source CRC while writing →
// builds the archive → DELETES the source → extracts with the bundled 7-Zip
// binary → re-computes the CRC of the extracted file and asserts it matches. That
// proves the full compress→write→extract pipeline preserves the data bit-for-bit,
// not merely the length.
//
// It reads and writes several gigabytes, so it is opt-in and off by default: set
// ZAF_LARGE_FILE_TEST=1 (or run `npm run test:large`). It never runs in CI.
import {spawnSync} from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {path7z} from '7z-bin';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {Crc32} from '../lib/core/utils';
import {sevenZip, tar, zip} from '../lib/ZipAFolder';

const RUN = process.env.ZAF_LARGE_FILE_TEST === '1';

// 2.5 GiB — comfortably past the 2 GiB (0x80000000) Buffer / ERR_FS_FILE_TOO_LARGE wall.
const LARGE_SIZE = 2.5 * 1024 * 1024 * 1024;
const CHUNK = 1 << 20; // 1 MiB write chunks

// The uncompressed-tar case transiently holds the source + an extracted copy +
// the archive at once, so require ~3.2x the file size as headroom before writing
// anything. Tracks LARGE_SIZE so it stays correct if the size changes.
const REQUIRED_FREE = Math.ceil(LARGE_SIZE * 3.2);

function run7z(args: string[]): {status: number | null; stdout: string} {
    const res = spawnSync(path7z, args, {encoding: 'utf8'});
    return {status: res.status, stdout: `${res.stdout ?? ''}${res.stderr ?? ''}`};
}

/** Bytes available to a non-root user on the filesystem that holds `dir`. */
function freeBytes(dir: string): number {
    const st = fs.statfsSync(dir);
    return st.bavail * st.bsize;
}

const GIB = 1024 * 1024 * 1024;
const gib = (bytes: number): string => `${(bytes / GIB).toFixed(1)} GiB`;

/**
 * Fill a buffer with bytes from a fast seeded xorshift32 PRNG. This is test data,
 * not cryptography: it just needs to be deterministic, cheap to generate (far
 * faster than disk), and varied enough that the CRC is meaningful. The generator
 * state is carried across calls via the returned next seed.
 */
function fillRandom(buf: Buffer, seed: number): number {
    let x = seed >>> 0;
    for (let i = 0; i < buf.length; i++) {
        // xorshift32
        x ^= x << 13;
        x >>>= 0;
        x ^= x >>> 17;
        x ^= x << 5;
        x >>>= 0;
        buf[i] = x & 0xff;
    }
    return x >>> 0;
}

/**
 * Write `size` bytes of seeded pseudo-random data to `filePath` in a single
 * streaming pass, computing the CRC-32 as it writes. Returns the CRC, so the
 * expected checksum is known without a second read of the file.
 */
async function writeRandomFile(filePath: string, size: number, seed: number): Promise<number> {
    const crc = new Crc32();
    const ws = fs.createWriteStream(filePath);
    const buf = Buffer.allocUnsafe(CHUNK);
    let state = seed >>> 0;
    let written = 0;

    while (written < size) {
        const n = Math.min(CHUNK, size - written);
        state = fillRandom(buf, state);
        const chunk = n === CHUNK ? buf : buf.subarray(0, n);
        crc.update(chunk);
        if (!ws.write(Buffer.from(chunk))) {
            await new Promise<void>((res) => ws.once('drain', res));
        }
        written += n;
    }
    await new Promise<void>((res, rej) => {
        ws.once('error', rej);
        ws.end(() => res());
    });
    return crc.digest();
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

describe.skipIf(!RUN)('large file (>2 GiB) real-content round-trip — issue #84', () => {
    let tmpDir: string;

    beforeAll(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaf-large-'));

        // Preflight: fail fast with a clear message rather than writing gigabytes
        // and dying with ENOSPC mid-run. The suite is opt-in, so a too-small disk
        // is a setup error worth flagging loudly.
        const free = freeBytes(tmpDir);
        if (free < REQUIRED_FREE) {
            throw new Error(
                `Not enough free disk space for the large-file test: ${gib(free)} available on ` +
                    `${tmpDir}, need ~${gib(REQUIRED_FREE)} (source + extracted copy + archive for a ` +
                    `${gib(LARGE_SIZE)} file). Free up space or point TMPDIR at a larger volume.`
            );
        }
    });

    afterAll(() => {
        fs.rmSync(tmpDir, {recursive: true, force: true});
    });

    /**
     * Build a fresh source dir with a >2 GiB random file (+ a small companion),
     * archive it via `archive`, delete the source, extract with 7-Zip, and assert
     * the extracted large file's CRC and size match the originals. Each case runs
     * in its own subdir and tears it down, so peak disk use stays bounded to a
     * single format at a time.
     */
    async function roundTrip(
        name: string,
        ext: string,
        archive: (src: string, out: string) => Promise<{count: number}>
    ): Promise<void> {
        const work = path.join(tmpDir, name);
        const src = path.join(work, 'src');
        fs.mkdirSync(src, {recursive: true});

        const largePath = path.join(src, 'large.bin');
        const sourceCrc = await writeRandomFile(largePath, LARGE_SIZE, 0x1234_5678);
        fs.writeFileSync(path.join(src, 'small.txt'), 'companion file');

        const out = path.join(work, `archive.${ext}`);
        const result = await archive(src, out);
        expect(result.count).toBe(2);

        // Remove the source so extraction is proven to reconstruct from the
        // archive alone, not to read leftover originals.
        fs.rmSync(src, {recursive: true, force: true});

        expect(run7z(['t', out]).stdout).toContain('Everything is Ok');

        const extracted = path.join(work, 'extracted');
        expect(run7z(['x', '-y', `-o${extracted}`, out]).status).toBe(0);

        const extractedLarge = path.join(extracted, 'large.bin');
        expect(fs.statSync(extractedLarge).size).toBe(LARGE_SIZE);
        expect(await crcOfFile(extractedLarge)).toBe(sourceCrc);
        expect(fs.readFileSync(path.join(extracted, 'small.txt'), 'utf8')).toBe('companion file');

        // Free the gigabytes before the next format runs.
        fs.rmSync(work, {recursive: true, force: true});
    }

    it(
        'zips a >2 GiB file and 7-Zip extracts it with a matching CRC',
        () => roundTrip('zip', 'zip', (s, o) => zip(s, o)),
        900_000
    );

    it(
        'tars a >2 GiB file and 7-Zip extracts it with a matching CRC',
        () => roundTrip('tar', 'tar', (s, o) => tar(s, o, {compression: 'uncompressed'})),
        900_000
    );

    it(
        '7z-compresses a >2 GiB file and 7-Zip extracts it with a matching CRC',
        () => roundTrip('7z', '7z', (s, o) => sevenZip(s, o, {compressionLevel: 1})),
        900_000
    );
});
