import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import sanitize from 'sanitize-filename';
import { imageSize as sizeOf } from 'image-size';

import { getConfigValue, invalidateFirefoxCache } from '../util.js';
import { getThumbnailResolution, isAnimatedWebP, isAnimatedApng, thumbnailDimensions as dimensions } from './image-metadata.js';
import { ensureCharacterCover, invalidateCharacterCovers } from '../aibar-character-covers.js';
import { createHttpDisconnectSignal, runSharedImageJob } from '../aibar-image-pool.js';
import { readPixelOnlyPngFromFile } from '../aibar-png-chunks.js';

export const publicRouter = express.Router();
export const apiRouter = express.Router();

export const SKIPPED_EXTENSIONS = new Set(['.apng', '.mp4', '.webm', '.avi', '.mkv', '.flv', '.gif']);
export const ALLOWED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.apng']);

const thumbnailsEnabled = !!getConfigValue('thumbnails.enabled', true, 'boolean');
const quality = Math.min(100, Math.max(1, parseInt(getConfigValue('thumbnails.quality', 95, 'number'))));
const pngFormat = String(getConfigValue('thumbnails.format', 'jpg')).toLowerCase().trim() === 'png';

/**
 * @typedef {'bg' | 'avatar' | 'persona'} ThumbnailType
 */


/**
 * Gets a path to thumbnail folder based on the type.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {ThumbnailType} type Thumbnail type
 * @returns {string} Path to the thumbnails folder
 */
function getThumbnailFolder(directories, type) {
    let thumbnailFolder;

    switch (type) {
        case 'bg':
            thumbnailFolder = directories.thumbnailsBg;
            break;
        case 'avatar':
            thumbnailFolder = directories.thumbnailsAvatar;
            break;
        case 'persona':
            thumbnailFolder = directories.thumbnailsPersona;
            break;
    }

    return thumbnailFolder;
}

/**
 * Gets a path to the original images folder based on the type.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {ThumbnailType} type Thumbnail type
 * @returns {string} Path to the original images folder
 */
function getOriginalFolder(directories, type) {
    let originalFolder;

    switch (type) {
        case 'bg':
            originalFolder = directories.backgrounds;
            break;
        case 'avatar':
            originalFolder = directories.characters;
            break;
        case 'persona':
            originalFolder = directories.avatars;
            break;
    }

    return originalFolder;
}

/**
 * Removes the generated thumbnail from the disk.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {ThumbnailType} type Type of the thumbnail
 * @param {string} file Name of the file
 */
export function invalidateThumbnail(directories, type, file) {
    const folder = getThumbnailFolder(directories, type);
    if (folder === undefined) throw new Error('Invalid thumbnail type');

    const safeFile = sanitize(file);
    const pathToThumbnail = path.join(folder, safeFile);

    if (fs.existsSync(pathToThumbnail)) {
        fs.unlinkSync(pathToThumbnail);
    }
    if (type === 'avatar') {
        invalidateCharacterCovers(directories, safeFile);
    }
}

/**
 * Generates or retrieves a thumbnail for a given file.
 * @param {import('../users.js').UserDirectoryList} directories - User's directory configuration.
 * @param {ThumbnailType} type - Type of thumbnail ('bg', 'avatar', 'persona').
 * @param {string} file - The filename of the image.
 * @param {boolean} [forceGenerate=false] - Whether to force generation even if a thumbnail exists.
 * @param {boolean|null} [isKnownAnimated=null] - If true, skips generation. If false, assumes static. If null, checks.
 * @returns {Promise<{path: string|null, aspectRatio: number|null, resolution: number|null}>} Path to thumbnail, its aspect ratio, and resolution.
 */
