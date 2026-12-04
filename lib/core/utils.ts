import * as crypto from 'crypto';
import {PassThrough} from 'stream';

/**
 * Precomputed CRC32 table for efficient checksum calculation.
 */
const CRC32_TABLE: Uint32Array = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let j = 0; j < 8; j++) {
            if (c & 1) {
                c = 0xedb88320 ^ (c >>> 1);
            } else {
                c = c >>> 1;
            }
        }
        table[i] = c >>> 0;
    }
    return table;
})();

/**
 * Incremental CRC32. Feed data in chunks via `update` and read the final
 * checksum with `digest`; used to checksum a file while it is streamed so the
 * whole file never has to be held in memory at once.
 */
export class Crc32 {
    private crc = 0xffffffff;

    update(buf: Buffer): void {
        let crc = this.crc;
        for (let i = 0; i < buf.length; i++) {
            crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
        }
        this.crc = crc;
    }

    digest(): number {
        return (this.crc ^ 0xffffffff) >>> 0;
    }
}

/**
 * Compute CRC32 checksum for a buffer.
 */
export function crc32(buf: Buffer): number {
    const c = new Crc32();
    c.update(buf);
    return c.digest();
}

/**
 * Convert a Date to DOS time (HH:MM:SS/2).
 * @param date      Date to convert.
 * @param useLocal  When true use local time, otherwise UTC.
 */
export function dateToDosTime(date: Date, useLocal: boolean): number {
    const secs = Math.floor((useLocal ? date.getSeconds() : date.getUTCSeconds()) / 2);
    const mins = useLocal ? date.getMinutes() : date.getUTCMinutes();
    const hrs = useLocal ? date.getHours() : date.getUTCHours();
    return (hrs << 11) | (mins << 5) | secs;
}

/**
 * Convert a Date to DOS date.
 * @param date      Date to convert.
 * @param useLocal  When true use local time, otherwise UTC.
 */
export function dateToDosDate(date: Date, useLocal: boolean): number {
    const year = useLocal ? date.getFullYear() : date.getUTCFullYear();
    const month = (useLocal ? date.getMonth() : date.getUTCMonth()) + 1;
    const day = useLocal ? date.getDate() : date.getUTCDate();
    /* v8 ignore next */
    const dosYear = year < 1980 ? 0 : year - 1980;
    return (dosYear << 9) | (month << 5) | day;
}

/**
 * Write an ASCII string into a buffer with a fixed maximum length.
 */
export function writeString(buf: Buffer, str: string, offset: number, length: number): void {
    const bytes = Buffer.from(str, 'utf8');
    bytes.copy(buf, offset, 0, Math.min(bytes.length, length));
}

/**
 * Write an octal number into a buffer as ASCII text.
 */
export function writeOctal(buf: Buffer, value: number, offset: number, length: number): void {
    const oct = value.toString(8);
    const padded = oct.padStart(length - 1, '0');
    writeString(buf, padded, offset, length - 1);
    buf[offset + length - 1] = 0; // null terminator
}

/**
 * Write a 64-bit unsigned integer (up to 2^53-1) to a buffer in little-endian order.
 */
export function writeUInt64LE(buf: Buffer, value: number, offset: number): void {
    const low = value >>> 0;
    const high = Math.floor(value / 0x100000000) >>> 0;
    buf.writeUInt32LE(low, offset);
    buf.writeUInt32LE(high, offset + 4);
}

/**
 * Sequential little-endian buffer writer. Tracks the write position internally
 * so binary records can be built field-by-field without threading an offset
 * variable through every call. Backed by a fixed-size buffer sized up front.
 */
export class ByteWriter {
    private readonly buf: Buffer;
    private pos = 0;

    constructor(size: number) {
        this.buf = Buffer.alloc(size);
    }

    /** Write a 16-bit unsigned little-endian value. */
    u16(value: number): this {
        this.buf.writeUInt16LE(value & 0xffff, this.pos);
        this.pos += 2;
        return this;
    }

    /** Write a 32-bit unsigned little-endian value. */
    u32(value: number): this {
        this.buf.writeUInt32LE(value >>> 0, this.pos);
        this.pos += 4;
        return this;
    }

    /** Write a 64-bit unsigned little-endian value (up to 2^53-1). */
    u64(value: number): this {
        writeUInt64LE(this.buf, value, this.pos);
        this.pos += 8;
        return this;
    }

    /** Copy raw bytes in verbatim. */
    bytes(data: Buffer): this {
        data.copy(this.buf, this.pos);
        this.pos += data.length;
        return this;
    }

    /** The underlying buffer (fully written when every field has been emitted). */
    buffer(): Buffer {
        return this.buf;
    }
}

/**
 * Helper to write data to a Node writable stream and await completion.
 */
export function writeToStream(stream: NodeJS.WritableStream, data: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
        /* v8 ignore next 4 */
        const onError = (err: Error) => {
            stream.removeListener('error', onError);
            reject(err);
        };
        stream.once('error', onError);
        stream.write(data, (err?: Error | null) => {
            stream.removeListener('error', onError);
            /* v8 ignore next 3 */
            if (err) {
                reject(err);
            } else {
                resolve();
            }
        });
    });
}

