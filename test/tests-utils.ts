'use strict';
import {describe, expect, it} from 'vitest';
import {ByteWriter, crc32, dateToDosDate, dateToDosTime, looksLikeGlob, writeUInt64LE} from '../lib/core/utils';

describe('core utils', () => {
    it('computes crc32 deterministically', () => {
        const buf = Buffer.from('hello');
        const a = crc32(buf);
        const b = crc32(buf);
        expect(a).toBe(b);
        // well-known CRC32 for "hello" is 0x3610a686
        expect(a).toBe(0x3610a686);
    });

    it('converts dates to DOS date/time', () => {
        const d = new Date(Date.UTC(2020, 0, 2, 3, 4, 10)); // 2020-01-02 03:04:10 UTC

        const tUtc = dateToDosTime(d, false);
        const dUtc = dateToDosDate(d, false);

        expect(tUtc).toBeGreaterThan(0);
        expect(dUtc).toBeGreaterThan(0);

        const tLocal = dateToDosTime(d, true);
        const dLocal = dateToDosDate(d, true);
        // Just check they differ in *some* environments
        expect(typeof tLocal).toBe('number');
        expect(typeof dLocal).toBe('number');
    });

    it('writes 64-bit LE integers correctly', () => {
        const buf = Buffer.alloc(16, 0);
        const value = 0x1_00000010; // 2^32 + 16

        writeUInt64LE(buf, value, 0);

        const low = buf.readUInt32LE(0);
        const high = buf.readUInt32LE(4);

        expect(low).toBe(16);
        expect(high).toBe(1);
    });

    it('ByteWriter emits fields sequentially in little-endian order', () => {
        const buf = new ByteWriter(2 + 4 + 2)
            .u16(0x0102)
            .u32(0x03040506)
            .bytes(Buffer.from([0xaa, 0xbb]))
            .buffer();
        expect([...buf]).toEqual([0x02, 0x01, 0x06, 0x05, 0x04, 0x03, 0xaa, 0xbb]);
    });

    it('ByteWriter.u64 serializes values above 2^32 (ZIP64 size/offset fields)', () => {
        // 5 GiB — the kind of size that only appears on a real >4 GiB archive and
        // is written into the 8-byte ZIP64 extra / data-descriptor fields.
        const value = 5 * 1024 * 1024 * 1024; // 0x1_40000000
        const buf = new ByteWriter(8).u64(value).buffer();
        expect(buf.readUInt32LE(0)).toBe(0x40000000);
        expect(buf.readUInt32LE(4)).toBe(0x1);
        // Round-trips back to the original value via the standard 64-bit read.
        expect(Number(buf.readBigUInt64LE(0))).toBe(value);
    });

    it('detects glob-like patterns', () => {
        expect(looksLikeGlob('**/*.json')).toBe(true);
        expect(looksLikeGlob('foo/*.txt')).toBe(true);
        expect(looksLikeGlob('no/glob/here.txt')).toBe(false);
    });
});
