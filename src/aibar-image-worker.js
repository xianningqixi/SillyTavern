import './fetch-patch.js';

import fs from 'node:fs';
import path from 'node:path';
import { parentPort } from 'node:worker_threads';

import { ResizeStrategy } from '@jimp/plugin-resize';
import imageSize from 'image-size';
import { sync as writeFileAtomic } from 'write-file-atomic';

import { readPixelOnlyPngFromFile } from './aibar-png-chunks.js';
import { Jimp, JimpMime } from './jimp.js';

async function handleCoverJob(job) {
    const {
        sourcePath,
        destinationPath,
        width,
        height,
        quality,
        maxDimension = 8192,
        maxPixels = 25_000_000,
    } = job;

    const raw = await readPixelOnlyPngFromFile(sourcePath);
    const dims = imageSize(raw);
    if (
        !dims?.width
        || !dims?.height
        || dims.width > maxDimension
        || dims.height > maxDimension
        || (dims.width * dims.height) > maxPixels
    ) {
        throw new Error('Image dimensions exceed safe decoding limits');
    }

    const image = await Jimp.read(raw);
    image.cover({ w: width, h: height });
    const buffer = await image.getBuffer('image/webp', { quality });
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true, mode: 0o750 });
    writeFileAtomic(destinationPath, buffer, { mode: 0o640 });
    return { destinationPath, width: dims.width, height: dims.height };
}

async function handleThumbnailJob(job) {
    const {
        sourcePath,
        destinationPath,
        mode,
        width,
        height,
        pngFormat = false,
        quality = 95,
        maxDimension = 8192,
        maxPixels = 25_000_000,
    } = job;

    const fileBuffer = await readPixelOnlyPngFromFile(sourcePath);
    const dims = imageSize(fileBuffer);
    if (
        !dims?.width
        || !dims?.height
        || dims.width > maxDimension
        || dims.height > maxDimension
        || (dims.width * dims.height) > maxPixels
    ) {
        throw new Error('Image dimensions exceed safe decoding limits');
    }

    const image = await Jimp.read(fileBuffer);
    const originalWidth = image.bitmap.width;
    const originalHeight = image.bitmap.height;
    const aspectRatio = (originalHeight > 0) ? (originalWidth / originalHeight) : 1.0;

    if (mode === 'area') {
        const targetPixelArea = width * height;
        const thumbWidth = Math.max(1, Math.round(Math.sqrt(targetPixelArea * aspectRatio)));
        const thumbHeight = Math.max(1, Math.round(Math.sqrt(targetPixelArea / aspectRatio)));
        image.resize({ w: thumbWidth, h: thumbHeight, mode: ResizeStrategy.BILINEAR });
    } else {
        image.cover({ w: width, h: height });
    }

    const buffer = pngFormat
        ? await image.getBuffer(JimpMime.png)
        : await image.getBuffer(JimpMime.jpeg, { quality, jpegColorSpace: 'ycbcr' });

    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    writeFileAtomic(destinationPath, buffer);
    return { aspectRatio };
}

if (parentPort) {
    parentPort.on('message', async (message) => {
        const { id, action, payload } = message || {};
        try {
            let result;
            if (action === 'cover') {
                result = await handleCoverJob(payload);
            } else if (action === 'thumbnail') {
                result = await handleThumbnailJob(payload);
            } else {
                throw new Error(`Unknown image worker action: ${String(action)}`);
            }
            parentPort.postMessage({ id, ok: true, result });
        } catch (error) {
            parentPort.postMessage({
                id,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
                code: error && typeof error === 'object' ? error.code : undefined,
            });
        }
    });
}
