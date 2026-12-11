import fs from 'node:fs';
import { Buffer } from 'node:buffer';

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
const PNG_IEND_CHUNK = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82]);

const STRIPPED_METADATA_CHUNKS = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf']);
const TEXTUAL_CHUNKS = new Set(['tEXt', 'zTXt', 'iTXt']);

function isValidChunkName(name) {
    return /^[A-Za-z]{4}$/.test(name);
}

function peekKeywordLower(slice) {
    const nul = slice.indexOf(0);
    if (nul < 1 || nul > 79) return '';
    return slice.toString('latin1', 0, nul).toLowerCase();
}

/**
 * Strip tEXt/zTXt/iTXt/eXIf metadata chunks from an in-memory PNG buffer while
 * keeping all critical, color-profile, APNG animation, and pixel chunks intact.
 * Prevents @jsquash/png (Rust png-0.17.10) from panicking with `unwrap_throw`
 * when tools such as ComfyUI embed >1 MiB `workflow` tEXt chunks before IDAT.
 *
 * @param {Buffer} input
 * @returns {Buffer}
 */
export function stripPngTextChunks(input) {
    const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
    if (buffer.length < 16 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
        return buffer;
    }

    /** @type {Array<{ start: number, end: number }>} */
    const keepSpans = [{ start: 0, end: 8 }];
    let offset = 8;
    let strippedAny = false;
    let sawIend = false;

    while (offset + 8 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const name = buffer.toString('latin1', offset + 4, offset + 8);
        if (!isValidChunkName(name)) break;
        const chunkEnd = offset + 12 + length;
        if (chunkEnd > buffer.length) break;

        if (STRIPPED_METADATA_CHUNKS.has(name)) {
            strippedAny = true;
        } else {
            const prev = keepSpans[keepSpans.length - 1];
            if (prev && prev.end === offset) {
                prev.end = chunkEnd;
            } else {
                keepSpans.push({ start: offset, end: chunkEnd });
            }
        }

        offset = chunkEnd;
        if (name === 'IEND') {
            sawIend = true;
            if (offset < buffer.length) strippedAny = true;
            break;
        }
    }

    if (!sawIend || !strippedAny) {
        return buffer;
    }

    let totalBytes = 0;
    for (const span of keepSpans) {
        totalBytes += (span.end - span.start);
    }
    const out = Buffer.allocUnsafe(totalBytes);
    let writeOffset = 0;
    for (const span of keepSpans) {
        buffer.copy(out, writeOffset, span.start, span.end);
        writeOffset += (span.end - span.start);
    }
    return out;
}

/**
 * Read a PNG (or non-PNG image) from disk for pixel decoding without reading
 * multi-megabyte tEXt/zTXt/iTXt/eXIf character or ComfyUI workflow chunks.
 * For non-PNG files or malformed chunk streams, falls back to full readFile.
 *
 * @param {string} filePath
 * @returns {Promise<Buffer>}
 */