/**
 * Determine if a string "looks like" it contains glob characters.
 */
export function looksLikeGlob(source: string): boolean {
    return /[*?[\]{},]/.test(source);
}

/**
 * A pass-through stream that counts the bytes flowing through it. Interposed
 * between an archive writer and its final destination so the archive's output
 * size can be reported even when writing to a user-supplied stream (where
 * `fs.stat` on a target path is not available).
 */
export class ByteCountingStream extends PassThrough {
    public bytesCounted = 0;

    constructor() {
        super();
        this.on('data', (chunk: Buffer) => {
            this.bytesCounted += chunk.length;
        });
    }
}

/**
 * Tracks archiving progress as an integer percent of a known total number of
 * input bytes, invoking the callback only when the rounded percentage advances
 * (monotonic, never decreasing). Call `advance` after each unit of work and
 * `finish` once at the end to guarantee a final 100.
 */
export class ProgressTracker {
    private processed = 0;
    private lastPercent = -1;
    private readonly callback?: (percent: number) => void;
    private readonly total: number;

    constructor(totalBytes: number, callback?: (percent: number) => void) {
        this.callback = callback;
        this.total = totalBytes;
    }

    /** Record `bytes` more processed and emit the new percent if it advanced. */
    advance(bytes: number): void {
        if (!this.callback) {
            return;
        }
        this.processed += bytes;
        // With no bytes to process, hold until finish() emits 100.
        const percent = this.total > 0 ? Math.min(99, Math.floor((this.processed / this.total) * 100)) : 0;
        // Only report forward movement past 0; the terminal 100 comes from finish().
        if (percent > 0 && percent > this.lastPercent) {
            this.lastPercent = percent;
            this.callback(percent);
        }
    }

    /** Emit the terminal 100 exactly once. */
    finish(): void {
        if (this.callback && this.lastPercent < 100) {
            this.lastPercent = 100;
            this.callback(100);
        }
    }
}

// WinZip AES (AE-2) for ZIP: AES-256, 16-byte salt, PBKDF2-HMAC-SHA1 with 1000
// iterations, AES-256 in WinZip's little-endian CTR mode, HMAC-SHA1 auth code.
const ZIP_AES_SALT_LENGTH = 16; // AES-256 strength
const ZIP_AES_PBKDF2_ITERATIONS = 1000;
const ZIP_AES_KEY_LENGTH = 32; // AES-256
const ZIP_AES_AUTH_CODE_LENGTH = 10; // truncated HMAC-SHA1
const AES_BLOCK_LENGTH = 16;

/**
 * Incremental WinZip AES-256 (AE-2) encryptor for ZIP. Derives the keys and
 * salt up front, then encrypts the entry data chunk by chunk so a large file
 * never has to be buffered whole. The archived entry data is
 * `salt ++ passwordVerify ++ ciphertext ++ authCode`: emit `salt` and
 * `passwordVerify` first, then every `update()` output in order, then
 * `final()` (the auth code) last.
 */
export class WinZipAesEncryptor {
    public readonly salt: Buffer;
    public readonly passwordVerify: Buffer;

    private readonly ecb: crypto.Cipheriv;
    private readonly hmac: crypto.Hmac;
    private blockIndex = 0n;
    // Keystream bytes left over from the last block, consumed before producing
    // a fresh block on the next chunk.
    private keystreamRemainder = Buffer.alloc(0);

    constructor(password: string) {
        this.salt = crypto.randomBytes(ZIP_AES_SALT_LENGTH);

        // Derive encryption key, authentication key, and the 2-byte verifier.
        const derived = crypto.pbkdf2Sync(
            Buffer.from(password, 'utf8'),
            this.salt,
            ZIP_AES_PBKDF2_ITERATIONS,
            ZIP_AES_KEY_LENGTH + ZIP_AES_KEY_LENGTH + 2,
            'sha1'
        );
        const encKey = derived.subarray(0, ZIP_AES_KEY_LENGTH);
        const authKey = derived.subarray(ZIP_AES_KEY_LENGTH, ZIP_AES_KEY_LENGTH * 2);
        this.passwordVerify = Buffer.from(derived.subarray(ZIP_AES_KEY_LENGTH * 2, ZIP_AES_KEY_LENGTH * 2 + 2));

        // WinZip AES uses AES in CTR mode, which is built from the AES-ECB
        // primitive: each 16-byte little-endian counter block (starting at 1) is
        // ECB-encrypted to produce one keystream block that is XORed with the
        // plaintext. ECB only ever encrypts the *unique* counter values here —
        // never the data — so the ECB block-repetition weakness does not apply,
        // and this mode is mandated by the WinZip/7-Zip AES (AE-2) format for
        // interoperability. Hence the AES-ECB security warning is a false positive.
        // codacy:ignore — AES-ECB is the block primitive of WinZip's CTR mode (unique counters only)
        this.ecb = crypto.createCipheriv('aes-256-ecb', encKey, null);
        this.ecb.setAutoPadding(false);
        this.hmac = crypto.createHmac('sha1', authKey);
    }

