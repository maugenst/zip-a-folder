import {spawnSync} from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {PassThrough} from 'stream';
import {path7z} from '7z-bin';
import {describe, expect, it} from 'vitest';
import * as zlib from 'zlib';
import {NativeZip} from '../lib/zip/NativeZip'; // adjust path if needed

// Helper: parse central directory entries from a zip Buffer.
// We only parse enough to extract: file name, version made by, external file attributes.
function parseCentralDirectory(buffer: Buffer) {
    const entries: Array<{name: string; versionMadeBy: number; externalAttrs: number; generalFlag: number}> = [];
    // Find End of Central Directory record (EOCD, 0x06054b50)
    const eocdSig = 0x06054b50;
    // Search from end
    for (let i = buffer.length - 22; i >= 0; i--) {
        if (buffer.readUInt32LE(i) === eocdSig) {
            const cdSize = buffer.readUInt32LE(i + 12);
            const cdOffset = buffer.readUInt32LE(i + 16);
            let p = cdOffset;
            const cdEnd = cdOffset + cdSize;
            while (p < cdEnd) {
                // Central file header signature 0x02014b50
                const sig = buffer.readUInt32LE(p);
                if (sig !== 0x02014b50) {
                    throw new Error('Bad central header sig');
                }
                const versionMadeBy = buffer.readUInt16LE(p + 4);
                const generalFlag = buffer.readUInt16LE(p + 8);
                const nameLen = buffer.readUInt16LE(p + 28);
                const extraLen = buffer.readUInt16LE(p + 30);
                const commentLen = buffer.readUInt16LE(p + 32);
                // Correct offset for external file attributes is 38 bytes from start
                const externalAttrs = buffer.readUInt32LE(p + 38);
                const nameStart = p + 46;
                const name = buffer.slice(nameStart, nameStart + nameLen).toString('utf8');
                entries.push({name, versionMadeBy, externalAttrs, generalFlag});
                p = nameStart + nameLen + extraLen + commentLen;
            }
            break;
        }
    }
    return entries;
}

// Helper to write NativeZip to buffer via a writable stream
async function zipToBuffer(zip: NativeZip): Promise<Buffer> {
    const chunks: Buffer[] = [];
    const stream = new PassThrough();
    stream.on('data', (c: Buffer) => chunks.push(c));
    await zip.writeToStream(stream);
    return Buffer.concat(chunks);
}

