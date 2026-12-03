// src/zip/NativeZip.ts
import * as fs from 'fs';
import {promisify} from 'util';
import * as zlib from 'zlib';
import {
    Crc32,
    crc32,
    dateToDosDate,
    dateToDosTime,
    WinZipAesEncryptor,
    winZipAesEncrypt,
    writeToStream,
    writeUInt64LE,
    zipCryptoEncrypt,
    ZipCryptoKeys
} from '../core/utils';

/**
 * Asynchronous raw DEFLATE. Moves compression onto Node's threadpool so it does
 * not block the event loop while files are being zipped.
 */
const deflateRawAsync = promisify(zlib.deflateRaw);

// WinZip AES (AE-2) constants: the method stored in the header for an AES entry,
// the extra-field header id, and AES-256 strength.
const ZIP_AES_METHOD = 99;
const ZIP_AES_EXTRA_ID = 0x9901;
const ZIP_AES_VERSION_AE2 = 2;
const ZIP_AES_STRENGTH_256 = 3;
const ZIP_GP_FLAG_ENCRYPTED = 0x0001;
/** General-purpose bit 3: CRC-32 and sizes follow the data in a data descriptor. */
const ZIP_GP_FLAG_DATA_DESCRIPTOR = 0x0008;

/**
 * Low-level ZIP entry representation.
 */
class ZipEntry {
    public name: string;
    public isDirectory: boolean;
    public date: Date;
    public mode: number;

    public crc32: number;
    public compressedSize: number;
    public uncompressedSize: number;
    public compressionMethod: number;
    public compressedData: Buffer;

    public localHeaderOffset = 0;

    /** True when compressedData is WinZip-AES-encrypted (method stored as 99). */
    public encrypted = false;
    /** The real compression method, preserved in the AES extra field when encrypted. */
    public actualCompressionMethod = 0;

    /**
     * True when the entry's data was streamed straight to the output (large-file
     * path): its bytes are already written, so writeToStream only emits this
     * entry's central-directory record. Buffered entries still carry their bytes
     * in compressedData for writeToStream to emit.
     */
    public streamed = false;

    constructor(params: {
        name: string;
        isDirectory: boolean;
        date: Date;
        mode: number;
        crc32: number;
        compressedSize: number;
        uncompressedSize: number;
        compressionMethod: number;
        compressedData: Buffer;
        encrypted?: boolean;
        actualCompressionMethod?: number;
    }) {
        this.name = params.name;
        this.isDirectory = params.isDirectory;
        this.date = params.date;
        this.mode = params.mode;
        this.crc32 = params.crc32;
        this.compressedSize = params.compressedSize;
        this.uncompressedSize = params.uncompressedSize;
        this.compressionMethod = params.compressionMethod;
        this.compressedData = params.compressedData;
        this.encrypted = params.encrypted === true;
        this.actualCompressionMethod = params.actualCompressionMethod ?? params.compressionMethod;
    }
}

/**
 * Options for the low-level NativeZip writer.
 */
export interface NativeZipOptions {
    comment?: string;
    forceLocalTime?: boolean;
    forceZip64?: boolean;
    namePrependSlash?: boolean;
    store?: boolean;
    zlib?: zlib.ZlibOptions;
    /** When set, file entries are encrypted with the scheme in `encryptionMethod`. */
    password?: string;
    /** Encryption scheme when `password` is set (default `'aes256'`). */
    encryptionMethod?: 'aes256' | 'zipcrypto';
}

/** Regex matching a ".." path segment in a POSIX-normalized archive entry name. */
const RE_DOTDOT_ENTRY = /(^|\/)\.\.(\/|$)/;

/**
 * Assert that an archive entry name does not contain path-traversal segments.
 * Allows a single leading "/" (produced intentionally by the namePrependSlash option).
 * Throws for any ".." segment.
 */
function assertSafeName(name: string): void {
    if (RE_DOTDOT_ENTRY.test(name)) {
        throw new Error(`Unsafe archive entry name (path traversal): "${name}"`);
    }
}

/**
 * Build the WinZip AES extra field (header id 0x9901) that records the AE-2
 * version, the "AE" vendor marker, AES-256 strength, and the real compression
 * method that was applied before encryption.
 */
function buildAesExtraField(actualMethod: number): Buffer {
    const extra = Buffer.alloc(4 + 7);
    extra.writeUInt16LE(ZIP_AES_EXTRA_ID, 0);
    extra.writeUInt16LE(7, 2); // data size
    extra.writeUInt16LE(ZIP_AES_VERSION_AE2, 4);
    extra.write('AE', 6, 'latin1'); // vendor id
    extra.writeUInt8(ZIP_AES_STRENGTH_256, 8);
    extra.writeUInt16LE(actualMethod, 9);
    return extra;
}

/**
 * Native ZIP writer using only Node's built-in modules.
 *
 * - Supports standard ZIP up to 4GB.
 * - Automatically enables ZIP64 structures when needed (size/offset/entry-count overflow),
 *   or when forceZip64 is set.
 * - Directories are stored as entries with trailing "/".
 */
