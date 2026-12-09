import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getCommunityDb, getCommunityRoot } from './aibar-community-db.js';
import { runSharedImageJob } from './aibar-image-pool.js';

const MAX_PREVIEW_DIMENSION = 8192;
const MAX_PREVIEW_PIXELS = 25_000_000;

const PREVIEW_WIDTH = 384;
const PREVIEW_HEIGHT = 512;
const PREVIEW_QUALITY = 80;
const NEGATIVE_PREVIEW_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_PREVIEW_MAX = 1024;

const failedPreviews = new Map();

function cacheKey(value) {
    return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function previewRoot() {
    return path.join(getCommunityRoot(), 'cache', 'community-covers');
}

function previewWorkDirectory(workId) {
    return path.join(previewRoot(), cacheKey(workId));
}

export function communityCoverPreviewPath(workId, versionId) {
    return path.join(previewWorkDirectory(workId), `${cacheKey(versionId)}.webp`);
}

function resolveCoverSource(relativePath) {
    const root = getCommunityRoot();
    const sourcePath = path.resolve(root, String(relativePath || ''));
    if (
        !relativePath
        || path.isAbsolute(relativePath)
        || !sourcePath.startsWith(`${root}${path.sep}`)
        || !fs.existsSync(sourcePath)
        || !fs.statSync(sourcePath).isFile()
    ) {
        throw new Error('Community cover source not found');
    }
    return sourcePath;
}

function hasUsablePreview(previewPath) {
    try {
        const stat = fs.statSync(previewPath);
        return stat.isFile() && stat.size > 0;
    } catch {
        return false;
    }
}

export async function ensureCommunityCoverPreview({ workId, versionId, coverPath, signal }) {
    const destination = communityCoverPreviewPath(workId, versionId);
    if (hasUsablePreview(destination)) return { path: destination, created: false };

    const neg = failedPreviews.get(destination);
    if (neg) {
        if (Date.now() < neg.expiresAt) {
            throw Object.assign(new Error(neg.message || 'Community cover decode failed (cached)'), { status: 422 });
        }
        failedPreviews.delete(destination);
    }

    try {
        const source = resolveCoverSource(coverPath);
        await runSharedImageJob(
            `community-cover:${destination}`,
            'cover',
            {
                sourcePath: source,
                destinationPath: destination,
                width: PREVIEW_WIDTH,
                height: PREVIEW_HEIGHT,
                quality: PREVIEW_QUALITY,
                maxDimension: MAX_PREVIEW_DIMENSION,
                maxPixels: MAX_PREVIEW_PIXELS,
            },
            signal,
        );
        failedPreviews.delete(destination);
        return { path: destination, created: true };
    } catch (error) {
        if (error?.name === 'AbortError' || error?.status === 503) {
            throw error;
        }
        if (failedPreviews.size >= NEGATIVE_PREVIEW_MAX) {
            const oldest = failedPreviews.keys().next().value;
            if (oldest) failedPreviews.delete(oldest);
        }
        failedPreviews.set(destination, {
            expiresAt: Date.now() + NEGATIVE_PREVIEW_TTL_MS,
            message: error instanceof Error ? error.message : 'Community cover decode failed',
        });
        throw error;
    }
}

export function removeCommunityCoverPreviews(workId) {
    const directory = previewWorkDirectory(workId);
    if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true, force: true });
}

export async function backfillCommunityCoverPreviews({ onProgress } = {}) {
    const rows = getCommunityDb().prepare(`
        SELECT v.id AS version_id, v.work_id, v.cover_path
        FROM work_versions v
        JOIN works w ON w.id = v.work_id
        WHERE w.type <> 'mod'
        ORDER BY v.created_at, v.id
    `).all();

    const outcomes = await Promise.all(rows.map(async (row) => {
        try {
            const result = await ensureCommunityCoverPreview({
                workId: row.work_id,
                versionId: row.version_id,
                coverPath: row.cover_path,
            });
            onProgress?.({ versionId: row.version_id, status: result.created ? 'created' : 'cached' });
            return result.created ? 'created' : 'cached';
        } catch (error) {
            onProgress?.({ versionId: row.version_id, status: 'failed', error });
            return 'failed';
        }
    }));

    return {
        total: outcomes.length,
        created: outcomes.filter(status => status === 'created').length,
        cached: outcomes.filter(status => status === 'cached').length,
        failed: outcomes.filter(status => status === 'failed').length,
    };
}