export async function generateThumbnail(directories, type, file, forceGenerate = false, isKnownAnimated = null, signal = undefined) {
    // If the caller has already determined the file is animated, skip processing.
    if (isKnownAnimated) {
        return { path: null, aspectRatio: null, resolution: null };
    }

    const thumbnailFolder = getThumbnailFolder(directories, type);
    const originalFolder = getOriginalFolder(directories, type);
    if (thumbnailFolder === undefined || originalFolder === undefined) throw new Error('Invalid thumbnail type');
    const pathToCachedFile = path.join(thumbnailFolder, file);

    try {
        const pathToOriginalFile = path.join(originalFolder, file);

        // Check if thumbnail already exists and return it if not forcing regeneration
        if (!forceGenerate && fs.existsSync(pathToCachedFile)) {
            try {
                // Check if original image was updated after thumbnail creation
                const originalFileExists = fs.existsSync(pathToOriginalFile);
                if (originalFileExists) {
                    const originalStat = fs.statSync(pathToOriginalFile);
                    const cachedStat = fs.statSync(pathToCachedFile);

                    if (originalStat.mtimeMs > cachedStat.ctimeMs) {
                        // Original file changed, regenerate thumbnail
                        forceGenerate = true;
                    }
                }

                if (!forceGenerate) {
                    const buffer = fs.readFileSync(pathToCachedFile);
                    const fileDimensions = sizeOf(buffer);
                    const ratio = (fileDimensions.height > 0) ? (fileDimensions.width / fileDimensions.height) : 1.0;
                    // When a thumbnail exists, return the current resolution from config so the JSON can be updated.
                    const resolution = getThumbnailResolution(type);
                    return { path: pathToCachedFile, aspectRatio: ratio, resolution };
                }
            } catch (e) {
                forceGenerate = true;
            }
        }
        if (!fs.existsSync(pathToOriginalFile)) {
            console.error(`[generateThumbnail] Cannot generate thumbnail, original file not found: ${pathToOriginalFile}`);
            return { path: null, aspectRatio: null, resolution: null };
        }

        const fileExtension = path.extname(file).toLowerCase();
        if (SKIPPED_EXTENSIONS.has(fileExtension)) {
            return { path: null, aspectRatio: null, resolution: null };
        }

        // For WebP files, we must check if they are animated, as Jimp cannot process them.
        // If isKnownAnimated is false, we assume the caller knows it is static and skip this check.
        if (fileExtension === '.webp') {
            const preloadedBuffer = await fs.promises.readFile(pathToOriginalFile);
            if (isKnownAnimated !== false && isAnimatedWebP(preloadedBuffer)) {
                return { path: null, aspectRatio: null, resolution: null };
            }
        }

        // For PNG files, strip large metadata chunks to quickly check APNG before offloading decode/resize to worker_threads.
        if (fileExtension === '.png' && isKnownAnimated !== false) {
            const preloadedBuffer = await readPixelOnlyPngFromFile(pathToOriginalFile);
            if (isAnimatedApng(preloadedBuffer)) {
                return { path: null, aspectRatio: null, resolution: null };
            }
        }

        // Process the image inside the background worker pool so Express never blocks on WASM/Jimp.
        const result = await processSingleImage(file, originalFolder, thumbnailFolder, type, signal);
        if (result.aborted) {
            return { path: null, aspectRatio: null, resolution: null, aborted: true };
        }
        if (result.success) {
            return { path: pathToCachedFile, aspectRatio: result.aspectRatio ?? null, resolution: result.resolution ?? null };
        } else {
            console.error(`[generateThumbnail] Failed to process image ${file}:`, result.error);
            return { path: null, aspectRatio: null, resolution: null };
        }
    } catch (error) {
        if (error?.name === 'AbortError') {
            return { path: null, aspectRatio: null, resolution: null, aborted: true };
        }
        console.error(`[generateThumbnail] Unexpected error processing ${file}:`, error);
        return { path: null, aspectRatio: null, resolution: null };
    }
}

/**
 * Processes a single image to generate its thumbnail inside the worker_threads pool.
 * @param {string} file - The filename of the image.
 * @param {string} originalFolder - Path to the original image folder.
 * @param {string} thumbnailFolder - Path to the thumbnail output folder.
 * @param {ThumbnailType} type - The type of thumbnail to generate.
 * @param {AbortSignal} [signal] - Optional HTTP client disconnect signal.
 * @returns {Promise<{success: boolean, aborted?: boolean, filename?: string, error?: string, aspectRatio?: number, resolution?: number}>} Result of the processing.
 */
async function processSingleImage(file, originalFolder, thumbnailFolder, type, signal = undefined) {
    const pathToOriginalFile = path.join(originalFolder, file);
    const pathToCachedFile = path.join(thumbnailFolder, file);

    try {
        const [configWidth, configHeight] = dimensions[type];
        const thumbnailResolution = getThumbnailResolution(type);
        const workerResult = await runSharedImageJob(
            `thumb:${pathToCachedFile}`,
            'thumbnail',
            {
                sourcePath: pathToOriginalFile,
                destinationPath: pathToCachedFile,
                mode: type === 'bg' ? 'area' : 'cover',
                width: configWidth,
                height: configHeight,
                pngFormat,
                quality,
            },
            signal,
        );
        return { success: true, aspectRatio: workerResult?.aspectRatio ?? 1.0, resolution: thumbnailResolution };
    } catch (error) {
        if (error?.name === 'AbortError') {
            return { success: false, aborted: true, filename: file };
        }
        console.warn(`[Thumbnails] Failed to process image ${file}:`, error);
        return { success: false, filename: file, error: error instanceof Error ? error.message : String(error) };
    }
}

/**
 * Public endpoint for serving thumbnails.
 * @param {express.Request} request - The Express request object.
 * @param {express.Response} response - The Express response object.
 */