export class NativeZip {
    private entries: ZipEntry[] = [];
    private comment?: string;
    private useLocalTime: boolean;
    private forceZip64: boolean;
    private store: boolean;
    private zlibOptions?: zlib.ZlibOptions;
    private password?: string;
    private encryptionMethod: 'aes256' | 'zipcrypto';

    /**
     * When set, file/directory entries are written to this stream as they are
     * added (the large-file streaming path), rather than buffered in `entries`
     * and emitted all at once by `writeToStream`. Streamed file entries use a
     * data descriptor so the CRC and sizes can follow the (already written) data.
     */
    private out?: NodeJS.WritableStream;
    /** Running output offset, shared between the streaming add-path and writeToStream. */
    private offset = 0;
    /** Central-directory records accumulated for streamed entries. */
    private streamedCentralParts: Buffer[] = [];
    /** Set once any ZIP64 structure is required by a streamed entry. */
    private streamingUseZip64 = false;

    /* istanbul ignore next */
    constructor(options: NativeZipOptions = {}) {
        this.comment = options.comment;
        this.useLocalTime = options.forceLocalTime !== false;
        this.forceZip64 = options.forceZip64 === true;
        this.store = options.store === true;
        this.zlibOptions = options.zlib;
        this.password = options.password && options.password.length > 0 ? options.password : undefined;
        this.encryptionMethod = options.encryptionMethod ?? 'aes256';
    }

    /**
     * Direct the writer to stream entries to `stream` as they are added, instead
     * of buffering them for `writeToStream`. Must be called before adding entries.
     * Used for the large-file path so file data is never held whole in memory.
     */
    public setOutputStream(stream: NodeJS.WritableStream): void {
        this.out = stream;
    }

    /**
     * Add a directory entry to the ZIP archive.
     * @param archivePath Path inside the archive (with or without trailing "/").
     * @param date        Modification date.
     * @param mode        File mode (permissions).
     */
    public addDirectoryEntry(archivePath: string, date: Date, mode: number): void {
        let name = archivePath.replace(/\\/g, '/');
        if (!name.endsWith('/')) {
            name += '/';
        }
        assertSafeName(name);
        const entry = new ZipEntry({
            name,
            isDirectory: true,
            date,
            mode,
            crc32: 0,
            compressedSize: 0,
            uncompressedSize: 0,
            compressionMethod: 0,
            compressedData: Buffer.alloc(0)
        });
        if (this.out) {
            // A directory has no data, so its local header carries real (zero)
            // sizes and no data descriptor — write it straight through.
            this.writeStreamedLocalHeader(entry, false);
            this.streamedCentralParts.push(this.buildCentralRecord(entry, false));
        } else {
            this.entries.push(entry);
        }
    }

    /**
     * Add a file from the filesystem to the ZIP archive.
     * @param filePath    Physical file path on disk.
     * @param archivePath Path inside the archive.
     * @param date        Modification date.
     * @param mode        File mode (permissions).
     */
    public async addFileFromFs(filePath: string, archivePath: string, date: Date, mode: number): Promise<void> {
        const name = archivePath.replace(/\\/g, '/');
        assertSafeName(name);

        if (this.out) {
            await this.addFileStreamed(filePath, name, date, mode);
            return;
        }

        const data = await fs.promises.readFile(filePath);
        const sum = crc32(data);

        let compressed: Buffer;
        let method: number;

        if (this.store) {
            compressed = data;
            method = 0; // STORE
        } else {
            compressed = await deflateRawAsync(data, this.zlibOptions ?? {});
            method = 8; // DEFLATE
        }

        // WinZip AES (AE-2): encrypt the compressed bytes and wrap them as
        // salt ++ passwordVerify ++ ciphertext ++ authCode. The header method
        // becomes 99 and the real method is preserved in the AES extra field.
        if (this.password && this.encryptionMethod === 'aes256') {
            const {salt, passwordVerify, ciphertext, authCode} = winZipAesEncrypt(this.password, compressed);
            const encrypted = Buffer.concat([salt, passwordVerify, ciphertext, authCode]);
            this.entries.push(
                new ZipEntry({
                    name,
                    isDirectory: false,
                    date,
                    mode,
                    // AE-2 stores the CRC as 0; integrity is covered by the HMAC auth code.
                    crc32: 0,
                    compressedSize: encrypted.length,
                    uncompressedSize: data.length,
                    compressionMethod: ZIP_AES_METHOD,
                    compressedData: encrypted,
                    encrypted: true,
                    actualCompressionMethod: method
                })
            );
            return;
        }

        // Legacy ZipCrypto: prepend the 12-byte encryption header and encrypt;
        // the real method and CRC are kept (no AES extra field), and only the
        // encrypted bit is set in the general-purpose flag.
        if (this.password) {
            const encrypted = zipCryptoEncrypt(this.password, compressed, sum);
            this.entries.push(
                new ZipEntry({
                    name,
                    isDirectory: false,
                    date,
                    mode,
                    crc32: sum,
                    compressedSize: encrypted.length,
                    uncompressedSize: data.length,
                    compressionMethod: method,
                    compressedData: encrypted,
                    encrypted: true,
                    actualCompressionMethod: method
                })
            );
            return;
        }

        this.entries.push(
            new ZipEntry({
                name,
                isDirectory: false,
                date,
                mode,
                crc32: sum,
                compressedSize: compressed.length,
                uncompressedSize: data.length,
                compressionMethod: method,
                compressedData: compressed
            })
        );
    }