export async function readPixelOnlyPngFromFile(filePath) {
    const handle = await fs.promises.open(filePath, 'r');
    try {
        const stat = await handle.stat();
        const fileSize = stat.size;
        if (fileSize < 16) {
            return await handle.readFile();
        }

        const header = Buffer.allocUnsafe(8);
        const sigRead = await handle.read(header, 0, 8, 0);
        if (sigRead.bytesRead < 8 || !header.equals(PNG_SIGNATURE)) {
            return await handle.readFile();
        }

        /** @type {Array<{ start: number, end: number }>} */
        const keepSpans = [{ start: 0, end: 8 }];
        let offset = 8;
        let sawIdat = false;
        let sawIend = false;

        while (offset + 8 <= fileSize) {
            const { bytesRead } = await handle.read(header, 0, 8, offset);
            if (bytesRead < 8) break;
            const length = header.readUInt32BE(0);
            const name = header.toString('latin1', 4, 8);
            if (!isValidChunkName(name)) break;
            const chunkEnd = offset + 12 + length;
            if (chunkEnd > fileSize) break;

            if (name === 'IDAT') {
                sawIdat = true;
            }
            if (!STRIPPED_METADATA_CHUNKS.has(name)) {
                const prev = keepSpans[keepSpans.length - 1];
                if (prev && prev.end === offset) {
                    prev.end = chunkEnd;
                } else {
                    keepSpans.push({ start: offset, end: chunkEnd });
                }
            }

            offset = chunkEnd;
            if (name === 'IEND') {
                sawIend = true;
                break;
            }
        }

        if (!sawIend && !sawIdat) {
            return await handle.readFile();
        }

        const appendSyntheticIend = !sawIend && sawIdat;
        let totalBytes = 0;
        for (const span of keepSpans) {
            totalBytes += (span.end - span.start);
        }
        const out = Buffer.allocUnsafe(totalBytes + (appendSyntheticIend ? PNG_IEND_CHUNK.length : 0));
        let writeOffset = 0;
        for (const span of keepSpans) {
            const spanLen = span.end - span.start;
            let readSoFar = 0;
            while (readSoFar < spanLen) {
                const { bytesRead } = await handle.read(
                    out,
                    writeOffset + readSoFar,
                    spanLen - readSoFar,
                    span.start + readSoFar,
                );
                if (bytesRead === 0) break;
                readSoFar += bytesRead;
            }
            writeOffset += readSoFar;
        }
        if (appendSyntheticIend) {
            PNG_IEND_CHUNK.copy(out, writeOffset);
            writeOffset += PNG_IEND_CHUNK.length;
        }
        return writeOffset === out.length ? out : out.subarray(0, writeOffset);
    } finally {
        await handle.close();
    }
}

/**
 * Extract only `ccv3` / `chara` textual chunks from an in-memory PNG buffer
 * using zero-copy Buffer subarrays (no IDAT copies or full-file CRC scans).
 *
 * @param {Buffer | Uint8Array} image
 * @returns {{ hasAnyTextChunk: boolean, candidates: Array<{ name: string, keyword: string, data: Buffer }> }}
 */
export function extractCharacterTextChunksFromBuffer(image) {
    const buffer = Buffer.isBuffer(image)
        ? image
        : Buffer.from(image.buffer, image.byteOffset, image.byteLength);
    if (buffer.length < 16 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
        throw new Error('Not a PNG file.');
    }

    const candidates = [];
    let hasAnyTextChunk = false;
    let sawAnyChunk = false;
    let offset = 8;

    while (offset + 8 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const name = buffer.toString('latin1', offset + 4, offset + 8);
        if (!isValidChunkName(name)) break;
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd > buffer.length) break;
        sawAnyChunk = true;

        if (TEXTUAL_CHUNKS.has(name) && length > 0) {
            hasAnyTextChunk = true;
            const peekEnd = Math.min(dataEnd, dataStart + 16);
            const keyword = peekKeywordLower(buffer.subarray(dataStart, peekEnd));
            if (keyword === 'ccv3' || keyword === 'chara') {
                candidates.push({
                    name,
                    keyword,
                    data: buffer.subarray(dataStart, dataEnd),
                });
            }
        }

        if (name === 'IEND') break;
        offset = dataEnd + 4;
    }

    if (!sawAnyChunk) {
        throw new Error('No PNG chunks found.');
    }
    return { hasAnyTextChunk, candidates };
}

/**
 * Fast C++-backed tEXt chunk decoder (replaces png-chunk-text's O(N) JS
 * char-by-char `text += String.fromCharCode(code)` loop which took ~5,000ms
 * on a 20MB ccv3 chunk).
 *
 * @param {Buffer | Uint8Array} rawData
 * @returns {{ keyword: string, text: string } | null}
 */
