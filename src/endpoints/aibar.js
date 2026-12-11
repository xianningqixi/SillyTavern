import fs from 'node:fs';
import path from 'node:path';
import crypto, { randomUUID } from 'node:crypto';

import express from 'express';
import fetch from 'node-fetch';
import sanitize from 'sanitize-filename';
import { sync as writeFileSyncAtomic } from 'write-file-atomic';
import { invalidateCharacterCovers } from '../aibar-character-covers.js';
import { getCommunityDb } from '../aibar-community-db.js';
import { readSettingsFile } from '../aibar-settings.js';

import { publicError, publicErrorStatus } from '../aibar-errors.js';
import { createUserRateLimiter } from '../aibar-rate-limit.js';
import { SETTINGS_FILE } from '../constants.js';
import { requireAdminMiddleware } from '../users.js';
import {
    compareDuplicateCardPriority,
    isValidCharacterAvatarName,
    router as aibarLibraryRouter,
} from './aibar-library.js';
import {
    diskCache,
    evictCharacterCachesForFile,
    invalidateChatSizeCache,
    scanCharacterList,
} from './characters.js';
import { getChatInfo } from './chats.js';
import { triggerAutoSave } from './settings.js';
import { invalidateThumbnail } from './thumbnails.js';
import { withUserLock } from '../aibar-user-locks.js';

export const router = express.Router();
router.use(aibarLibraryRouter);

const DISCORD_ATTACHMENT_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const DISCORD_ATTACHMENT_PATH = /^\/attachments\/\d{17,20}\/\d{17,20}\/[^/]+\.(?:png|json|ya?ml|charx|byaf)$/i;
const DISCORD_ATTACHMENT_MAX_BYTES = 64 * 1024 * 1024;
const DISCORD_ATTACHMENT_TIMEOUT_MS = 15_000;
const DISCORD_ATTACHMENT_MAX_REDIRECTS = 3;
const SAVED_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const STORY_ID_MAX_LENGTH = 200;
const STORY_TITLE_MAX_LENGTH = 200;
const STORY_TEXT_MAX_LENGTH = 20_000;
const STORY_MESSAGE_MAX_LENGTH = 50_000;
const STORY_TIMESTAMP_MAX_LENGTH = 64;
const STORY_LIST_MAX_ITEMS = 50;
const STORY_TAG_MAX_LENGTH = 100;
// 列表接口最多返回最近的 500 个故事（与每账号故事上限一致），超长封面在列表中省略，避免响应体无限膨胀。
const STORY_LIST_MAX_STORIES = 500;
const STORY_LIST_COVER_IMAGE_MAX_LENGTH = 65_536;
export const USER_STORY_MAX_COUNT = 500;
const USER_IMAGE_MAX_COUNT = 1000;
// Community MOD ids can reach ~170 characters (source id + import suffix), so keep references intact.
const STORY_REFERENCE_MAX_LENGTH = 200;
// A data URL cover cannot be larger than the saved image budget: base64 overhead + a short "data:...;base64," prefix.
const STORY_COVER_IMAGE_MAX_LENGTH = Math.ceil(SAVED_IMAGE_MAX_BYTES / 3) * 4 + 64;

export class DiscordImportFetchError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

class AibarImageError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

export function validateDiscordAttachmentUrl(value) {
    let url;
    try {
        url = new URL(String(value || '').trim());
    } catch {
        throw new DiscordImportFetchError('Invalid Discord attachment URL');
    }

    if (
        url.protocol !== 'https:'
        || url.port
        || url.username
        || url.password
        || !DISCORD_ATTACHMENT_HOSTS.has(url.hostname.toLowerCase())
        || !DISCORD_ATTACHMENT_PATH.test(url.pathname)
    ) {
        throw new DiscordImportFetchError('Only supported Discord CDN attachments can be fetched');
    }
    return url;
}