    /**
     * Stream one file to the output: write a local header with a data descriptor
     * (CRC and sizes follow the data), pipe the file through deflate and optional
     * encryption chunk by chunk — so the whole file is never buffered — then write
     * the data descriptor and record the central-directory entry.
     */
    private async addFileStreamed(filePath: string, name: string, date: Date, mode: number): Promise<void> {
        const out = this.out as NodeJS.WritableStream;
        const stat = await fs.promises.stat(filePath);
        const useZip64Sizes = stat.size >= 0xffffffff || this.forceZip64;

        const aes256 = !!this.password && this.encryptionMethod === 'aes256';
        const zipCrypto = !!this.password && this.encryptionMethod === 'zipcrypto';
        const method = this.store ? 0 : 8;
        const compressionMethod = aes256 ? ZIP_AES_METHOD : method;
        const encrypted = aes256 || zipCrypto;

        const entry = new ZipEntry({
            name,
            isDirectory: false,
            date,
            mode,
            crc32: 0,
            compressedSize: 0,
            uncompressedSize: 0,
            compressionMethod,
            compressedData: Buffer.alloc(0),
            encrypted,
            actualCompressionMethod: method
        });
        entry.streamed = true;

        // Local header first (sizes/CRC zero, data-descriptor bit set).
        this.writeStreamedLocalHeader(entry, true, useZip64Sizes);

        // Build the per-file transforms.
        const crc = new Crc32();
        let uncompressedSize = 0;
        let compressedSize = 0;

        const deflate = this.store ? undefined : zlib.createDeflateRaw(this.zlibOptions ?? {});
        const aesEnc = aes256 ? new WinZipAesEncryptor(this.password as string) : undefined;
        const zcKeys = zipCrypto ? new ZipCryptoKeys(this.password as string) : undefined;

        // AES prefix: salt ++ passwordVerify precede the ciphertext.
        if (aesEnc) {
            const prefix = Buffer.concat([aesEnc.salt, aesEnc.passwordVerify]);
            await writeToStream(out, prefix);
            compressedSize += prefix.length;
            this.offset += prefix.length;
        }
        // ZipCrypto prefix: the encrypted 12-byte header. With a data descriptor
        // the CRC is not yet known, so the check byte is the DOS-time high byte.
        if (zcKeys) {
            const dosTime = dateToDosTime(date, this.useLocalTime);
            const header = zcKeys.encryptZipCryptoHeader((dosTime >> 8) & 0xff);
            await writeToStream(out, header);
            compressedSize += header.length;
            this.offset += header.length;
        }

        // Encrypt+write one post-compression chunk, updating the compressed size.
        const emit = async (chunk: Buffer): Promise<void> => {
            /* v8 ignore next 3 -- defensive: deflate/store never hand us an empty chunk */
            if (chunk.length === 0) {
                return;
            }
            let bytes = chunk;
            if (aesEnc) {
                bytes = aesEnc.update(bytes);
            } else if (zcKeys) {
                bytes = zcKeys.encrypt(bytes);
            }
            compressedSize += bytes.length;
            await writeToStream(out, bytes);
            this.offset += bytes.length;
        };

        if (deflate) {
            // Feed the file into the deflate transform in the background while we
            // consume its output deterministically via async iteration, so the
            // compressed bytes are all written (and counted) before the descriptor.
            const feed = (async () => {
                const rs = fs.createReadStream(filePath, {highWaterMark: 1 << 20});
                for await (const chunk of rs as AsyncIterable<Buffer>) {
                    crc.update(chunk);
                    uncompressedSize += chunk.length;
                    if (!deflate.write(chunk)) {
                        await new Promise<void>((res) => deflate.once('drain', res));
                    }
                }
                deflate.end();
            })();
            for await (const chunk of deflate as AsyncIterable<Buffer>) {
                await emit(chunk as Buffer);
            }
            await feed;
        } else {
            const rs = fs.createReadStream(filePath, {highWaterMark: 1 << 20});
            for await (const chunk of rs as AsyncIterable<Buffer>) {
                crc.update(chunk);
                uncompressedSize += chunk.length;
                await emit(chunk);
            }
        }
        if (aesEnc) {
            const authCode = aesEnc.final();
            await writeToStream(out, authCode);
            compressedSize += authCode.length;
            this.offset += authCode.length;
        }

        // Finalize the entry and write its data descriptor.
        entry.crc32 = aes256 ? 0 : crc.digest();
        entry.uncompressedSize = uncompressedSize;
        entry.compressedSize = compressedSize;

        const descriptor = this.buildDataDescriptor(entry.crc32, compressedSize, uncompressedSize, useZip64Sizes);
        await writeToStream(out, descriptor);
        this.offset += descriptor.length;

        this.streamedCentralParts.push(this.buildCentralRecord(entry, useZip64Sizes));
    }