describe('ZIP mode and version fields', () => {
    it('writes version-made-by upper byte = 3 (Unix) and stores mode in external attributes', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-test-'));
        try {
            // prepare files/dirs with known modes
            const dirPath = path.join(tmp, 'subdir');
            fs.mkdirSync(dirPath);
            fs.chmodSync(dirPath, 0o755);

            const filePath = path.join(tmp, 'hello.txt');
            fs.writeFileSync(filePath, 'hello');
            fs.chmodSync(filePath, 0o644);

            // create zip via NativeZip (adjust calls if your API differs)
            const zip = new NativeZip();
            // add directory entry
            zip.addDirectoryEntry('subdir/', new Date(), 0o755);
            // add file entry from fs
            await zip.addFileFromFs(filePath, 'hello.txt', new Date(), 0o644);

            // get buffer by writing to stream
            const zipBuffer: Buffer = await zipToBuffer(zip);

            // parse central directory and find entries
            const entries = parseCentralDirectory(zipBuffer);
            const fileEntry = entries.find((e) => e.name === 'hello.txt');
            const dirEntry = entries.find((e) => e.name === 'subdir/' || e.name === 'subdir');

            expect(fileEntry).toBeDefined();
            expect(dirEntry).toBeDefined();

            // versionMadeBy: upper byte should be 3
            const fileVm = ((fileEntry as any).versionMadeBy >> 8) & 0xff;
            const dirVm = ((dirEntry as any).versionMadeBy >> 8) & 0xff;
            expect(fileVm).toBe(3);
            expect(dirVm).toBe(3);

            // externalAttrs upper 16 bits contain mode as written by NativeZip
            const fileModeStored = (fileEntry as any).externalAttrs >>> 16;
            const dirModeStored = (dirEntry as any).externalAttrs >>> 16;

            expect(fileModeStored & 0o7777).toBe(0o644);
            // For directories the original code also ORs 0x10 for directory attribute in low byte.
            expect(dirModeStored & 0o7777).toBe(0o755);

            // also ensure directory low attributes include directory flag (0x10)
            expect(((dirEntry as any).externalAttrs & 0x10) === 0x10).toBe(true);
        } finally {
            // cleanup
            fs.rmSync(tmp, {recursive: true, force: true});
        }
    });

    it('addDirectoryEntry: adds trailing slash when archivePath does not end with /', async () => {
        const zip = new NativeZip();
        // pass path WITHOUT trailing slash – the method must normalise it
        zip.addDirectoryEntry('mydir', new Date(), 0o755);

        const buf = await zipToBuffer(zip);
        const entries = parseCentralDirectory(buf);

        expect(entries.length).toBe(1);
        // The stored name must end with '/'
        expect(entries[0].name.endsWith('/')).toBe(true);
        expect(entries[0].name).toBe('mydir/');
    });

    it('sets the UTF-8 flag (bit 11) for non-ASCII names in both local and central headers (issue #75)', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-utf8-'));
        try {
            const filePath = path.join(tmp, 'file');
            fs.writeFileSync(filePath, 'Hello');

            const zip = new NativeZip();
            await zip.addFileFromFs(filePath, 'Zoë.txt', new Date(), 0o644);
            zip.addDirectoryEntry('café/', new Date(), 0o755);
            await zip.addFileFromFs(filePath, 'ascii.txt', new Date(), 0o644);

            const buf = await zipToBuffer(zip);

            // Central directory flags: set for accented names, unset for pure ASCII.
            const entries = parseCentralDirectory(buf);
            const accented = entries.find((e) => e.name === 'Zoë.txt');
            const dir = entries.find((e) => e.name === 'café/');
            const ascii = entries.find((e) => e.name === 'ascii.txt');
            expect(accented).toBeDefined();
            expect(dir).toBeDefined();
            expect(ascii).toBeDefined();
            expect((accented as any).generalFlag & 0x0800).toBe(0x0800);
            expect((dir as any).generalFlag & 0x0800).toBe(0x0800);
            expect((ascii as any).generalFlag & 0x0800).toBe(0x0000);

            // The local header for the accented entry must mirror the central flag.
            const localSig = 0x04034b50;
            const nameBuf = Buffer.from('Zoë.txt', 'utf8');
            let found = false;
            for (let i = 0; i + 30 + nameBuf.length <= buf.length; i++) {
                if (buf.readUInt32LE(i) !== localSig) {
                    continue;
                }
                const nameLen = buf.readUInt16LE(i + 26);
                if (nameLen !== nameBuf.length) {
                    continue;
                }
                if (!buf.slice(i + 30, i + 30 + nameLen).equals(nameBuf)) {
                    continue;
                }
                expect(buf.readUInt16LE(i + 6) & 0x0800).toBe(0x0800);
                found = true;
                break;
            }
            expect(found).toBe(true);
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true});
        }
    });

    it('compresses file contents with async DEFLATE and round-trips via inflateRaw (issue #76)', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-deflate-'));
        try {
            const payload = Buffer.from('compress me '.repeat(500));
            const filePath = path.join(tmp, 'data.txt');
            fs.writeFileSync(filePath, payload);

            const zip = new NativeZip();
            await zip.addFileFromFs(filePath, 'data.txt', new Date(), 0o644);
            const buf = await zipToBuffer(zip);

            // Locate the single local entry, confirm DEFLATE, and inflate the payload.
            const i = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
            const method = buf.readUInt16LE(i + 8);
            expect(method).toBe(8); // DEFLATE
            const nameLen = buf.readUInt16LE(i + 26);
            const extraLen = buf.readUInt16LE(i + 28);
            const compSize = buf.readUInt32LE(i + 18);
            const dataStart = i + 30 + nameLen + extraLen;
            const compressed = buf.slice(dataStart, dataStart + compSize);
            expect(compressed.length).toBeLessThan(payload.length);
            const inflated = zlib.inflateRawSync(compressed);
            expect(inflated.equals(payload)).toBe(true);
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true});
        }
    });
});