// node-fetch follows the configured HTTP(S) global agent; native fetch bypasses ST's request proxy.
export async function fetchDiscordAttachment(value, fetchImpl = fetch) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DISCORD_ATTACHMENT_TIMEOUT_MS);
    let upstream;

    try {
        let url = validateDiscordAttachmentUrl(value);

        for (let redirects = 0; redirects <= DISCORD_ATTACHMENT_MAX_REDIRECTS; redirects += 1) {
            upstream = await fetchImpl(url, {
                redirect: 'manual',
                signal: controller.signal,
                headers: { Accept: 'application/octet-stream,image/png,application/json,text/yaml' },
            });

            if (![301, 302, 303, 307, 308].includes(upstream.status)) break;
            if (redirects === DISCORD_ATTACHMENT_MAX_REDIRECTS) {
                throw new DiscordImportFetchError('Discord attachment redirected too many times', 502);
            }
            const location = upstream.headers.get('location');
            upstream.body?.destroy();
            if (!location) throw new DiscordImportFetchError('Discord attachment redirect is invalid', 502);
            url = validateDiscordAttachmentUrl(new URL(location, url).toString());
        }

        if (!upstream?.ok) {
            upstream?.body?.destroy();
            throw new DiscordImportFetchError(`Discord attachment download failed (HTTP ${upstream?.status || 502})`, 502);
        }

        const declaredSize = Number(upstream.headers.get('content-length') || 0);
        if (Number.isFinite(declaredSize) && declaredSize > DISCORD_ATTACHMENT_MAX_BYTES) {
            upstream.body?.destroy();
            throw new DiscordImportFetchError('Discord attachment exceeds the 64 MB limit', 413);
        }
        if (!upstream.body) throw new DiscordImportFetchError('Discord attachment response is empty', 502);

        const chunks = [];
        let size = 0;
        for await (const chunk of upstream.body) {
            size += chunk.byteLength;
            if (size > DISCORD_ATTACHMENT_MAX_BYTES) {
                throw new DiscordImportFetchError('Discord attachment exceeds the 64 MB limit', 413);
            }
            chunks.push(Buffer.from(chunk));
        }
        if (!size) throw new DiscordImportFetchError('Discord attachment response is empty', 502);

        return {
            buffer: Buffer.concat(chunks, size),
            contentType: upstream.headers.get('content-type') || 'application/octet-stream',
        };
    } catch (error) {
        if (error?.name === 'AbortError') {
            throw new DiscordImportFetchError('Discord attachment download timed out', 504);
        }
        if (error instanceof DiscordImportFetchError) throw error;
        throw new DiscordImportFetchError('Unable to download Discord attachment', 502);
    } finally {
        upstream?.body?.destroy();
        clearTimeout(timeout);
    }
}

function getStoriesDirectory(request) {
    return path.resolve(request.user.directories.root, 'aibar', 'stories');
}

const discordImportFetchLimiter = createUserRateLimiter({ points: 10, duration: 60, message: 'Discord 附件下载过于频繁，请稍后再试' });
const imageSaveLimiter = createUserRateLimiter({ points: 30, duration: 60, message: '图片保存过于频繁，请稍后再试' });

router.post('/discord-import/fetch', discordImportFetchLimiter, requireAdminMiddleware, async (request, response) => {
    response.set('Cache-Control', 'no-store');
    try {
        const attachment = await fetchDiscordAttachment(request.body?.url);
        response.set({
            'Content-Type': attachment.contentType,
            'Content-Length': String(attachment.buffer.length),
        });
        return response.send(attachment.buffer);
    } catch (error) {
        const status = error instanceof DiscordImportFetchError ? error.status : 500;
        if (status >= 500) console.warn('Discord attachment fetch failed:', error?.message || error);
        return response.status(status).send(
            error instanceof DiscordImportFetchError ? error.message : publicError(error, 'Discord 附件下载失败'),
        );
    }
});

function getImagesDirectory(request) {
    return path.resolve(request.user.directories.root, 'aibar', 'images');
}

export function ensureStoriesDirectory(request) {
    const directory = getStoriesDirectory(request);
    fs.mkdirSync(directory, { recursive: true });
    return directory;
}

function ensureImagesDirectory(request) {
    const directory = getImagesDirectory(request);
    fs.mkdirSync(directory, { recursive: true });
    return directory;
}

function getImageIndexPath(request) {
    return path.join(ensureImagesDirectory(request), 'index.json');
}

function normalizeId(value) {
    const id = sanitize(String(value || '').replace(/\.json$/i, '').trim()).slice(0, STORY_ID_MAX_LENGTH);
    return id || randomUUID();
}

function normalizeImageId(value) {
    const id = sanitize(String(value || '').trim());
    return id || randomUUID();
}

export function getStoryPath(request, id) {
    const directory = ensureStoriesDirectory(request);
    const safeId = normalizeId(id);
    const filePath = path.join(directory, `${safeId}.json`);
    if (!filePath.startsWith(`${directory}${path.sep}`)) {
        throw new Error('Invalid story id');
    }
    return { id: safeId, filePath };
}

function stringArray(value, maximumItems = STORY_LIST_MAX_ITEMS, maximumLength = STORY_TAG_MAX_LENGTH) {
    if (!Array.isArray(value)) {
        return [];
    }
    return value
        .slice(0, maximumItems)
        .map(item => String(item || '').trim().slice(0, maximumLength))
        .filter(Boolean);
}

function optionalRawValue(input, existing, key) {
    return Object.prototype.hasOwnProperty.call(input, key) ? input[key] : existing[key];
}

function optionalString(input, existing, key, maximumLength) {
    return String(optionalRawValue(input, existing, key) || '').trim().slice(0, maximumLength);
}