    /**
     * Write a streamed entry's local file header to the output stream and record
     * its offset. For file entries this sets the data-descriptor bit and writes
     * zero CRC/sizes (the real values follow in the data descriptor); ZIP64 size
     * placeholders and the ZIP64 local extra are emitted when `useZip64Sizes`.
     */
    private writeStreamedLocalHeader(entry: ZipEntry, withDataDescriptor: boolean, useZip64Sizes = false): void {
        const out = this.out as NodeJS.WritableStream;
        const nameBuffer = Buffer.from(entry.name, 'utf8');
        if (nameBuffer.length > 0xffff) {
            throw new Error(
                `ZIP entry name too long: "${entry.name.slice(0, 40)}..." is ${nameBuffer.length} bytes (max 65535)`
            );
        }
        const utf8Flag = Buffer.from(entry.name, 'latin1').equals(nameBuffer) ? 0x0000 : 0x0800;
        const generalFlag =
            utf8Flag |
            (entry.encrypted ? ZIP_GP_FLAG_ENCRYPTED : 0) |
            (withDataDescriptor ? ZIP_GP_FLAG_DATA_DESCRIPTOR : 0);
        const aesExtra =
            entry.compressionMethod === ZIP_AES_METHOD
                ? buildAesExtraField(entry.actualCompressionMethod)
                : Buffer.alloc(0);
        const dosTime = dateToDosTime(entry.date, this.useLocalTime);
        const dosDate = dateToDosDate(entry.date, this.useLocalTime);

        const needsZip64Offset = this.offset >= 0xffffffff || this.forceZip64;
        const version = useZip64Sizes || needsZip64Offset || this.forceZip64 ? 45 : 20;
        if (useZip64Sizes || needsZip64Offset) {
            this.streamingUseZip64 = true;
        }

        let localExtra = Buffer.alloc(0);
        if (useZip64Sizes) {
            // ZIP64 local extra: sizes are zero here (carried by the data descriptor).
            const extra = Buffer.alloc(4 + 8 + 8);
            extra.writeUInt16LE(0x0001, 0);
            extra.writeUInt16LE(16, 2);
            writeUInt64LE(extra, 0, 4);
            writeUInt64LE(extra, 0, 12);
            localExtra = extra;
        }
        if (aesExtra.length > 0) {
            localExtra = Buffer.concat([localExtra, aesExtra]);
        }

        const localHeader = Buffer.alloc(30);
        let p = 0;
        localHeader.writeUInt32LE(0x04034b50, p);
        p += 4;
        localHeader.writeUInt16LE(version, p);
        p += 2;
        localHeader.writeUInt16LE(generalFlag, p);
        p += 2;
        localHeader.writeUInt16LE(entry.compressionMethod, p);
        p += 2;
        localHeader.writeUInt16LE(dosTime, p);
        p += 2;
        localHeader.writeUInt16LE(dosDate, p);
        p += 2;
        // crc32, compressed, uncompressed — all zero for a data-descriptor entry.
        localHeader.writeUInt32LE(entry.crc32 >>> 0, p);
        p += 4;
        if (useZip64Sizes) {
            localHeader.writeUInt32LE(0xffffffff, p);
            p += 4;
            localHeader.writeUInt32LE(0xffffffff, p);
            p += 4;
        } else {
            localHeader.writeUInt32LE(entry.compressedSize >>> 0, p);
            p += 4;
            localHeader.writeUInt32LE(entry.uncompressedSize >>> 0, p);
            p += 4;
        }
        localHeader.writeUInt16LE(nameBuffer.length, p);
        p += 2;
        localHeader.writeUInt16LE(localExtra.length, p);
        p += 2;

        entry.localHeaderOffset = this.offset;
        out.write(localHeader);
        out.write(nameBuffer);
        if (localExtra.length > 0) {
            out.write(localExtra);
        }
        this.offset += localHeader.length + nameBuffer.length + localExtra.length;
    }

    /**
     * Build a data descriptor record (signature + CRC + compressed + uncompressed).
     * Sizes are 8 bytes each when the entry uses ZIP64, 4 bytes otherwise.
     */
    private buildDataDescriptor(
        crcValue: number,
        compressedSize: number,
        uncompressedSize: number,
        zip64: boolean
    ): Buffer {
        if (zip64) {
            const buf = Buffer.alloc(4 + 4 + 8 + 8);
            buf.writeUInt32LE(0x08074b50, 0);
            buf.writeUInt32LE(crcValue >>> 0, 4);
            writeUInt64LE(buf, compressedSize, 8);
            writeUInt64LE(buf, uncompressedSize, 16);
            return buf;
        }
        const buf = Buffer.alloc(4 + 4 + 4 + 4);
        buf.writeUInt32LE(0x08074b50, 0);
        buf.writeUInt32LE(crcValue >>> 0, 4);
        buf.writeUInt32LE(compressedSize >>> 0, 8);
        buf.writeUInt32LE(uncompressedSize >>> 0, 12);
        return buf;
    }

