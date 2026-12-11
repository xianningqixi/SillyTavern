import zlib from 'node:zlib';
import { Buffer } from 'node:buffer';

import encode from './png/encode.js';
import extract from 'png-chunks-extract';
import PNGtext from 'png-chunk-text';
import {
    PNG_SIGNATURE,
    decodePngTextChunkFast,
    extractCharacterTextChunksFromBuffer,
    readAndDecodeCharacterFromPngFile,
} from './aibar-png-chunks.js';

/**
 * 容错的 PNG chunk 提取：不校验 CRC，忽略 IEND 之后的尾随数据。
 * 社区里大量角色卡被三方工具改写过（追加数据、CRC 未重算），
 * png-chunks-extract 的严格校验会把这些可读的卡直接判死。
 * @param {Buffer} image PNG image buffer
 * @returns {Array<{ name: string, data: Uint8Array }>} chunks
 */
function extractChunksTolerant(image) {
    const buffer = Buffer.isBuffer(image) ? image : Buffer.from(image);
    if (buffer.length < 16 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
        throw new Error('Not a PNG file.');
    }
    const chunks = [];
    let offset = 8;
    while (offset + 8 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const name = buffer.toString('latin1', offset + 4, offset + 8);
        if (!/^[A-Za-z]{4}$/.test(name)) break;
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd > buffer.length) break;
        chunks.push({ name, data: new Uint8Array(buffer.subarray(dataStart, dataEnd)) });
        if (name === 'IEND') break;
        // 4 字节 CRC 直接跳过，不校验
        offset = dataEnd + 4;
    }
    if (!chunks.length) throw new Error('No PNG chunks found.');
    return chunks;
}

/**
 * @param {Buffer} image PNG image buffer
 * @returns {Array<{ name: string, data: Uint8Array }>} chunks
 */
function extractChunks(image) {
    const view = Buffer.isBuffer(image)
        ? new Uint8Array(image.buffer, image.byteOffset, image.byteLength)
        : new Uint8Array(image);
    try {
        return extract(view);
    } catch (error) {
        console.warn('Strict PNG chunk extraction failed, retrying tolerantly:', error instanceof Error ? error.message : error);
        return extractChunksTolerant(image);
    }
}

/**
 * 解出 zTXt chunk：keyword \0 compressionMethod(1B) + deflate 压缩文本。
 * @param {Uint8Array} data chunk data
 * @returns {{ keyword: string, text: string } | null}
 */
const MAX_PNG_TEXT_INFLATE_BYTES = 32 * 1024 * 1024;

function decodeZtxtChunk(data) {
    const buffer = Buffer.from(data);
    const separator = buffer.indexOf(0);
    if (separator < 1 || separator + 2 > buffer.length) return null;
    try {
        const keyword = buffer.toString('latin1', 0, separator);
        const text = zlib.inflateSync(buffer.subarray(separator + 2), { maxOutputLength: MAX_PNG_TEXT_INFLATE_BYTES }).toString('latin1');
        return { keyword, text };
    } catch {
        return null;
    }
}

/**
 * 解出 iTXt chunk：keyword \0 compFlag(1B) compMethod(1B) langTag \0 translatedKeyword \0 text。
 * @param {Uint8Array} data chunk data
 * @returns {{ keyword: string, text: string } | null}
 */
function decodeItxtChunk(data) {
    const buffer = Buffer.from(data);
    const keywordEnd = buffer.indexOf(0);
    if (keywordEnd < 1 || keywordEnd + 3 > buffer.length) return null;
    const compressed = buffer[keywordEnd + 1] === 1;
    const langEnd = buffer.indexOf(0, keywordEnd + 3);
    if (langEnd < 0) return null;
    const translatedEnd = buffer.indexOf(0, langEnd + 1);
    if (translatedEnd < 0) return null;
    try {
        const keyword = buffer.toString('latin1', 0, keywordEnd);
        const payload = buffer.subarray(translatedEnd + 1);
        const text = compressed
            ? zlib.inflateSync(payload, { maxOutputLength: MAX_PNG_TEXT_INFLATE_BYTES }).toString('utf8')
            : payload.toString('utf8');
        return { keyword, text };
    } catch {
        return null;
    }
}

/**
 * @param {{ keyword: string, text: string }} chunk textual chunk
 * @returns {string | null} decoded character JSON, or null when not decodable/parseable
 */
function decodeCharacterPayload(chunk) {
    // 规范是 base64(JSON)，但个别工具直接写明文 JSON；使用 Node C++ SIMD base64 直解，避免在 20MB 字符串上跑全量正则拷贝
    const rawText = String(chunk.text || '');
    const firstNonSpace = rawText.search(/\S/);
    if (firstNonSpace === -1) return null;
    if (rawText.charCodeAt(firstNonSpace) === 0x7B /* '{' */) {
        try {
            JSON.parse(rawText);
            return rawText;
        } catch {
            // 继续尝试 base64 解码
        }
    }
    try {
        const decoded = Buffer.from(rawText, 'base64').toString('utf8');
        JSON.parse(decoded);
        return decoded;
    } catch {
        // 回退尝试去空白 base64 或原始文本
    }
    try {
        const decoded = Buffer.from(rawText.replace(/\s+/g, ''), 'base64').toString('utf8');
        JSON.parse(decoded);
        return decoded;
    } catch {
        return null;
    }
}