function normalizeCoverImage(input, existing) {
    const value = String(optionalRawValue(input, existing, 'coverImage') || '').trim();
    if (!value) return '';
    if (value.length > STORY_COVER_IMAGE_MAX_LENGTH) {
        throw new AibarImageError('Story cover image exceeds the 20 MB limit', 413);
    }
    if (!value.startsWith('data:image/') && !(value.startsWith('/') && !value.startsWith('//') && !value.includes('\\'))) {
        throw new AibarImageError('Story cover image must be a local asset path or data:image URL', 400);
    }
    return value;
}

export function normalizeStory(input, existing = {}) {
    const now = new Date().toISOString();
    const title = String(input.title || '').trim().slice(0, STORY_TITLE_MAX_LENGTH);
    const characterAvatar = String(input.characterAvatar || '').trim().slice(0, STORY_REFERENCE_MAX_LENGTH);

    if (!title) {
        throw new Error('Story title is required');
    }
    if (!characterAvatar) {
        throw new Error('Story characterAvatar is required');
    }

    return {
        id: normalizeId(input.id || existing.id),
        version: 1,
        title,
        summary: String(input.summary || '').trim().slice(0, STORY_TEXT_MAX_LENGTH),
        characterAvatar,
        tags: stringArray(input.tags),
        world: String(input.world || '').trim().slice(0, STORY_TEXT_MAX_LENGTH),
        scenario: String(input.scenario || '').trim().slice(0, STORY_TEXT_MAX_LENGTH),
        openingUserMessage: String(input.openingUserMessage || '').trim().slice(0, STORY_MESSAGE_MAX_LENGTH),
        openingAssistantMessage: String(input.openingAssistantMessage || '').trim().slice(0, STORY_MESSAGE_MAX_LENGTH),
        systemAppend: String(input.systemAppend || '').trim().slice(0, STORY_MESSAGE_MAX_LENGTH),
        coverImage: normalizeCoverImage(input, existing),
        coverAssetId: optionalString(input, existing, 'coverAssetId', STORY_ID_MAX_LENGTH),
        modIds: stringArray(input.modIds, STORY_LIST_MAX_ITEMS, STORY_REFERENCE_MAX_LENGTH),
        modelProfileId: String(input.modelProfileId || '').trim().slice(0, STORY_REFERENCE_MAX_LENGTH),
        createdAt: String(existing.createdAt || input.createdAt || now).slice(0, STORY_TIMESTAMP_MAX_LENGTH),
        updatedAt: now,
    };
}

export const storySummaryCache = new Map();
const STORY_SUMMARY_CACHE_MAX = 1024;

function readCachedStorySummary(filePath, stat, fallbackId) {
    const cached = storySummaryCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return { ...cached.story };
    }
    const story = readStoryFile(filePath, fallbackId);
    if (String(story.coverImage || '').length > STORY_LIST_COVER_IMAGE_MAX_LENGTH) {
        story.coverImage = '';
    }
    if (storySummaryCache.size >= STORY_SUMMARY_CACHE_MAX) {
        const oldestKey = storySummaryCache.keys().next().value;
        if (oldestKey) storySummaryCache.delete(oldestKey);
    }
    storySummaryCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, story });
    return { ...story };
}

function readStoryFile(filePath, fallbackId = '') {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
        ...parsed,
        id: normalizeId(parsed.id || fallbackId || path.basename(filePath, '.json')),
    };
}

function readImageIndex(request) {
    const filePath = getImageIndexPath(request);
    if (!fs.existsSync(filePath)) {
        return [];
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
        console.warn('Failed to read AIBAR image index:', error);
        return [];
    }
}

function writeImageIndex(request, images) {
    const filePath = getImageIndexPath(request);
    writeFileSyncAtomic(filePath, JSON.stringify(images, null, 4), 'utf8');
}

// 魔数嗅探：不信任声明格式，落盘扩展名以实际内容为准，也挡掉伪装成图片的任意字节
function sniffImageFormat(buffer) {
    if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) return 'png';
    if (buffer.length >= 3 && buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return 'jpg';
    if (
        buffer.length >= 12
        && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
        && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
    ) return 'webp';
    return '';
}

export function parseImageData(input) {
    const raw = String(input || '');
    const match = raw.match(/^data:([^;]+);base64,(.+)$/);
    const mimeType = match?.[1] || '';
    const base64 = (match?.[2] || raw).replace(/\s+/g, '');
    const maximumEncodedLength = Math.ceil(SAVED_IMAGE_MAX_BYTES / 3) * 4 + 4;
    if (base64.length > maximumEncodedLength) {
        throw new AibarImageError('Image exceeds the 20 MB limit', 413);
    }
    if (!base64 || base64.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
        throw new AibarImageError('Invalid image data');
    }
    const buffer = Buffer.from(base64, 'base64');
    if (!buffer.length) {
        throw new AibarImageError('Invalid image data');
    }
    if (buffer.length > SAVED_IMAGE_MAX_BYTES) {
        throw new AibarImageError('Image exceeds the 20 MB limit', 413);
    }
    const sniffed = sniffImageFormat(buffer);
    if (!sniffed) {
        throw new AibarImageError('仅支持 PNG、JPG、WebP 图片');
    }
    return { buffer, format: sniffed, mimeType };
}