    /**
     * Build a streamed entry's central-directory record (header + name + extra),
     * using the real finalized CRC/sizes/offset. Mirrors the central-record layout
     * used by the buffered writeToStream path.
     */
    private buildCentralRecord(entry: ZipEntry, useZip64Sizes: boolean): Buffer {
        const nameBuffer = Buffer.from(entry.name, 'utf8');
        const utf8Flag = Buffer.from(entry.name, 'latin1').equals(nameBuffer) ? 0x0000 : 0x0800;
        const generalFlag =
            utf8Flag |
            (entry.encrypted ? ZIP_GP_FLAG_ENCRYPTED : 0) |
            (entry.isDirectory ? 0 : ZIP_GP_FLAG_DATA_DESCRIPTOR);
        const aesExtra =
            entry.compressionMethod === ZIP_AES_METHOD
                ? buildAesExtraField(entry.actualCompressionMethod)
                : Buffer.alloc(0);
        const dosTime = dateToDosTime(entry.date, this.useLocalTime);
        const dosDate = dateToDosDate(entry.date, this.useLocalTime);

        const needsZip64Offset = entry.localHeaderOffset >= 0xffffffff || this.forceZip64;
        const needsZip64 = useZip64Sizes || needsZip64Offset;
        const version = needsZip64 ? 45 : 20;

        const centralHeader = Buffer.alloc(46);
        let p = 0;
        centralHeader.writeUInt32LE(0x02014b50, p);
        p += 4;
        centralHeader.writeUInt16LE((3 << 8) | version, p);
        p += 2;
        centralHeader.writeUInt16LE(version, p);
        p += 2;
        centralHeader.writeUInt16LE(generalFlag, p);
        p += 2;
        centralHeader.writeUInt16LE(entry.compressionMethod, p);
        p += 2;
        centralHeader.writeUInt16LE(dosTime, p);
        p += 2;
        centralHeader.writeUInt16LE(dosDate, p);
        p += 2;
        centralHeader.writeUInt32LE(entry.crc32 >>> 0, p);
        p += 4;
        if (useZip64Sizes) {
            centralHeader.writeUInt32LE(0xffffffff, p);
            p += 4;
            centralHeader.writeUInt32LE(0xffffffff, p);
            p += 4;
        } else {
            centralHeader.writeUInt32LE(entry.compressedSize >>> 0, p);
            p += 4;
            centralHeader.writeUInt32LE(entry.uncompressedSize >>> 0, p);
            p += 4;
        }
        centralHeader.writeUInt16LE(nameBuffer.length, p);
        p += 2;

        let centralExtra = Buffer.alloc(0);
        if (needsZip64) {
            // Only include the fields that actually overflowed, in the fixed order
            // uncompressed, compressed, offset.
            const parts: Buffer[] = [];
            if (useZip64Sizes) {
                const b = Buffer.alloc(8);
                writeUInt64LE(b, entry.uncompressedSize, 0);
                parts.push(b);
                const c = Buffer.alloc(8);
                writeUInt64LE(c, entry.compressedSize, 0);
                parts.push(c);
            }
            /* v8 ignore next 4 -- the size-only ZIP64 case (needsZip64Offset false) needs a >4 GiB entry; see the gated large-file test */
            if (needsZip64Offset) {
                const o = Buffer.alloc(8);
                writeUInt64LE(o, entry.localHeaderOffset, 0);
                parts.push(o);
            }
            const body = Buffer.concat(parts);
            const extra = Buffer.alloc(4 + body.length);
            extra.writeUInt16LE(0x0001, 0);
            extra.writeUInt16LE(body.length, 2);
            body.copy(extra, 4);
            centralExtra = extra;
        }
        if (aesExtra.length > 0) {
            centralExtra = Buffer.concat([centralExtra, aesExtra]);
        }

        centralHeader.writeUInt16LE(centralExtra.length, p);
        p += 2;
        centralHeader.writeUInt16LE(0, p);
        p += 2; // comment length
        centralHeader.writeUInt16LE(0, p);
        p += 2; // disk number start
        centralHeader.writeUInt16LE(0, p);
        p += 2; // internal attrs
        const extAttr = (entry.mode << 16) | (entry.isDirectory ? 0x10 : 0x00);
        centralHeader.writeUInt32LE(extAttr >>> 0, p);
        p += 4;
        if (needsZip64Offset) {
            centralHeader.writeUInt32LE(0xffffffff, p);
            p += 4;
        } else {
            centralHeader.writeUInt32LE(entry.localHeaderOffset >>> 0, p);
            p += 4;
        }

        const pieces = [centralHeader, nameBuffer];
        if (centralExtra.length > 0) {
            pieces.push(centralExtra);
        }
        return Buffer.concat(pieces);
    }