publicRouter.get('/', async function (request, response) {
    try {
        const { file: rawFile, type, animated } = request.query;
        if (typeof rawFile !== 'string' || typeof type !== 'string') return response.sendStatus(400);
        if (!(type === 'bg' || type === 'avatar' || type === 'persona')) {
            return response.sendStatus(400);
        }

        const file = sanitize(rawFile);
        if (file !== rawFile) return response.sendStatus(403);

        const disconnectSignal = createHttpDisconnectSignal(request, response);

        // AIBAR cards need a cover-sized preview; keep the original tiny avatar path for chat UI.
        if (type === 'avatar' && request.query.size === 'cover') {
            try {
                const cover = await ensureCharacterCover(request.user.directories, file, disconnectSignal);
                if (response.writableEnded || response.destroyed) return;
                response.setHeader('Content-Type', 'image/webp');
                // Same URL can refer to a newly edited card or a different logged-in account;
                // versioned URLs (?v=...) can safely live in the private browser cache.
                response.setHeader(
                    'Cache-Control',
                    request.query?.v
                        ? 'private, max-age=86400, stale-while-revalidate=604800'
                        : 'private, no-cache',
                );
                response.setHeader('Vary', 'Cookie');
                return response.sendFile(cover);
            } catch (error) {
                if (error?.name === 'AbortError' || response.writableEnded || response.destroyed) return;
                if (error.code === 'ENOENT') return response.sendStatus(404);
                if (error.status === 503) return response.sendStatus(503);
                // Never fall back to the multi-megabyte PNG containing the full card payload; cache 500 briefly + server negative-cache to prevent retry storms.
                response.setHeader('Cache-Control', 'private, max-age=60');
                return response.sendStatus(500);
            }
        }

        const serveOriginal = () => {
            const folder = getOriginalFolder(request.user.directories, type);
            const pathToOriginalFile = path.resolve(path.join(folder, file));
            if (!fs.existsSync(pathToOriginalFile)) return response.sendStatus(404);
            // 私人缩略图依赖会话 Cookie 区分用户目录，严禁共享 CDN/代理公共缓存。
            response.setHeader('Cache-Control', 'private, max-age=86400');
            response.setHeader('Vary', 'Cookie');
            invalidateFirefoxCache(pathToOriginalFile, request, response);
            return response.sendFile(pathToOriginalFile);
        };

        if (!thumbnailsEnabled) {
            return serveOriginal();
        }

        const animatedEnabled = animated === 'true';
        const fileExtension = path.extname(file).toLowerCase();
        const isAnimatedFormat = SKIPPED_EXTENSIONS.has(fileExtension);

        // Serve original for animated formats or GIFs
        if (animatedEnabled && isAnimatedFormat) {
            return serveOriginal();
        }

        if (fileExtension === '.gif') {
            return serveOriginal();
        }

        const thumbnailFolder = getThumbnailFolder(request.user.directories, type);
        const pathToCachedFile = path.join(thumbnailFolder, file);

        // Try to generate thumbnail if it doesn't exist
        if (!fs.existsSync(pathToCachedFile)) {
            const thumbResult = await generateThumbnail(request.user.directories, type, file, false, null, disconnectSignal);
            if (thumbResult.aborted || response.writableEnded || response.destroyed) return;
            // If generation failed (path is null), only serve original if it is an animated image or small asset (never multi-MB character PNGs!)
            if (!thumbResult.path) {
                const origFolder = getOriginalFolder(request.user.directories, type);
                const origPath = path.resolve(path.join(origFolder, file));
                if (!fs.existsSync(origPath)) return response.sendStatus(404);
                try {
                    const origBuf = fileExtension === '.png' || fileExtension === '.webp'
                        ? await readPixelOnlyPngFromFile(origPath)
                        : null;
                    const animatedFallback = (fileExtension === '.png' && origBuf && isAnimatedApng(origBuf))
                        || (fileExtension === '.webp' && origBuf && isAnimatedWebP(origBuf));
                    const stat = fs.statSync(origPath);
                    if (!animatedFallback && type === 'avatar' && stat.size > 512 * 1024) {
                        response.setHeader('Cache-Control', 'private, max-age=60');
                        return response.sendStatus(422);
                    }
                } catch {
                    response.setHeader('Cache-Control', 'private, max-age=60');
                    return response.sendStatus(422);
                }
                return serveOriginal();
            }
        }

        if (fs.existsSync(pathToCachedFile)) {
            // 私人缩略图依赖会话 Cookie 区分用户目录，严禁共享 CDN/代理公共缓存。
            response.setHeader('Cache-Control', 'private, max-age=86400');
            response.setHeader('Vary', 'Cookie');
            invalidateFirefoxCache(pathToCachedFile, request, response);
            return response.sendFile(file, { root: thumbnailFolder, dotfiles: 'allow' });
        }

        // Send a 404 so the frontend can display a placeholder
        return response.sendStatus(404);
    } catch (error) {
        console.error('Failed getting thumbnail', error);
        return response.sendStatus(500);
    }
});

export const router = express.Router();
router.use(publicRouter);
router.use(apiRouter);