function getImageFilePath(request, fileName) {
    const directory = ensureImagesDirectory(request);
    const safeFile = sanitize(String(fileName || '').trim());
    const filePath = path.join(directory, safeFile);
    if (!safeFile || !filePath.startsWith(`${directory}${path.sep}`)) {
        throw new Error('Invalid image filename');
    }
    return { safeFile, filePath };
}

router.post('/stories/list', (request, response) => {
    try {
        const directory = ensureStoriesDirectory(request);
        // 只读取最近修改的 200 个故事文件，避免海量故事把响应撑爆。
        const files = fs.readdirSync(directory)
            .filter(file => file.endsWith('.json'))
            .map((file) => {
                try {
                    const stat = fs.statSync(path.join(directory, file));
                    return { file, stat, mtimeMs: stat.mtimeMs };
                } catch {
                    return null;
                }
            })
            .filter(Boolean)
            .sort((a, b) => b.mtimeMs - a.mtimeMs)
            .slice(0, STORY_LIST_MAX_STORIES);
        const stories = [];

        for (const entry of files) {
            try {
                const story = readCachedStorySummary(
                    path.join(directory, entry.file),
                    entry.stat,
                    path.basename(entry.file, '.json'),
                );
                stories.push(story);
            } catch (error) {
                console.warn(`Failed to read AIBAR story ${entry.file}:`, error);
            }
        }

        stories.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
        return response.send(stories);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/stories/get', (request, response) => {
    try {
        const { id, filePath } = getStoryPath(request, request.body.id);
        if (!fs.existsSync(filePath)) {
            return response.status(404).send('Story not found');
        }
        return response.send(readStoryFile(filePath, id));
    } catch (error) {
        console.error(error);
        return response.status(publicErrorStatus(error)).send(publicError(error, '请求处理失败'));
    }
});

function removeOwnedImageAssetsByIds(request, assetIdsToRemove) {
    const ids = new Set((assetIdsToRemove || []).filter(Boolean));
    if (!ids.size) return;
    try {
        const images = readImageIndex(request);
        const keep = [];
        let changed = false;
        for (const asset of images) {
            if (ids.has(asset.id)) {
                changed = true;
                try {
                    const { filePath } = getImageFilePath(request, asset.fileName);
                    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
                } catch {
                    // Best-effort asset file removal
                }
            } else {
                keep.push(asset);
            }
        }
        if (changed) {
            writeImageIndex(request, keep);
        }
    } catch (error) {
        console.warn('Failed cleaning orphaned story cover assets:', error);
    }
}

router.post('/stories/save', async (request, response) => {
    return withUserLock(request.user?.profile?.handle, () => {
        try {
            const incoming = request.body.story || {};
            let existing = {};
            if (incoming.id) {
                const { filePath } = getStoryPath(request, incoming.id);
                if (fs.existsSync(filePath)) {
                    existing = readStoryFile(filePath, incoming.id);
                }
            }

            const story = normalizeStory(incoming, existing);
            const { filePath } = getStoryPath(request, story.id);
            // 新建故事时检查每用户上限；更新已有故事始终允许。
            if (!fs.existsSync(filePath)) {
                const directory = ensureStoriesDirectory(request);
                const storyCount = fs.readdirSync(directory).filter(file => file.endsWith('.json')).length;
                if (storyCount >= USER_STORY_MAX_COUNT) {
                    return response.status(400).send(`故事数量已达到 ${USER_STORY_MAX_COUNT} 个上限，请先删除旧故事`);
                }
            }
            writeFileSyncAtomic(filePath, JSON.stringify(story, null, 4), 'utf8');
            storySummaryCache.delete(filePath);
            if (existing.coverAssetId && existing.coverAssetId !== story.coverAssetId) {
                removeOwnedImageAssetsByIds(request, [existing.coverAssetId]);
            }
            return response.send(story);
        } catch (error) {
            console.error(error);
            return response.status(error instanceof AibarImageError ? error.status : 400).send(publicError(error, '故事保存失败'));
        }
    });
});

router.post('/stories/delete', async (request, response) => {
    return withUserLock(request.user?.profile?.handle, () => {
        try {
            const { id, filePath } = getStoryPath(request, request.body.id);
            if (!fs.existsSync(filePath)) {
                return response.status(404).send('Story not found');
            }
            let existing = null;
            try {
                existing = readStoryFile(filePath, id);
            } catch {
                // Corrupt story JSON can still be deleted cleanly
            }
            fs.unlinkSync(filePath);
            storySummaryCache.delete(filePath);
            const relatedIds = readImageIndex(request)
                .filter(img => img.id === existing?.coverAssetId || (img.contextType === 'story' && img.contextId === id))
                .map(img => img.id);
            if (relatedIds.length) {
                removeOwnedImageAssetsByIds(request, relatedIds);
            }
            return response.sendStatus(200);
        } catch (error) {
            console.error(error);
            return response.status(publicErrorStatus(error)).send(publicError(error, '请求处理失败'));
        }
    });
});

router.post('/images/list', (request, response) => {
    try {
        let images = readImageIndex(request);
        const contextType = String(request.body.contextType || '').trim();
        const contextId = String(request.body.contextId || '').trim();
        if (contextType) {
            images = images.filter(image => image.contextType === contextType);
        }
        if (contextId) {
            images = images.filter(image => image.contextId === contextId);
        }
        images.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        return response.send(images);
    } catch (error) {
        console.error(error);
        return response.status(publicErrorStatus(error)).send(publicError(error, '请求处理失败'));
    }
});

router.post('/images/save', imageSaveLimiter, async (request, response) => {
    return withUserLock(request.user?.profile?.handle, () => {
        try {
            const { buffer, format } = parseImageData(request.body.image);
            const id = normalizeImageId(request.body.id);
            // 新图片受每用户数量上限约束；覆盖已有编号的图片始终允许。
            const existingImages = readImageIndex(request);
            if (existingImages.length >= USER_IMAGE_MAX_COUNT && !existingImages.some(image => image.id === id)) {
                return response.status(400).send(`图片数量已达到 ${USER_IMAGE_MAX_COUNT} 张上限，请先删除旧图片`);
            }
            const previousImage = existingImages.find(image => image.id === id);
            const fileName = `${id}.${format}`;
            const { filePath } = getImageFilePath(request, fileName);
            writeFileSyncAtomic(filePath, buffer);
            if (previousImage?.fileName && previousImage.fileName !== fileName) {
                try {
                    const { filePath: oldPath } = getImageFilePath(request, previousImage.fileName);
                    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
                } catch {
                    // Ignore cleanup failure for stale format files.
                }
            }

            const now = new Date().toISOString();
            const asset = {
                id,
                fileName,
                url: `/api/aibar/images/file/${encodeURIComponent(fileName)}`,
                format,
                contextType: String(request.body.contextType || '').trim(),
                contextId: String(request.body.contextId || '').trim().slice(0, 240),
                prompt: String(request.body.prompt || '').trim().slice(0, 20_000),
                negativePrompt: String(request.body.negativePrompt || '').trim().slice(0, 20_000),
                provider: String(request.body.provider || '').trim().slice(0, 120),
                model: String(request.body.model || '').trim().slice(0, 240),
                width: Number(request.body.width) || undefined,
                height: Number(request.body.height) || undefined,
                seed: request.body.seed === undefined ? undefined : String(request.body.seed),
                createdAt: now,
            };

            const images = existingImages.filter(image => image.id !== id);
            images.push(asset);
            writeImageIndex(request, images);
            return response.send(asset);
        } catch (error) {
            console.error(error);
            return response.status(error instanceof AibarImageError ? error.status : 400).send(publicError(error, '图片保存失败'));
        }
    });
});

router.post('/images/delete', async (request, response) => {
    return withUserLock(request.user?.profile?.handle, () => {
        try {
            const id = String(request.body.id || '').trim();
            const images = readImageIndex(request);
            const asset = images.find(image => image.id === id);
            if (!asset) {
                return response.status(404).send('Image not found');
            }
            const { filePath } = getImageFilePath(request, asset.fileName);
            if (fs.existsSync(filePath)) {
                fs.unlinkSync(filePath);
            }
            writeImageIndex(request, images.filter(image => image.id !== id));
            return response.sendStatus(200);
        } catch (error) {
            console.error(error);
            return response.status(publicErrorStatus(error)).send(publicError(error, '请求处理失败'));
        }
    });
});

router.get('/images/file/:fileName', (request, response) => {
    try {
        const { safeFile, filePath } = getImageFilePath(request, request.params.fileName);
        if (!fs.existsSync(filePath)) {
            return response.sendStatus(404);
        }
        const ext = path.extname(safeFile).toLowerCase();
        const mimeType = ext === '.webp' ? 'image/webp' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
        response.type(mimeType);
        return response.sendFile(filePath);
    } catch (error) {
        console.error(error);
        return response.status(publicErrorStatus(error)).send(publicError(error, '请求处理失败'));
    }
});

// AIBAR 设置的合并写入上限：aibar 键下存放预设/人设/MOD 等，正常远小于该值。
const AIBAR_SETTINGS_MAX_BYTES = 10 * 1024 * 1024;

function readUserSettings(request, options) {
    const filePath = path.join(request.user.directories.root, SETTINGS_FILE);
    return { filePath, settings: readSettingsFile(filePath, options) };
}

function getAibarSection(settings) {
    const section = settings.aibar;
    return (section && typeof section === 'object' && !Array.isArray(section)) ? section : {};
}

router.post('/settings/get', (request, response) => {
    try {
        const { settings } = readUserSettings(request);
        return response.json({ settings: getAibarSection(settings) });
    } catch (error) {
        console.error('AIBAR settings get failed:', error);
        return response.status(500).json({ error: publicError(error, '设置读取失败') });
    }
});

// 服务端在 aibar 键下做浅合并，前端只提交增量。这样 AIBAR 与 /st-compat 原生
// 界面并发写设置时不会再发生整个 settings.json 的 last-writer-wins 互相覆盖。
router.post('/settings/save', async (request, response) => {
    return withUserLock(request.user?.profile?.handle, () => {
        try {
            const updates = request.body;
            if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
                return response.status(400).json({ error: '设置更新必须是对象' });
            }
            const { filePath, settings } = readUserSettings(request, { strict: true });
            const merged = { ...settings, aibar: { ...getAibarSection(settings), ...updates } };
            const serialized = JSON.stringify(merged, null, 4);
            if (Buffer.byteLength(serialized, 'utf8') > AIBAR_SETTINGS_MAX_BYTES) {
                return response.status(413).json({ error: '设置内容过大，无法保存' });
            }
            writeFileSyncAtomic(filePath, serialized, 'utf8');
            triggerAutoSave(request.user.profile.handle);
            return response.json({ settings: merged.aibar });
        } catch (error) {
            console.error('AIBAR settings save failed:', error);
            return response.status(publicErrorStatus(error, 500)).json({ error: publicError(error, '设置保存失败') });
        }
    });
});