    /**
     * Write the ZIP archive to a writable stream.
     * Handles ZIP64 automatically when required.
     */
    public writeToStream(stream: NodeJS.WritableStream): Promise<void> {
        return new Promise((resolve, reject) => {
            stream.once('error', reject);

            try {
                const commentBuffer = this.comment ? Buffer.from(this.comment, 'utf8') : Buffer.alloc(0);
                if (commentBuffer.length > 0xffff) {
                    throw new Error(`ZIP comment too long: ${commentBuffer.length} bytes (max 65535)`);
                }

                // Streaming path: entries were already written to `this.out` as they
                // were added; here we only emit the central directory + EOCD using
                // the accumulated central records and running offset.
                if (this.out) {
                    this.finishStreamed(stream, commentBuffer, resolve);
                    return;
                }

                let offset = 0;
                const centralDirParts: Buffer[] = [];

                let useZip64 = this.forceZip64;

                // Write local file headers + data, build central directory entries in memory.
                for (const entry of this.entries) {
                    const nameBuffer = Buffer.from(entry.name, 'utf8');
                    if (nameBuffer.length > 0xffff) {
                        throw new Error(
                            `ZIP entry name too long: "${entry.name.slice(0, 40)}..." is ${nameBuffer.length} bytes (max 65535)`
                        );
                    }
                    // Set the "language encoding" flag (general purpose bit 11) whenever the
                    // UTF-8 encoded name differs from its byte-for-byte latin1 form, i.e. it
                    // contains non-ASCII characters. This tells readers the name is UTF-8.
                    const utf8Flag = Buffer.from(entry.name, 'latin1').equals(nameBuffer) ? 0x0000 : 0x0800;
                    // Bit 0 marks the entry encrypted (AES or legacy ZipCrypto).
                    const generalFlag = utf8Flag | (entry.encrypted ? ZIP_GP_FLAG_ENCRYPTED : 0);
                    // Only WinZip AES entries (method 99) carry the 0x9901 extra field;
                    // ZipCrypto entries keep their real method and no AES extra.
                    const aesExtra =
                        entry.compressionMethod === ZIP_AES_METHOD
                            ? buildAesExtraField(entry.actualCompressionMethod)
                            : Buffer.alloc(0);
                    const dosTime = dateToDosTime(entry.date, this.useLocalTime);
                    const dosDate = dateToDosDate(entry.date, this.useLocalTime);

                    const needsZip64Sizes =
                        entry.compressedSize >= 0xffffffff || entry.uncompressedSize >= 0xffffffff || this.forceZip64;
                    const needsZip64Offset = offset >= 0xffffffff || this.forceZip64;
                    const needsZip64Entry = needsZip64Sizes || needsZip64Offset;

                    if (needsZip64Entry) {
                        useZip64 = true;
                    }

                    // --- Local header extra field (ZIP64 if needed for sizes) ---
                    let localExtra = Buffer.alloc(0);
                    if (needsZip64Sizes) {
                        // ID(2) + size(2) + uncompressed(8) + compressed(8) = 20 bytes
                        const extra = Buffer.alloc(4 + 8 + 8);
                        let q = 0;
                        extra.writeUInt16LE(0x0001, q);
                        q += 2; // header ID
                        extra.writeUInt16LE(16, q);
                        q += 2; // data size
                        writeUInt64LE(extra, entry.uncompressedSize, q);
                        q += 8;
                        writeUInt64LE(extra, entry.compressedSize, q);
                        q += 8;
                        localExtra = extra;
                    }
                    if (aesExtra.length > 0) {
                        localExtra = Buffer.concat([localExtra, aesExtra]);
                    }

                    // --- Local file header ---
                    const localHeader = Buffer.alloc(30);
                    let p = 0;

                    // signature
                    localHeader.writeUInt32LE(0x04034b50, p);
                    p += 4;
                    // version needed to extract
                    localHeader.writeUInt16LE(useZip64 ? 45 : 20, p);
                    p += 2;
                    // general purpose bit flag
                    localHeader.writeUInt16LE(generalFlag, p);
                    p += 2;
                    // compression method
                    localHeader.writeUInt16LE(entry.compressionMethod, p);
                    p += 2;
                    // dos time/date
                    localHeader.writeUInt16LE(dosTime, p);
                    p += 2;
                    localHeader.writeUInt16LE(dosDate, p);
                    p += 2;
                    // crc32
                    localHeader.writeUInt32LE(entry.crc32 >>> 0, p);
                    p += 4;
                    // compressed size / uncompressed size (may be 0xffffffff if ZIP64)
                    if (needsZip64Sizes) {
                        localHeader.writeUInt32LE(0xffffffff, p);
                        p += 4;
                        localHeader.writeUInt32LE(0xffffffff, p);
                        p += 4;
                    } else {
                        localHeader.writeUInt32LE(entry.compressedSize >>> 0, p);
                        p += 4;
                        localHeader.writeUInt32LE(entry.uncompressedSize >>> 0, p);
                        p += 4;
                    }
                    // name length
                    localHeader.writeUInt16LE(nameBuffer.length, p);
                    p += 2;
                    // extra length
                    localHeader.writeUInt16LE(localExtra.length, p);
                    p += 2;

                    entry.localHeaderOffset = offset;

                    // Write local header + name + extra + data
                    stream.write(localHeader);
                    stream.write(nameBuffer);
                    if (localExtra.length > 0) {
                        stream.write(localExtra);
                    }
                    offset += localHeader.length + nameBuffer.length + localExtra.length;

                    if (entry.compressedData.length > 0) {
                        stream.write(entry.compressedData);
                        offset += entry.compressedData.length;
                    }

                    // --- Central directory header for this entry ---
                    const centralHeader = Buffer.alloc(46);
                    p = 0;

                    const centralNeedsZip64Sizes = needsZip64Sizes;
                    const centralNeedsZip64Offset = needsZip64Offset;
                    const centralNeedsZip64 = centralNeedsZip64Sizes || centralNeedsZip64Offset;

                    // central file header signature
                    centralHeader.writeUInt32LE(0x02014b50, p);
                    p += 4;
                    // version made by (Upper byte = 3 for Unix)
                    centralHeader.writeUInt16LE((3 << 8) | (useZip64 ? 45 : 20), p);
                    p += 2;
                    // version needed to extract
                    centralHeader.writeUInt16LE(useZip64 ? 45 : 20, p);
                    p += 2;
                    // general purpose bit flag
                    centralHeader.writeUInt16LE(generalFlag, p);
                    p += 2;
                    // compression method
                    centralHeader.writeUInt16LE(entry.compressionMethod, p);
                    p += 2;
                    // dos time/date
                    centralHeader.writeUInt16LE(dosTime, p);
                    p += 2;
                    centralHeader.writeUInt16LE(dosDate, p);
                    p += 2;
                    // crc32
                    centralHeader.writeUInt32LE(entry.crc32 >>> 0, p);
                    p += 4;

                    // sizes
                    if (centralNeedsZip64Sizes) {
                        centralHeader.writeUInt32LE(0xffffffff, p);
                        p += 4;
                        centralHeader.writeUInt32LE(0xffffffff, p);
                        p += 4;
                    } else {
                        centralHeader.writeUInt32LE(entry.compressedSize >>> 0, p);
                        p += 4;
                        centralHeader.writeUInt32LE(entry.uncompressedSize >>> 0, p);
                        p += 4;
                    }

                    // name length
                    centralHeader.writeUInt16LE(nameBuffer.length, p);
                    p += 2;

                    // We'll append ZIP64 extra if necessary.
                    let centralExtra = Buffer.alloc(0);
                    if (centralNeedsZip64) {
                        // ID(2) + size(2) + uncompressed(8) + compressed(8) + offset(8) = 30
                        const extraSize = 8 + 8 + 8;
                        const extra = Buffer.alloc(4 + extraSize);
                        let q = 0;
                        extra.writeUInt16LE(0x0001, q);
                        q += 2; // header ID
                        extra.writeUInt16LE(extraSize, q);
                        q += 2; // data size
                        writeUInt64LE(extra, entry.uncompressedSize, q);
                        q += 8;
                        writeUInt64LE(extra, entry.compressedSize, q);
                        q += 8;
                        writeUInt64LE(extra, entry.localHeaderOffset, q);
                        q += 8;
                        centralExtra = extra;
                    }
                    if (aesExtra.length > 0) {
                        centralExtra = Buffer.concat([centralExtra, aesExtra]);
                    }

                    // extra length
                    centralHeader.writeUInt16LE(centralExtra.length, p);
                    p += 2;
                    // comment length
                    centralHeader.writeUInt16LE(0, p);
                    p += 2;
                    // disk number start
                    centralHeader.writeUInt16LE(0, p);
                    p += 2;
                    // internal file attributes
                    centralHeader.writeUInt16LE(0, p);
                    p += 2;
                    // external file attributes
                    const extAttr = (entry.mode << 16) | (entry.isDirectory ? 0x10 : 0x00);
                    centralHeader.writeUInt32LE(extAttr >>> 0, p);
                    p += 4;
                    // relative offset of local header (may be 0xffffffff when ZIP64)
                    if (centralNeedsZip64Offset) {
                        centralHeader.writeUInt32LE(0xffffffff, p);
                        p += 4;
                    } else {
                        centralHeader.writeUInt32LE(entry.localHeaderOffset >>> 0, p);
                        p += 4;
                    }

                    centralDirParts.push(centralHeader, nameBuffer);
                    if (centralExtra.length > 0) {
                        centralDirParts.push(centralExtra);
                    }
                }

                this.writeCentralDirectory(
                    stream,
                    centralDirParts,
                    offset,
                    this.entries.length,
                    useZip64,
                    commentBuffer,
                    resolve
                );
                /* v8 ignore next 3 */
            } catch (err) {
                reject(err);
            }
        });
    }