export function decodePngTextChunkFast(rawData) {
    const buf = Buffer.isBuffer(rawData)
        ? rawData
        : Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength);
    const nul = buf.indexOf(0);
    if (nul < 1 || nul >= buf.length) return null;
    // Reject embedded NUL inside tEXt payload (matches PNG spec & png-chunk-text)
    if (buf.indexOf(0, nul + 1) !== -1) return null;
    return {
        keyword: buf.toString('latin1', 0, nul),
        text: buf.toString('latin1', nul + 1),
    };
}

/**
 * Scan a PNG file on disk by 8-byte chunk headers, skipping multi-MB IDAT
 * pixel blocks and unrelated metadata chunks (such as ComfyUI workflow JSON),
 * and lazily reading ONLY the winning `ccv3` (or fallback `chara`) chunk.
 *
 * @param {string} filePath
 * @param {(candidate: { name: string, keyword: string, data: Buffer }) => string | null} tryDecodeCandidate
 * @returns {Promise<string>}
 */
export async function readAndDecodeCharacterFromPngFile(filePath, tryDecodeCandidate) {
    const handle = await fs.promises.open(filePath, 'r');
    try {
        const stat = await handle.stat();
        const fileSize = stat.size;
        const header = Buffer.allocUnsafe(24);
        const sigRead = await handle.read(header, 0, 8, 0);
        if (fileSize < 16 || sigRead.bytesRead < 8 || !header.subarray(0, 8).equals(PNG_SIGNATURE)) {
            throw new Error('Not a PNG file.');
        }

        /** @type {Array<{ name: string, keyword: string, dataStart: number, length: number }>} */
        const descriptorList = [];
        let hasAnyTextChunk = false;
        let sawAnyChunk = false;
        let offset = 8;

        while (offset + 8 <= fileSize) {
            const { bytesRead } = await handle.read(header, 0, 24, offset);
            if (bytesRead < 8) break;
            const length = header.readUInt32BE(0);
            const name = header.toString('latin1', 4, 8);
            if (!isValidChunkName(name)) break;
            const dataStart = offset + 8;
            const dataEnd = dataStart + length;
            if (dataEnd > fileSize) break;
            sawAnyChunk = true;

            if (TEXTUAL_CHUNKS.has(name) && length > 0) {
                hasAnyTextChunk = true;
                const peekBytes = Math.min(length, Math.max(0, bytesRead - 8));
                const keyword = peekKeywordLower(header.subarray(8, 8 + peekBytes));
                if (keyword === 'ccv3' || keyword === 'chara') {
                    descriptorList.push({ name, keyword, dataStart, length });
                }
            }

            if (name === 'IEND') break;
            offset = dataEnd + 4;
        }

        if (!sawAnyChunk) {
            throw new Error('No PNG chunks found.');
        }
        if (!hasAnyTextChunk || descriptorList.length === 0) {
            console.error('PNG metadata does not contain any character data.');
            throw new Error('No PNG metadata.');
        }

        const ordered = [
            ...descriptorList.filter((d) => d.keyword === 'ccv3'),
            ...descriptorList.filter((d) => d.keyword === 'chara'),
        ];

        for (const desc of ordered) {
            const chunkBuf = Buffer.allocUnsafe(desc.length);
            let readSoFar = 0;
            while (readSoFar < desc.length) {
                const r = await handle.read(chunkBuf, readSoFar, desc.length - readSoFar, desc.dataStart + readSoFar);
                if (r.bytesRead === 0) break;
                readSoFar += r.bytesRead;
            }
            if (readSoFar !== desc.length) continue;
            const payload = tryDecodeCandidate({ name: desc.name, keyword: desc.keyword, data: chunkBuf });
            if (payload !== null) {
                return payload;
            }
        }

        console.error('PNG character metadata is present but could not be decoded as JSON.');
        throw new Error('Character metadata is corrupted.');
    } finally {
        await handle.close();
    }
}