const CHARACTER_SESSIONS_CONCURRENCY = 16;

async function mapSessionsWithConcurrency(items, concurrency, worker) {
    const results = new Array(items.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            results[index] = await worker(items[index], index);
        }
    });
    await Promise.all(workers);
    return results;
}

function parseChatTimestampMs(value, fallbackMs = 0) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed) {
            const direct = Date.parse(trimmed);
            if (Number.isFinite(direct)) return direct;
            const stMatch = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s*@\s*(\d{1,2})h\s*(\d{1,2})m\s*(\d{1,2})s(?:\s*(\d{1,3})ms)?$/i);
            if (stMatch) {
                return new Date(
                    Number(stMatch[1]),
                    Number(stMatch[2]) - 1,
                    Number(stMatch[3]),
                    Number(stMatch[4]),
                    Number(stMatch[5]),
                    Number(stMatch[6]),
                    Number(stMatch[7] || 0),
                ).getTime();
            }
            const spacedAmPm = Date.parse(trimmed.replace(/(\d)(am|pm)\b/i, '$1 $2'));
            if (Number.isFinite(spacedAmPm)) return spacedAmPm;
        }
    }
    return fallbackMs;
}

function sha256Buffer(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function moveFileSync(sourcePath, destinationPath) {
    try {
        fs.renameSync(sourcePath, destinationPath);
    } catch (error) {
        if (error?.code !== 'EXDEV') throw error;
        fs.copyFileSync(sourcePath, destinationPath);
        fs.unlinkSync(sourcePath);
    }
}

router.post('/characters/sessions', async (request, response) => {
    try {
        const avatar = String(request.body?.avatar || '').trim();
        if (!isValidCharacterAvatarName(avatar)) {
            return response.status(400).json({ error: '无效的角色文件名' });
        }

        const dirs = request.user.directories;
        const charactersDir = path.resolve(dirs.characters);
        const chatsDir = path.resolve(dirs.chats);
        const matchedAvatars = new Set();

        const avatarPath = path.resolve(charactersDir, avatar);
        const avatarChatDir = path.resolve(chatsDir, path.parse(avatar).name);
        if (
            (avatarPath.startsWith(`${charactersDir}${path.sep}`) && fs.existsSync(avatarPath))
            || (avatarChatDir.startsWith(`${chatsDir}${path.sep}`) && fs.existsSync(avatarChatDir))
        ) {
            matchedAvatars.add(avatar);
        }

        const rawHash = typeof request.body?.contentHash === 'string' ? request.body.contentHash.trim().toLowerCase() : '';
        const providedHash = /^[a-f0-9]{64}$/.test(rawHash) ? rawHash : '';
        const summaries = await scanCharacterList(dirs, 'aibar-summary');
        const targetHash = providedHash || summaries.find(item => item?.avatar === avatar)?.content_hash || '';

        if (targetHash) {
            for (const item of summaries) {
                if (item?.content_hash === targetHash && isValidCharacterAvatarName(item.avatar)) {
                    matchedAvatars.add(item.avatar);
                }
            }
        }

        const chatTasks = [];
        for (const matchedAvatar of matchedAvatars) {
            const stem = path.parse(matchedAvatar).name;
            const charChatDir = path.resolve(chatsDir, stem);
            if (!charChatDir.startsWith(`${chatsDir}${path.sep}`) || !fs.existsSync(charChatDir)) continue;
            let dirents;
            try {
                dirents = fs.readdirSync(charChatDir, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const entry of dirents) {
                if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.jsonl')) continue;
                const filePath = path.join(charChatDir, entry.name);
                let mtimeMs = 0;
                try {
                    mtimeMs = fs.statSync(filePath).mtimeMs;
                } catch {
                    continue;
                }
                chatTasks.push({
                    avatar: matchedAvatar,
                    fileName: entry.name,
                    filePath,
                    mtimeMs,
                });
            }
        }

        const rawInfos = await mapSessionsWithConcurrency(chatTasks, CHARACTER_SESSIONS_CONCURRENCY, async (task) => {
            try {
                const info = await getChatInfo(task.filePath, {}, true);
                if (!info || !info.file_name) return null;
                return {
                    sortTs: parseChatTimestampMs(info.last_mes, task.mtimeMs),
                    session: {
                        avatar: task.avatar,
                        file_name: info.file_name,
                        file_id: String(info.file_name).replace(/\.jsonl$/i, ''),
                        chat_items: Number(info.chat_items || 0),
                        mes: String(info.mes || '').slice(0, 160),
                        last_mes: info.last_mes,
                        file_size: info.file_size,
                        ...(info.chat_metadata ? { chat_metadata: info.chat_metadata } : {}),
                    },
                };
            } catch {
                return null;
            }
        });

        const sessions = rawInfos
            .filter(Boolean)
            .sort((a, b) => (b.sortTs - a.sortTs) || a.session.file_name.localeCompare(b.session.file_name))
            .map(item => item.session);

        return response.json({ sessions });
    } catch (error) {
        console.error('AIBAR character sessions failed:', error);
        return response.status(publicErrorStatus(error)).json({ error: publicError(error, '聊天会话列表读取失败') });
    }
});

router.post('/characters/deduplicate', async (request, response) => {
    const userHandle = request.user?.profile?.handle;
    return withUserLock(userHandle, async () => {
        try {
            const dryRun = Boolean(request.body?.dryRun);
            const dirs = request.user.directories;
            const charactersDir = path.resolve(dirs.characters);
            const chatsDir = path.resolve(dirs.chats);
            const summaries = await scanCharacterList(dirs, 'aibar-summary');

            const byHash = new Map();
            for (const card of summaries) {
                if (!card?.content_hash || !isValidCharacterAvatarName(card.avatar)) continue;
                const cardPath = path.resolve(charactersDir, card.avatar);
                if (!cardPath.startsWith(`${charactersDir}${path.sep}`) || !fs.existsSync(cardPath)) continue;
                const list = byHash.get(card.content_hash) || [];
                list.push(card);
                byHash.set(card.content_hash, list);
            }

            let redundantFiles = 0;
            let reclaimedBytes = 0;
            let migratedChats = 0;
            let updatedStories = 0;
            const groups = [];
            const dupToPrimaryMap = new Map();

            for (const [contentHash, rawGroup] of byHash.entries()) {
                if (rawGroup.length <= 1) continue;
                const ordered = [...rawGroup].sort(compareDuplicateCardPriority);
                const primary = ordered[0];
                const primaryAvatar = primary.avatar;
                const primaryStem = path.parse(primaryAvatar).name;
                const primaryChatDir = path.resolve(chatsDir, primaryStem);
                const duplicates = ordered.slice(1);

                let groupReclaimedBytes = 0;
                let chatCountToMigrate = 0;
                const duplicateMeta = [];

                for (const dup of duplicates) {
                    const dupPath = path.resolve(charactersDir, dup.avatar);
                    const dupStem = path.parse(dup.avatar).name;
                    const dupChatDir = path.resolve(chatsDir, dupStem);
                    let dupBytes = 0;
                    try {
                        dupBytes = fs.statSync(dupPath).size;
                    } catch {
                        dupBytes = 0;
                    }
                    let chatFiles = [];
                    if (dupChatDir.startsWith(`${chatsDir}${path.sep}`) && fs.existsSync(dupChatDir)) {
                        try {
                            chatFiles = fs.readdirSync(dupChatDir, { withFileTypes: true })
                                .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl'))
                                .map(entry => entry.name);
                        } catch {
                            chatFiles = [];
                        }
                    }
                    groupReclaimedBytes += dupBytes;
                    chatCountToMigrate += chatFiles.length;
                    redundantFiles += 1;
                    duplicateMeta.push({ dup, dupPath, dupChatDir, chatFiles });
                    dupToPrimaryMap.set(dup.avatar, primaryAvatar);
                }

                reclaimedBytes += groupReclaimedBytes;
                groups.push({
                    contentHash,
                    name: String(primary.name || primaryStem),
                    primaryAvatar,
                    duplicates: duplicates.map(d => d.avatar),
                    reclaimedBytes: groupReclaimedBytes,
                    chatCountToMigrate,
                });

                if (!dryRun) {
                    const db = getCommunityDb();
                    const updateLaunchEvents = db.prepare(`
                        UPDATE launch_events
                        SET private_source_id = ?
                        WHERE user_handle = ? AND private_source_id = ?
                    `);

                    for (const { dup, dupPath, dupChatDir, chatFiles } of duplicateMeta) {
                        if (chatFiles.length > 0 && dupChatDir !== primaryChatDir) {
                            fs.mkdirSync(primaryChatDir, { recursive: true });
                            for (const chatFile of chatFiles) {
                                const srcChat = path.join(dupChatDir, chatFile);
                                if (!fs.existsSync(srcChat)) continue;
                                const destChat = path.join(primaryChatDir, chatFile);
                                if (!fs.existsSync(destChat)) {
                                    moveFileSync(srcChat, destChat);
                                    migratedChats += 1;
                                } else {
                                    const srcSha = sha256Buffer(fs.readFileSync(srcChat));
                                    const destSha = sha256Buffer(fs.readFileSync(destChat));
                                    if (srcSha === destSha) {
                                        fs.unlinkSync(srcChat);
                                    } else {
                                        const base = path.parse(chatFile).name;
                                        let suffixIndex = 1;
                                        let mergedTarget = path.join(primaryChatDir, `${base} (合并-${suffixIndex}).jsonl`);
                                        while (fs.existsSync(mergedTarget)) {
                                            suffixIndex += 1;
                                            mergedTarget = path.join(primaryChatDir, `${base} (合并-${suffixIndex}).jsonl`);
                                        }
                                        moveFileSync(srcChat, mergedTarget);
                                        migratedChats += 1;
                                    }
                                }
                            }
                        }

                        if (dupChatDir !== primaryChatDir && fs.existsSync(dupChatDir)) {
                            try {
                                if (fs.readdirSync(dupChatDir).length === 0) {
                                    fs.rmdirSync(dupChatDir);
                                }
                            } catch {
                                // Ignore non-empty or concurrently removed directory
                            }
                        }

                        if (userHandle) {
                            updateLaunchEvents.run(primaryAvatar, userHandle, dup.avatar);
                        }

                        if (fs.existsSync(dupPath)) {
                            fs.unlinkSync(dupPath);
                        }
                        invalidateThumbnail(dirs, 'avatar', dup.avatar);
                        invalidateCharacterCovers(dirs, dup.avatar);
                        evictCharacterCachesForFile(dupPath);
                        invalidateChatSizeCache(dupChatDir);
                        invalidateChatSizeCache(primaryChatDir);
                        if (userHandle) {
                            diskCache.syncQueue.add(userHandle);
                        }
                    }
                }
            }

            if (!dryRun && dupToPrimaryMap.size > 0 && dirs.root) {
                const storiesDir = getStoriesDirectory(request);
                if (fs.existsSync(storiesDir)) {
                    for (const file of fs.readdirSync(storiesDir)) {
                        if (!file.endsWith('.json')) continue;
                        const storyFilePath = path.join(storiesDir, file);
                        try {
                            const parsed = JSON.parse(fs.readFileSync(storyFilePath, 'utf8'));
                            const replacementAvatar = dupToPrimaryMap.get(parsed?.characterAvatar);
                            if (replacementAvatar && replacementAvatar !== parsed.characterAvatar) {
                                parsed.characterAvatar = replacementAvatar;
                                writeFileSyncAtomic(storyFilePath, JSON.stringify(parsed, null, 4), 'utf8');
                                storySummaryCache.delete(storyFilePath);
                                updatedStories += 1;
                            }
                        } catch {
                            // Ignore malformed story files during deduplication
                        }
                    }
                }
            }

            groups.sort((a, b) => a.name.localeCompare(b.name) || a.primaryAvatar.localeCompare(b.primaryAvatar));

            return response.json({
                dryRun,
                duplicateGroups: groups.length,
                redundantFiles,
                reclaimedBytes,
                migratedChats,
                updatedStories,
                groups,
            });
        } catch (error) {
            console.error('AIBAR character deduplication failed:', error);
            return response.status(publicErrorStatus(error)).json({ error: publicError(error, '角色去重失败') });
        }
    });
});