    /**
     * Emit the central directory, optional ZIP64 EOCD record + locator, the
     * classic EOCD record, and the archive comment, then end the stream. Shared
     * by the buffered and streamed paths.
     */
    private writeCentralDirectory(
        stream: NodeJS.WritableStream,
        centralDirParts: Buffer[],
        offset: number,
        totalEntries: number,
        useZip64In: boolean,
        commentBuffer: Buffer,
        resolve: () => void
    ): void {
        let useZip64 = useZip64In;
        const startOfCentralDir = offset;
        const centralDirectoryBuffer = Buffer.concat(centralDirParts);
        const sizeOfCentralDir = centralDirectoryBuffer.length;

        // Overflow checks for ZIP64
        /* v8 ignore next 3 */
        if (startOfCentralDir >= 0xffffffff || sizeOfCentralDir >= 0xffffffff || totalEntries >= 0xffff) {
            useZip64 = true;
        }

        // Write central directory
        stream.write(centralDirectoryBuffer);
        const offsetAfterCentralDir = startOfCentralDir + sizeOfCentralDir;

        if (useZip64) {
            // --- ZIP64 End of Central Directory Record ---
            const zip64Eocd = Buffer.alloc(56);
            let pz = 0;
            // signature
            zip64Eocd.writeUInt32LE(0x06064b50, pz);
            pz += 4;
            // size of remaining record (size - 12). Here: 44.
            writeUInt64LE(zip64Eocd, 44, pz);
            pz += 8;
            // version made by / needed to extract
            zip64Eocd.writeUInt16LE(45, pz);
            pz += 2;
            zip64Eocd.writeUInt16LE(45, pz);
            pz += 2;
            // number of this disk
            zip64Eocd.writeUInt32LE(0, pz);
            pz += 4;
            // number of disk with start of central dir
            zip64Eocd.writeUInt32LE(0, pz);
            pz += 4;
            // total entries on this disk
            writeUInt64LE(zip64Eocd, totalEntries, pz);
            pz += 8;
            // total entries
            writeUInt64LE(zip64Eocd, totalEntries, pz);
            pz += 8;
            // size of central directory
            writeUInt64LE(zip64Eocd, sizeOfCentralDir, pz);
            pz += 8;
            // offset of start of central directory
            writeUInt64LE(zip64Eocd, startOfCentralDir, pz);
            pz += 8;

            stream.write(zip64Eocd);

            // --- ZIP64 End of Central Directory Locator ---
            const zip64Locator = Buffer.alloc(20);
            let pl = 0;
            // signature
            zip64Locator.writeUInt32LE(0x07064b50, pl);
            pl += 4;
            // number of disk with ZIP64 EOCD
            zip64Locator.writeUInt32LE(0, pl);
            pl += 4;
            // relative offset of ZIP64 EOCD record
            writeUInt64LE(zip64Locator, offsetAfterCentralDir, pl);
            pl += 8;
            // total number of disks
            zip64Locator.writeUInt32LE(1, pl);
            pl += 4;

            stream.write(zip64Locator);
        }

        // --- Classic End of Central Directory Record (always written) ---
        const eocd = Buffer.alloc(22);
        let p3 = 0;

        eocd.writeUInt32LE(0x06054b50, p3);
        p3 += 4; // signature
        eocd.writeUInt16LE(0, p3);
        p3 += 2; // disk number
        eocd.writeUInt16LE(0, p3);
        p3 += 2; // disk start
        eocd.writeUInt16LE(Math.min(totalEntries, 0xffff), p3);
        p3 += 2;
        eocd.writeUInt16LE(Math.min(totalEntries, 0xffff), p3);
        p3 += 2;
        eocd.writeUInt32LE(Math.min(sizeOfCentralDir, 0xffffffff), p3);
        p3 += 4;
        eocd.writeUInt32LE(Math.min(startOfCentralDir, 0xffffffff), p3);
        p3 += 4;
        eocd.writeUInt16LE(commentBuffer.length, p3);
        p3 += 2;

        stream.write(eocd);
        if (commentBuffer.length > 0) {
            stream.write(commentBuffer);
        }

        (stream as any).end?.(() => resolve());
    }

    /**
     * Finish a streamed archive: the central directory records and running offset
     * were built as entries were added, so only the central directory + EOCD
     * remain to be written.
     */
    private finishStreamed(stream: NodeJS.WritableStream, commentBuffer: Buffer, resolve: () => void): void {
        this.writeCentralDirectory(
            stream,
            this.streamedCentralParts,
            this.offset,
            this.streamedCentralParts.length,
            this.streamingUseZip64 || this.forceZip64,
            commentBuffer,
            resolve
        );
    }
}