function decodeSingleTextChunk(chunk) {
    if (chunk.name === 'tEXt') {
        return decodePngTextChunkFast(chunk.data);
    }
    if (chunk.name === 'zTXt') {
        return decodeZtxtChunk(chunk.data);
    }
    if (chunk.name === 'iTXt') {
        return decodeItxtChunk(chunk.data);
    }
    return null;
}

function tryDecodeRawCandidate(rawChunk) {
    const decodedChunk = decodeSingleTextChunk(rawChunk);
    if (!decodedChunk) return null;
    return decodeCharacterPayload(decodedChunk);
}

function resolveCharacterFromScannedChunks({ hasAnyTextChunk, candidates }) {
    if (!hasAnyTextChunk || candidates.length === 0) {
        console.error('PNG metadata does not contain any character data.');
        throw new Error('No PNG metadata.');
    }

    // ccv3 优先；惰性解码，命中有效 ccv3 时不再重复解码数 MB 的 chara 副本
    const ordered = [
        ...candidates.filter((chunk) => chunk.keyword === 'ccv3'),
        ...candidates.filter((chunk) => chunk.keyword === 'chara'),
    ];

    for (const rawChunk of ordered) {
        const payload = tryDecodeRawCandidate(rawChunk);
        if (payload !== null) return payload;
    }

    console.error('PNG character metadata is present but could not be decoded as JSON.');
    throw new Error('Character metadata is corrupted.');
}

/**
 * Writes Character metadata to a PNG image buffer.
 * Writes only 'chara', 'ccv3' is not supported and removed not to create a mismatch.
 * @param {Buffer} image PNG image buffer
 * @param {string} data Character data to write
 * @returns {Buffer} PNG image buffer with metadata
 */
function isCharacterTextChunk(chunk) {
    if (chunk.name !== 'tEXt' && chunk.name !== 'zTXt' && chunk.name !== 'iTXt') {
        return false;
    }
    const raw = Buffer.isBuffer(chunk.data)
        ? chunk.data
        : Buffer.from(chunk.data.buffer, chunk.data.byteOffset, chunk.data.byteLength);
    const nul = raw.indexOf(0);
    if (nul < 1 || nul > 79) return false;
    const keyword = raw.toString('latin1', 0, nul).toLowerCase();
    return keyword === 'chara' || keyword === 'ccv3';
}

export const write = (image, data) => {
    const chunks = extractChunks(image).filter(chunk => !isCharacterTextChunk(chunk));

    let insertAt = chunks.findIndex(chunk => chunk.name === 'IEND');
    if (insertAt < 0) insertAt = chunks.length;

    // Add new v2 chunk before the IEND chunk
    const base64EncodedData = Buffer.from(data, 'utf8').toString('base64');
    chunks.splice(insertAt++, 0, PNGtext.encode('chara', base64EncodedData));

    // Try adding v3 chunk before the IEND chunk
    try {
        //change v2 format to v3
        const v3Data = JSON.parse(data);
        v3Data.spec = 'chara_card_v3';
        v3Data.spec_version = '3.0';

        const base64EncodedV3 = Buffer.from(JSON.stringify(v3Data), 'utf8').toString('base64');
        chunks.splice(insertAt, 0, PNGtext.encode('ccv3', base64EncodedV3));
    } catch (error) {
        // Ignore errors when adding v3 chunk
    }

    const newBuffer = Buffer.from(encode(chunks));
    return newBuffer;
};

/**
 * Reads Character metadata from a PNG image buffer.
 * Supports V2 (chara) and V3 (ccv3) in tEXt, zTXt and iTXt chunks; tolerates
 * broken CRCs and trailing data. ccv3 takes precedence, but falls back to
 * chara when the ccv3 payload is not valid JSON.
 * @param {Buffer} image PNG image buffer
 * @returns {string} Character data
 */
export const read = (image) => {
    const scanned = extractCharacterTextChunksFromBuffer(image);
    return resolveCharacterFromScannedChunks(scanned);
};

/**
 * Parses a card image and returns the character metadata.
 * @param {string} cardUrl Path to the card image
 * @param {string} format File format
 * @returns {Promise<string>} Character data
 */
export const parse = async (cardUrl, format) => {
    let fileFormat = format === undefined ? 'png' : format;

    switch (fileFormat) {
        case 'png': {
            return await readAndDecodeCharacterFromPngFile(cardUrl, tryDecodeRawCandidate);
        }
    }

    throw new Error('Unsupported format');
};