    /** Encrypt one chunk, returning its ciphertext (also fed into the HMAC). */
    update(data: Buffer): Buffer {
        const out = Buffer.alloc(data.length);
        let produced = 0;
        while (produced < data.length) {
            if (this.keystreamRemainder.length === 0) {
                const counter = Buffer.alloc(AES_BLOCK_LENGTH, 0);
                let value = this.blockIndex + 1n;
                for (let b = 0; b < AES_BLOCK_LENGTH && value > 0n; b++) {
                    counter[b] = Number(value & 0xffn);
                    value >>= 8n;
                }
                this.keystreamRemainder = this.ecb.update(counter);
                this.blockIndex++;
            }
            const n = Math.min(this.keystreamRemainder.length, data.length - produced);
            for (let i = 0; i < n; i++) {
                out[produced + i] = data[produced + i] ^ this.keystreamRemainder[i];
            }
            this.keystreamRemainder = this.keystreamRemainder.subarray(n);
            produced += n;
        }
        this.hmac.update(out);
        return out;
    }

    /** Return the 10-byte truncated HMAC-SHA1 authentication code. */
    final(): Buffer {
        return this.hmac.digest().subarray(0, ZIP_AES_AUTH_CODE_LENGTH);
    }
}

/**
 * Encrypt a buffer with the WinZip AES-256 (AE-2) scheme used by ZIP.
 *
 * Returns the salt, the 2-byte password-verification value, the ciphertext, and
 * the 10-byte truncated HMAC-SHA1 authentication code. The archived entry data
 * is their concatenation: `salt ++ passwordVerify ++ ciphertext ++ authCode`.
 */
export function winZipAesEncrypt(
    password: string,
    data: Buffer
): {salt: Buffer; passwordVerify: Buffer; ciphertext: Buffer; authCode: Buffer} {
    const enc = new WinZipAesEncryptor(password);
    const ciphertext = enc.update(data);
    const authCode = enc.final();
    return {salt: enc.salt, passwordVerify: enc.passwordVerify, ciphertext, authCode};
}

// Legacy PKWARE "ZipCrypto" (traditional encryption). Cryptographically broken;
// provided only for compatibility with legacy readers. The keystream is driven
// by three 32-bit keys seeded from fixed constants and updated with CRC-32 over
// the password then the plaintext, one byte at a time.
const ZIPCRYPTO_HEADER_LENGTH = 12;

export class ZipCryptoKeys {
    private key0 = 0x12345678;
    private key1 = 0x23456789;
    private key2 = 0x34567890;

    constructor(password: string) {
        for (const byte of Buffer.from(password, 'utf8')) {
            this.update(byte);
        }
    }

    private update(byte: number): void {
        this.key0 = (CRC32_TABLE[(this.key0 ^ byte) & 0xff] ^ (this.key0 >>> 8)) >>> 0;
        this.key1 = (this.key1 + (this.key0 & 0xff)) >>> 0;
        this.key1 = (Math.imul(this.key1, 134775813) + 1) >>> 0;
        this.key2 = (CRC32_TABLE[(this.key2 ^ (this.key1 >>> 24)) & 0xff] ^ (this.key2 >>> 8)) >>> 0;
    }

    private streamByte(): number {
        const temp = (this.key2 | 2) >>> 0;
        return (Math.imul(temp, temp ^ 1) >>> 8) & 0xff;
    }

    encrypt(data: Buffer): Buffer {
        const out = Buffer.alloc(data.length);
        for (let i = 0; i < data.length; i++) {
            out[i] = data[i] ^ this.streamByte();
            this.update(data[i]);
        }
        return out;
    }

    /**
     * Encrypt the 12-byte ZipCrypto encryption header (11 random bytes + a check
     * byte) under the current keystream. Must be called before encrypting any
     * file data. The check byte is the high byte of the entry's CRC-32, or — when
     * the entry uses a data descriptor (bit 3) so the CRC is not yet known — the
     * high byte of the DOS modification time, per APPNOTE 6.1.5.
     */
    encryptZipCryptoHeader(checkByte: number): Buffer {
        const header = Buffer.concat([
            crypto.randomBytes(ZIPCRYPTO_HEADER_LENGTH - 1),
            Buffer.from([checkByte & 0xff])
        ]);
        return this.encrypt(header);
    }
}

/**
 * Encrypt a buffer with legacy PKWARE ZipCrypto. The output is the 12-byte
 * encryption header (11 random bytes + a check byte, the high byte of the
 * entry's CRC-32) followed by the encrypted data, all under one keystream.
 *
 * NOTE: ZipCrypto is cryptographically broken (practical known-plaintext
 * attack). Use only for compatibility with legacy readers.
 */
export function zipCryptoEncrypt(password: string, data: Buffer, crc32Value: number): Buffer {
    const keys = new ZipCryptoKeys(password);
    const header = keys.encryptZipCryptoHeader((crc32Value >>> 24) & 0xff);
    return Buffer.concat([header, keys.encrypt(data)]);
}
