import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import imageSize from 'image-size';
import { sync as writeFileAtomic } from 'write-file-atomic';
import { Jimp } from './jimp.js';
import { readPixelOnlyPngFromFile } from './aibar-png-chunks.js';

const MAX_COVER_DIMENSION = 8192;
const MAX_COVER_PIXELS = 25_000_000;
const COVER_DIR_NAME = 'aibar-covers-512-v1';
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_CACHE_MAX = 1024;

const jobs = new Map();
const failedCovers = new Map();
const queue = [];
let active = 0;

function hash(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

function filePrefixFor(file) {
    return hash(String(file || '')).slice(0, 20);
}

function recordNegativeFailure(key, message) {
    if (failedCovers.size >= NEGATIVE_CACHE_MAX) {
        const oldest = failedCovers.keys().next().value;
        if (oldest) failedCovers.delete(oldest);
    }
    failedCovers.set(key, { expiresAt: Date.now() + NEGATIVE_CACHE_TTL_MS, message });
}

function getNegativeFailure(key) {
    const entry = failedCovers.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
        failedCovers.delete(key);
        return null;
    }
    return entry;
}

function drain() {
    while (active < 4 && queue.length) {
        const item = queue.shift();
        active += 1;
        Promise.resolve().then(item.task).then(item.resolve, item.reject).finally(() => {
            active -= 1;
            drain();
        });
    }
}

function pruneSiblingCovers(coverDir, prefix, keepBasename = '') {
    if (!fs.existsSync(coverDir)) return;
    try {
        for (const entry of fs.readdirSync(coverDir)) {
            if (!entry.startsWith(`${prefix}-`) || !entry.endsWith('.webp')) continue;
            if (keepBasename && entry === keepBasename) continue;
            try {
                fs.unlinkSync(path.join(coverDir, entry));
            } catch {
                // Best-effort cleanup of stale cover revisions
            }
        }
    } catch {
        // Ignore directory scan races
    }
}

/**
 * Remove all cached 512x512 WebP covers for a character filename.
 * @param {import('./users.js').UserDirectoryList} directories
 * @param {string} file
 */
export function invalidateCharacterCovers(directories, file) {
    if (!directories?.thumbnailsAvatar || !file) return;
    const coverDir = path.resolve(directories.thumbnailsAvatar, COVER_DIR_NAME);
    pruneSiblingCovers(coverDir, filePrefixFor(file), '');
}

/**
 * Return a cached, metadata-free cover for an authenticated user's character.
 * Source file stats version the cache, including avatar edits and same-name replacements.
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string} file Validated character filename
 * @returns {Promise<string>} Absolute WebP path
 */
export async function ensureCharacterCover(directories, file) {
    if (!file || path.basename(file) !== file) throw new Error('Invalid character filename');
    const source = path.resolve(directories.characters, file);
    // Always check the source first: a deleted card must not remain accessible via its cache.
    const stat = fs.statSync(source);
    if (!stat.isFile()) throw Object.assign(new Error('Character not found'), { code: 'ENOENT' });
    const prefix = filePrefixFor(file);
    const version = hash(JSON.stringify([file, stat.size, stat.mtimeMs, stat.ctimeMs])).slice(0, 32);
    const coverDir = path.resolve(directories.thumbnailsAvatar, COVER_DIR_NAME);
    const basename = `${prefix}-${version}.webp`;
    const destination = path.resolve(coverDir, basename);
    // Backward compatibility with legacy hash-only cover filenames already on disk
    const legacyVersion = hash(JSON.stringify([file, stat.size, stat.mtimeMs, stat.ctimeMs]));
    const legacyDestination = path.resolve(coverDir, `${legacyVersion}.webp`);

    if (fs.existsSync(destination)) return destination;
    if (fs.existsSync(legacyDestination)) return legacyDestination;

    const neg = getNegativeFailure(destination);
    if (neg) {
        throw Object.assign(new Error(neg.message || 'Cover decode failed (cached)'), { status: 422 });
    }

    if (jobs.has(destination)) return jobs.get(destination);
    if (jobs.size >= 256) throw Object.assign(new Error('Cover queue is full'), { status: 503 });

    const job = new Promise((resolve, reject) => {
        queue.push({ resolve, reject, task: async () => {
            try {
                const raw = await readPixelOnlyPngFromFile(source);
                const dims = imageSize(raw);
                if (!dims?.width || !dims?.height || dims.width > MAX_COVER_DIMENSION || dims.height > MAX_COVER_DIMENSION || (dims.width * dims.height) > MAX_COVER_PIXELS) {
                    throw new Error('Character image dimensions exceed safe decoding limits');
                }
                const image = await Jimp.read(raw);
                image.cover({ w: 512, h: 512 });
                const buffer = await image.getBuffer('image/webp', { quality: 85 });
                fs.mkdirSync(coverDir, { recursive: true, mode: 0o750 });
                writeFileAtomic(destination, buffer, { mode: 0o640 });
                pruneSiblingCovers(coverDir, prefix, basename);
                failedCovers.delete(destination);
                return destination;
            } catch (error) {
                recordNegativeFailure(destination, error instanceof Error ? error.message : 'Cover decode failed');
                throw Object.assign(error instanceof Error ? error : new Error(String(error)), { status: 422 });
            }
        } });
    }).finally(() => jobs.delete(destination));
    jobs.set(destination, job);
    drain();
    return job;
}
