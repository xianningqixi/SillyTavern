import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { runSharedImageJob } from './aibar-image-pool.js';

const MAX_COVER_DIMENSION = 8192;
const MAX_COVER_PIXELS = 25_000_000;
const COVER_DIR_NAME = 'aibar-covers-512-v1';
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_CACHE_MAX = 1024;

const failedCovers = new Map();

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

function resolveAbortSignal(signalOrOptions) {
    if (!signalOrOptions || typeof signalOrOptions !== 'object') return undefined;
    if ('aborted' in signalOrOptions) return signalOrOptions;
    if (signalOrOptions.signal && typeof signalOrOptions.signal === 'object' && 'aborted' in signalOrOptions.signal) {
        return signalOrOptions.signal;
    }
    return undefined;
}

/**
 * Fast synchronous check for whether a character already has a valid cached WebP cover on disk.
 * @param {import('./users.js').UserDirectoryList} directories
 * @param {string} file
 * @returns {boolean}
 */
export function hasCachedCharacterCover(directories, file) {
    if (!directories?.characters || !directories?.thumbnailsAvatar || !file || path.basename(file) !== file) {
        return false;
    }
    try {
        const source = path.resolve(directories.characters, file);
        const stat = fs.statSync(source);
        if (!stat.isFile()) return false;
        const prefix = filePrefixFor(file);
        const version = hash(JSON.stringify([file, stat.size, stat.mtimeMs, stat.ctimeMs])).slice(0, 32);
        const coverDir = path.resolve(directories.thumbnailsAvatar, COVER_DIR_NAME);
        if (fs.existsSync(path.resolve(coverDir, `${prefix}-${version}.webp`))) return true;
        const legacyVersion = hash(JSON.stringify([file, stat.size, stat.mtimeMs, stat.ctimeMs]));
        return fs.existsSync(path.resolve(coverDir, `${legacyVersion}.webp`));
    } catch {
        return false;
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
 * Heavy PNG/WebP decoding and resizing execute inside the background worker_threads
 * pool so the Express event loop never blocks, and disconnected HTTP clients cancel
 * queued jobs before consuming CPU.
 *
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string} file Validated character filename
 * @param {AbortSignal | { signal?: AbortSignal } | string} [signalOrOptions] Optional abort signal
 * @returns {Promise<string>} Absolute WebP path
 */
export async function ensureCharacterCover(directories, file, signalOrOptions) {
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

    const signal = resolveAbortSignal(signalOrOptions);
    try {
        await runSharedImageJob(
            `cover:${destination}`,
            'cover',
            {
                sourcePath: source,
                destinationPath: destination,
                width: 512,
                height: 512,
                quality: 85,
                maxDimension: MAX_COVER_DIMENSION,
                maxPixels: MAX_COVER_PIXELS,
            },
            signal,
        );
        pruneSiblingCovers(coverDir, prefix, basename);
        failedCovers.delete(destination);
        return destination;
    } catch (error) {
        if (error?.name === 'AbortError' || error?.status === 503) {
            throw error;
        }
        recordNegativeFailure(destination, error instanceof Error ? error.message : 'Cover decode failed');
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { status: 422 });
    }
}