describe('ZIP entry-name sanitization (Obs#1)', () => {
    it('addDirectoryEntry: rejects a name with ".." segment (sync throw)', () => {
        const zip = new NativeZip();
        expect(() => zip.addDirectoryEntry('../../poc/', new Date(), 0o755)).toThrow(/traversal|Unsafe archive entry/);
    });

    it('addFileFromFs: rejects a name with ".." segment (async reject)', async () => {
        const zip = new NativeZip();
        const selfPath = new URL(import.meta.url).pathname;
        await expect(zip.addFileFromFs(selfPath, '../../poc/file.txt', new Date(), 0o644)).rejects.toThrow(
            /traversal|Unsafe archive entry/
        );
    });

    it('addFileFromFs: rejects a name with ".." segment in the middle', async () => {
        const zip = new NativeZip();
        const selfPath = new URL(import.meta.url).pathname;
        await expect(zip.addFileFromFs(selfPath, 'data/../../../etc/passwd', new Date(), 0o644)).rejects.toThrow(
            /traversal|Unsafe archive entry/
        );
    });

    it('addFileFromFs: allows a single leading "/" (namePrependSlash contract)', async () => {
        const zip = new NativeZip();
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-name-ok-'));
        try {
            const f = path.join(tmp, 'ok.txt');
            fs.writeFileSync(f, 'ok');
            // A leading slash is intentionally produced by namePrependSlash — must not be rejected.
            await zip.addFileFromFs(f, '/data/ok.txt', new Date(), 0o644);
            const buf = await zipToBuffer(zip);
            const entries = parseCentralDirectory(buf);
            expect(entries[0].name).toBe('/data/ok.txt');
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true});
        }
    });
});

describe('ZIP length validation (Obs#2)', () => {
    it('writeToStream: throws descriptive error for oversized comment', async () => {
        const zip = new NativeZip({comment: 'x'.repeat(65536)});
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-comment-'));
        try {
            const f = path.join(tmp, 'f.txt');
            fs.writeFileSync(f, 'f');
            await zip.addFileFromFs(f, 'f.txt', new Date(), 0o644);
            await expect(zipToBuffer(zip)).rejects.toThrow(/comment too long/);
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true});
        }
    });

    it('writeToStream: throws descriptive error for oversized entry name', async () => {
        const zip = new NativeZip();
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-longname-'));
        try {
            const f = path.join(tmp, 'f.txt');
            fs.writeFileSync(f, 'f');
            // Name has no ".." so it passes the sanitization check and reaches the length check.
            const longName = 'n'.repeat(70000) + '.txt';
            await zip.addFileFromFs(f, longName, new Date(), 0o644);
            await expect(zipToBuffer(zip)).rejects.toThrow(/entry name too long/);
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true});
        }
    });
});

