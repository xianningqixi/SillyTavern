import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import imageSize from 'image-size';
import { sync as writeFileAtomic } from 'write-file-atomic';
import { Jimp } from './jimp.js';

const MAX_COVER_DIMENSION = 8192;
const MAX_COVER_PIXELS = 25_000_000;

const jobs = new Map();
const queue = [];
let active = 0;

function hash(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

function drain() {
    while (active < 2 && queue.length) {
        const item = queue.shift();
        active += 1;
        Promise.resolve().then(item.task).then(item.resolve, item.reject).finally(() => {
            active -= 1;
            drain();
        });
    }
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
    const version = hash(JSON.stringify([file, stat.size, stat.mtimeMs, stat.ctimeMs]));
    const destination = path.resolve(directories.thumbnailsAvatar, 'aibar-covers-512-v1', `${version}.webp`);
    if (fs.existsSync(destination)) return destination;
    if (jobs.has(destination)) return jobs.get(destination);
    if (jobs.size >= 128) throw Object.assign(new Error('Cover queue is full'), { status: 503 });

    const job = new Promise((resolve, reject) => {
        queue.push({ resolve, reject, task: async () => {
            const raw = await fs.promises.readFile(source);
            const dims = imageSize(raw);
            if (!dims?.width || !dims?.height || dims.width > MAX_COVER_DIMENSION || dims.height > MAX_COVER_DIMENSION || (dims.width * dims.height) > MAX_COVER_PIXELS) {
                throw new Error('Character image dimensions exceed safe decoding limits');
            }
            const image = await Jimp.read(raw);
            image.cover({ w: 512, h: 512 });
            const buffer = await image.getBuffer('image/webp', { quality: 85 });
            fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o750 });
            writeFileAtomic(destination, buffer, { mode: 0o640 });
            return destination;
        } });
    }).finally(() => jobs.delete(destination));
    jobs.set(destination, job);
    drain();
    return job;
}