// The buffered writer (direct NativeZip construction with no output stream) is a
// public entry point distinct from the streaming path used by ZipAFolder.zip().
// These cover its encryption and ZIP64 branches and prove the output stays
// readable by real 7-Zip.
describe('ZIP buffered writer: encryption and ZIP64 (direct NativeZip)', () => {
    function run7z(args: string[]): {status: number | null; stdout: string} {
        const res = spawnSync(path7z, args, {encoding: 'utf8'});
        return {status: res.status, stdout: `${res.stdout ?? ''}${res.stderr ?? ''}`};
    }

    /** Write a buffered NativeZip archive to a real file and return its path. */
    async function zipToFile(zip: NativeZip, out: string): Promise<string> {
        await new Promise<void>((resolve, reject) => {
            const ws = fs.createWriteStream(out);
            ws.once('error', reject);
            ws.once('finish', resolve);
            void zip.writeToStream(ws).catch(reject);
        });
        return out;
    }

    const password = 'buffered-pass-123';

    it('AES-256 buffered entry is readable by 7-Zip with the password', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-buf-aes-'));
        try {
            const f = path.join(tmp, 'secret.txt');
            fs.writeFileSync(f, 'buffered aes payload');
            const zip = new NativeZip({password, encryptionMethod: 'aes256'});
            await zip.addFileFromFs(f, 'secret.txt', new Date(), 0o644);
            const out = await zipToFile(zip, path.join(tmp, 'aes.zip'));

            // Method 99 + the 0x9901 AES extra field are emitted by the buffered path.
            const buf = fs.readFileSync(out);
            const i = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
            expect(buf.readUInt16LE(i + 8)).toBe(99);
            expect(buf.includes(Buffer.from([0x01, 0x99]))).toBe(true);

            expect(run7z(['t', `-p${password}`, out]).stdout).toContain('Everything is Ok');
            const ext = path.join(tmp, 'ext');
            expect(run7z(['x', '-y', `-p${password}`, `-o${ext}`, out]).status).toBe(0);
            expect(fs.readFileSync(path.join(ext, 'secret.txt'), 'utf8')).toBe('buffered aes payload');
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true});
        }
    });

    it('ZipCrypto buffered entry is readable by 7-Zip with the password', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-buf-zc-'));
        try {
            const f = path.join(tmp, 'legacy.txt');
            fs.writeFileSync(f, 'buffered zipcrypto payload');
            const zip = new NativeZip({password, encryptionMethod: 'zipcrypto'});
            await zip.addFileFromFs(f, 'legacy.txt', new Date(), 0o644);
            const out = await zipToFile(zip, path.join(tmp, 'zc.zip'));

            // ZipCrypto keeps the real method (DEFLATE 8), no 0x9901 extra.
            const buf = fs.readFileSync(out);
            const i = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
            expect(buf.readUInt16LE(i + 8)).toBe(8);
            expect(buf.includes(Buffer.from([0x01, 0x99]))).toBe(false);

            expect(run7z(['t', `-p${password}`, out]).stdout).toContain('Everything is Ok');
            const ext = path.join(tmp, 'ext');
            expect(run7z(['x', '-y', `-p${password}`, `-o${ext}`, out]).status).toBe(0);
            expect(fs.readFileSync(path.join(ext, 'legacy.txt'), 'utf8')).toBe('buffered zipcrypto payload');
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true});
        }
    });

    it('forceZip64 buffered entry emits ZIP64 structures 7-Zip reads', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-buf-z64-'));
        try {
            const f = path.join(tmp, 'z64.txt');
            fs.writeFileSync(f, 'forced zip64 payload');
            const zip = new NativeZip({forceZip64: true});
            await zip.addFileFromFs(f, 'z64.txt', new Date(), 0o644);
            const out = await zipToFile(zip, path.join(tmp, 'z64.zip'));

            // ZIP64 EOCD record signature present, and the local ZIP64 extra (0x0001).
            const buf = fs.readFileSync(out);
            expect(buf.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06]))).toBe(true);
            expect(buf.includes(Buffer.from([0x01, 0x00, 0x10, 0x00]))).toBe(true);

            expect(run7z(['t', out]).stdout).toContain('Everything is Ok');
            const ext = path.join(tmp, 'ext');
            expect(run7z(['x', '-y', `-o${ext}`, out]).status).toBe(0);
            expect(fs.readFileSync(path.join(ext, 'z64.txt'), 'utf8')).toBe('forced zip64 payload');
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true});
        }
    });

    it('AES-256 + forceZip64 buffered entry carries both the AES and ZIP64 extras', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-buf-aes64-'));
        try {
            const f = path.join(tmp, 'both.txt');
            fs.writeFileSync(f, 'aes and zip64 together');
            const zip = new NativeZip({password, encryptionMethod: 'aes256', forceZip64: true});
            await zip.addFileFromFs(f, 'both.txt', new Date(), 0o644);
            const out = await zipToFile(zip, path.join(tmp, 'both.zip'));

            expect(run7z(['t', `-p${password}`, out]).stdout).toContain('Everything is Ok');
            const ext = path.join(tmp, 'ext');
            expect(run7z(['x', '-y', `-p${password}`, `-o${ext}`, out]).status).toBe(0);
            expect(fs.readFileSync(path.join(ext, 'both.txt'), 'utf8')).toBe('aes and zip64 together');
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true});
        }
    });

    it('streamed path rejects an oversized entry name', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-stream-longname-'));
        try {
            const f = path.join(tmp, 'f.txt');
            fs.writeFileSync(f, 'f');
            const zip = new NativeZip();
            zip.setOutputStream(new PassThrough());
            const longName = 'n'.repeat(70000) + '.txt';
            await expect(zip.addFileFromFs(f, longName, new Date(), 0o644)).rejects.toThrow(/entry name too long/);
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true});
        }
    });
});
