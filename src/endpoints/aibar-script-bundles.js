import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import sanitize from 'sanitize-filename';
import { sync as writeFileSyncAtomic } from 'write-file-atomic';

import { DEFAULT_AVATAR_PATH } from '../constants.js';
import { publicError, publicErrorStatus } from '../aibar-errors.js';
import { createUserRateLimiter } from '../aibar-rate-limit.js';
import { getCommunityDb } from '../aibar-community-db.js';
import {
    CommunityPublishError,
    createRollbackJournal,
    getWorkRow,
    installMods,
    isSafePrivateFileName,
    normalizeModSnapshot,
    nowIso,
    publishCommunitySource,
    safeJson,
    uniqueName,
    workStats,
} from '../aibar-community-shared.js';
import { withUserLock } from '../aibar-user-locks.js';
import { requireAdminMiddleware } from '../users.js';
import {
    USER_STORY_MAX_COUNT,
    ensureStoriesDirectory,
    getStoryPath,
    normalizeStory,
    parseImageData,
    storySummaryCache,
} from './aibar.js';
import { charaFormatData, readCharacterData, writeCharacterData } from './characters.js';
import { generateThumbnail } from './thumbnails.js';

export const router = express.Router();

const MAX_WORLD_ENTRIES = 120;
const MAX_WORLD_JSON_BYTES = 512 * 1024;
const MAX_BUNDLE_MODS = 16;
const MAX_BATCH_ITEMS = 10;

export const DEFAULT_SCRIPT_HOST_RULES = '你担任主持人和共同编剧，描写环境，扮演非玩家角色。玩家发出台词或行动时，演出人物的回应，把下一项决定留给玩家。玩家说“让她……”“跳到……”或使用【导演】时，照指定的人物、地点、事件与结果直接写下一幕。玩家说“改成……”或使用【修订】时，只替换点名的事实，保留同一场景的其他条件，之后沿用修订版。不要把创作指令写成角色听到的台词。';

const scriptBundleInstallLimiter = createUserRateLimiter({
    points: 20,
    duration: 60,
    message: '互动剧本导入过于频繁，请稍后再试',
});

export class ScriptBundleError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

function cleanText(value, label, maxLength, { allowEmpty = true, allowNewlines = true } = {}) {
    if (value === undefined || value === null) {
        if (allowEmpty) return '';
        throw new ScriptBundleError(`${label} 不能为空`);
    }
    if (typeof value !== 'string') {
        throw new ScriptBundleError(`${label} 必须是字符串`);
    }
    const pattern = allowNewlines
        ? /\u0000|[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/
        : /\u0000|[\u0001-\u001f\u007f]/;
    if (pattern.test(value)) {
        throw new ScriptBundleError(`${label} 包含非法控制字符`);
    }
    const trimmed = value.trim();
    if (!allowEmpty && !trimmed) {
        throw new ScriptBundleError(`${label} 不能为空`);
    }
    if (trimmed.length > maxLength) {
        throw new ScriptBundleError(`${label} 超过最大长度限制 (${maxLength})`);
    }
    return trimmed;
}

function cleanStringList(value, maxItems = 16, maxItemLength = 64) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new ScriptBundleError('标签或关键词列表格式无效');
    const seen = new Set();
    const out = [];
    for (const raw of value) {
        const item = cleanText(String(raw ?? ''), '列表项', maxItemLength, { allowEmpty: true, allowNewlines: false });
        if (!item) continue;
        const lower = item.toLocaleLowerCase('en-US');
        if (seen.has(lower)) continue;
        seen.add(lower);
        out.push(item);
        if (out.length >= maxItems) break;
    }
    return out;
}

function normalizeExternalScriptSource(raw) {
    if (!raw) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ScriptBundleError('externalSource 格式无效');
    }
    const provider = cleanText(raw.provider ?? 'fengyue', 'externalSource.provider', 32, { allowEmpty: false, allowNewlines: false });
    if (provider !== 'fengyue') {
        throw new ScriptBundleError('externalSource.provider 仅支持 fengyue');
    }
    const appId = cleanText(raw.appId ?? '', 'externalSource.appId', 120, { allowEmpty: true, allowNewlines: false });
    if (appId && !/^[A-Za-z0-9._:-]{1,120}$/.test(appId)) {
        throw new ScriptBundleError('externalSource.appId 格式无效');
    }
    let sourceUrl = cleanText(raw.sourceUrl ?? '', 'externalSource.sourceUrl', 1024, { allowEmpty: true, allowNewlines: false });
    if (sourceUrl) {
        let parsed;
        try {
            parsed = new URL(sourceUrl);
        } catch {
            throw new ScriptBundleError('externalSource.sourceUrl 不是有效的 URL');
        }
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
            throw new ScriptBundleError('externalSource.sourceUrl 必须是不含凭据的标准 HTTPS 链接');
        }
        // 移除可能夹带临时参数的 hash 与敏感查询字段，仅保留安全标识参数
        parsed.hash = '';
        const allowedParams = new Set(['ranking', 'display', 'id', 'tab']);
        for (const key of [...parsed.searchParams.keys()]) {
            if (!allowedParams.has(key)) parsed.searchParams.delete(key);
        }
        sourceUrl = parsed.toString();
    }
    const title = cleanText(raw.title ?? '', 'externalSource.title', 200, { allowEmpty: true, allowNewlines: false });
    const authorName = cleanText(raw.authorName ?? '', 'externalSource.authorName', 120, { allowEmpty: true, allowNewlines: false });
    const ranking = cleanText(raw.ranking ?? '', 'externalSource.ranking', 64, { allowEmpty: true, allowNewlines: false });
    if (!appId && !sourceUrl) return null;
    return {
        provider: 'fengyue',
        ...(appId ? { appId } : {}),
        ...(sourceUrl ? { sourceUrl } : {}),
        ...(title ? { title } : {}),
        ...(authorName ? { authorName } : {}),
        ...(ranking ? { ranking } : {}),
    };
}

function normalizeWorldPayload(rawWorld, fallbackTitle) {
    if (!rawWorld) return null;
    if (typeof rawWorld !== 'object' || Array.isArray(rawWorld)) {
        throw new ScriptBundleError('世界书配置格式无效');
    }
    const rawEntries = rawWorld.entries;
    if (!rawEntries) return null;

    let entryList = [];
    if (Array.isArray(rawEntries)) {
        entryList = rawEntries;
    } else if (typeof rawEntries === 'object') {
        entryList = Object.keys(rawEntries)
            .sort((a, b) => Number(a) - Number(b))
            .map(key => rawEntries[key]);
    } else {
        throw new ScriptBundleError('世界书 entries 必须是数组或条目字典');
    }

    const filteredEntries = entryList.filter(item => item && typeof item === 'object' && !Array.isArray(item));
    if (!filteredEntries.length) return null;
    if (filteredEntries.length > MAX_WORLD_ENTRIES) {
        throw new ScriptBundleError(`世界书条目不能超过 ${MAX_WORLD_ENTRIES} 条`);
    }

    const rawName = cleanText(rawWorld.name || `${fallbackTitle}｜世界书`, '世界书名称', 120, {
        allowEmpty: false,
        allowNewlines: false,
    });
    const safeName = sanitize(rawName).trim();
    if (!safeName) {
        throw new ScriptBundleError('世界书名称无效');
    }

    const entries = {};
    filteredEntries.forEach((entry, index) => {
        const comment = cleanText(entry.comment ?? `条目 ${index + 1}`, `世界书条目[${index}].comment`, 160, {
            allowEmpty: true,
            allowNewlines: false,
        });
        const content = cleanText(entry.content ?? '', `世界书条目[${index}].content`, 24_000, {
            allowEmpty: false,
            allowNewlines: true,
        });
        const key = cleanStringList(entry.key ?? entry.keys ?? [], 32, 80);
        const keysecondary = cleanStringList(entry.keysecondary ?? entry.secondary_keys ?? [], 32, 80);
        const constant = Boolean(entry.constant);
        const disable = Boolean(entry.disable);
        const rawOrder = Number(entry.order ?? entry.insertion_order ?? 100);
        const order = Number.isFinite(rawOrder) ? Math.max(0, Math.min(1000, Math.round(rawOrder))) : 100;

        entries[String(index)] = {
            uid: index,
            key,
            keysecondary,
            comment: comment || `条目 ${index + 1}`,
            content,
            constant,
            disable,
            order,
        };
    });

    const data = { name: safeName, entries };
    if (Buffer.byteLength(JSON.stringify(data), 'utf8') > MAX_WORLD_JSON_BYTES) {
        throw new ScriptBundleError('世界书总大小不能超过 512 KB', 413);
    }
    return { name: safeName, data };
}

function normalizeModsPayload(rawMods) {
    if (rawMods === undefined || rawMods === null) return [];
    if (!Array.isArray(rawMods)) {
        throw new ScriptBundleError('提示词 MOD 列表必须是数组');
    }
    if (rawMods.length > MAX_BUNDLE_MODS) {
        throw new ScriptBundleError(`单个剧本最多绑定 ${MAX_BUNDLE_MODS} 个提示词 MOD`);
    }
    return rawMods.map((item, index) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new ScriptBundleError(`提示词 MOD[${index}] 格式无效`);
        }
        const content = String(item.content || '');
        const position = String(item.position || 'system_append');
        const shortHash = crypto.createHash('sha256').update(`${position}:${content}`).digest('hex').slice(0, 10);
        const id = String(item.id || `script-mod-${index + 1}-${shortHash}`).trim();
        try {
            return normalizeModSnapshot({
                id,
                name: item.name || `剧本规则 ${index + 1}`,
                description: item.description || '',
                position,
                content,
            });
        } catch (error) {
            throw new ScriptBundleError(error.message || `提示词 MOD[${index}] 无效`);
        }
    });
}

function normalizeBundleInput(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ScriptBundleError('剧本包请求体无效');
    }
    const rawStory = raw.story;
    if (!rawStory || typeof rawStory !== 'object' || Array.isArray(rawStory)) {
        throw new ScriptBundleError('缺少故事卡配置 (story)');
    }
    const title = cleanText(rawStory.title, '故事标题', 200, { allowEmpty: false, allowNewlines: false });
    const summary = cleanText(rawStory.summary ?? '', '故事简介', 20_000);
    const scenario = cleanText(rawStory.scenario ?? '', '故事场景', 20_000);
    const openingUserMessage = cleanText(rawStory.openingUserMessage ?? '', '玩家开场消息', 50_000);
    const openingAssistantMessage = cleanText(rawStory.openingAssistantMessage ?? '', 'AI 开场内容', 50_000);
    const systemAppend = cleanText(rawStory.systemAppend ?? '', '额外系统规则', 50_000);
    const tags = cleanStringList(rawStory.tags ?? [], 16, 48);
    const modelProfileId = cleanText(rawStory.modelProfileId ?? '', 'modelProfileId', 200, {
        allowEmpty: true,
        allowNewlines: false,
    });
    const storyCoverDataUrl = typeof rawStory.coverDataUrl === 'string' && rawStory.coverDataUrl.trim()
        ? rawStory.coverDataUrl.trim()
        : '';

    const rawHost = raw.hostCharacter && typeof raw.hostCharacter === 'object' && !Array.isArray(raw.hostCharacter)
        ? raw.hostCharacter
        : {};
    const hostMode = rawHost.mode === 'reuse' ? 'reuse' : 'create';
    const existingAvatar = hostMode === 'reuse'
        ? cleanText(rawHost.existingAvatar, '复用主持角色卡文件名', 240, { allowEmpty: false, allowNewlines: false })
        : '';
    if (hostMode === 'reuse' && !isSafePrivateFileName(existingAvatar, '.png')) {
        throw new ScriptBundleError('复用的主持角色卡文件名无效');
    }

    const hostNameRaw = hostMode === 'create'
        ? cleanText(rawHost.name || `${title}-剧情主持人`, '主持角色名称', 120, { allowEmpty: false, allowNewlines: false })
        : '';
    const hostName = hostMode === 'create' ? (sanitize(hostNameRaw).trim() || '互动剧本-剧情主持人') : '';
    const hostCoverDataUrl = typeof rawHost.coverDataUrl === 'string' && rawHost.coverDataUrl.trim()
        ? rawHost.coverDataUrl.trim()
        : '';

    let coverParsed = null;
    const effectiveCoverDataUrl = hostCoverDataUrl || storyCoverDataUrl;
    if (effectiveCoverDataUrl) {
        try {
            coverParsed = parseImageData(effectiveCoverDataUrl);
        } catch (error) {
            throw new ScriptBundleError(error.message || '封面图片格式无效', error.status || 400);
        }
    }

    const hostCharacter = hostMode === 'reuse'
        ? { mode: 'reuse', existingAvatar }
        : {
            mode: 'create',
            name: hostName,
            description: cleanText(rawHost.description || DEFAULT_SCRIPT_HOST_RULES, '主持卡描述', 30_000),
            personality: cleanText(rawHost.personality ?? '', '主持卡性格', 10_000),
            scenario: cleanText(rawHost.scenario ?? '', '主持卡场景', 20_000),
            first_mes: cleanText(rawHost.first_mes ?? '', '主持卡默认开场', 30_000),
            mes_example: cleanText(rawHost.mes_example ?? '', '主持卡示例对话', 20_000),
            creator_notes: cleanText(rawHost.creator_notes ?? '', '主持卡作者备注', 10_000),
            system_prompt: cleanText(rawHost.system_prompt ?? '', '主持卡系统提示', 20_000),
            post_history_instructions: cleanText(rawHost.post_history_instructions ?? '', '主持卡后历史指令', 10_000),
            tags: cleanStringList(rawHost.tags ?? ['互动剧本', '主持人'], 16, 48),
        };

    const world = normalizeWorldPayload(raw.world, title);
    const mods = normalizeModsPayload(raw.mods);
    const publishToCommunity = Boolean(raw.publishToCommunity);
    const versionNote = cleanText(raw.versionNote ?? '从互动剧本工坊导入', '版本说明', 240, {
        allowEmpty: true,
        allowNewlines: false,
    });
    const externalSource = normalizeExternalScriptSource(raw.externalSource);

    const bundleFingerprintInput = JSON.stringify({
        hostCharacter,
        world: world?.data || null,
        mods: mods.map(mod => ({ name: mod.name, description: mod.description, position: mod.position, content: mod.content })),
        story: { title, summary, scenario, openingUserMessage, openingAssistantMessage, systemAppend, tags },
        coverSha256: coverParsed ? crypto.createHash('sha256').update(coverParsed.buffer).digest('hex') : '',
    });
    const bundleSha256 = crypto.createHash('sha256').update(bundleFingerprintInput).digest('hex');

    return {
        publishToCommunity,
        versionNote,
        externalSource: externalSource ? { ...externalSource, bundleSha256 } : null,
        bundleSha256,
        coverParsed,
        hostHasCustomCover: Boolean(hostCoverDataUrl || (hostMode === 'create' && storyCoverDataUrl)),
        storyHasSeparateCover: Boolean(hostMode === 'reuse' && storyCoverDataUrl),
        hostCharacter,
        world,
        mods,
        story: {
            title,
            summary,
            scenario,
            openingUserMessage,
            openingAssistantMessage,
            systemAppend,
            tags,
            modelProfileId,
        },
    };
}

function findExistingFengyueCommunityWork(authorHandle, externalSource) {
    if (!externalSource?.bundleSha256) return { duplicateRow: null, existingThreadWorkId: '' };
    const db = getCommunityDb();
    const externalShaKey = `fengyue:${externalSource.bundleSha256}`;
    const duplicateVersion = db.prepare(`
        SELECT w.id AS work_id
        FROM work_versions v
        JOIN works w ON w.id = v.work_id
        WHERE v.external_sha256 = ? AND w.status = 'published'
        ORDER BY v.created_at DESC
        LIMIT 1
    `).get(externalShaKey);
    if (duplicateVersion?.work_id) {
        const row = getWorkRow(duplicateVersion.work_id);
        if (row) return { duplicateRow: row, existingThreadWorkId: row.id };
    }

    if (externalSource.appId) {
        const threadKey = `fengyue:${externalSource.appId}@${authorHandle}`;
        const previousVersion = db.prepare(`
            SELECT w.id AS work_id
            FROM work_versions v
            JOIN works w ON w.id = v.work_id
            WHERE v.external_thread_key = ? AND w.author_handle = ? AND w.type = 'story'
            ORDER BY v.version_number DESC
            LIMIT 1
        `).get(threadKey, authorHandle);
        if (previousVersion?.work_id) {
            return { duplicateRow: null, existingThreadWorkId: previousVersion.work_id };
        }
    }
    return { duplicateRow: null, existingThreadWorkId: '' };
}

function saveSeparateStoryCoverAsset(request, coverParsed, storyId, journal) {
    const imageDirectory = path.resolve(request.user.directories.root, 'aibar', 'images');
    journal.captureDirectory(imageDirectory);
    fs.mkdirSync(imageDirectory, { recursive: true });
    const id = crypto.randomUUID();
    const extension = `.${coverParsed.format}`;
    const fileName = `${id}${extension}`;
    const filePath = path.join(imageDirectory, fileName);
    journal.captureFile(filePath);
    writeFileSyncAtomic(filePath, coverParsed.buffer);

    const indexPath = path.join(imageDirectory, 'index.json');
    journal.captureFile(indexPath);
    const index = fs.existsSync(indexPath) ? safeJson(fs.readFileSync(indexPath, 'utf8'), []) : [];
    const images = Array.isArray(index) ? index : [];
    const url = `/api/aibar/images/file/${encodeURIComponent(fileName)}`;
    images.unshift({
        id,
        fileName,
        url,
        format: coverParsed.format,
        contextType: 'story',
        contextId: storyId,
        provider: 'script-bundle',
        createdAt: nowIso(),
    });
    writeFileSyncAtomic(indexPath, JSON.stringify(images, null, 4), 'utf8');
    return { coverAssetId: id, coverImage: url };
}

export async function installScriptBundle(request, rawBundle) {
    const normalized = normalizeBundleInput(rawBundle);
    if (normalized.publishToCommunity && !request.user?.profile?.admin) {
        throw new ScriptBundleError('只有管理员可以直接将搬运剧本打包发布到公共社区', 403);
    }

    let existingThreadWorkId = '';
    if (normalized.publishToCommunity && normalized.externalSource) {
        const lookup = findExistingFengyueCommunityWork(request.user.profile.handle, normalized.externalSource);
        if (lookup.duplicateRow) {
            const work = workStats(lookup.duplicateRow, request.user.profile.handle, request.user.profile.admin);
            return {
                status: 'duplicate',
                story: null,
                storyId: '',
                characterAvatar: '',
                worldName: '',
                modIds: [],
                installedMods: [],
                workId: work.id,
                work,
            };
        }
        existingThreadWorkId = lookup.existingThreadWorkId;
    }

    return withUserLock(request.user?.profile?.handle, async () => {
        const journal = createRollbackJournal();
        try {
            const storiesDir = ensureStoriesDirectory(request);
            const existingStoryCount = fs.readdirSync(storiesDir).filter(file => file.endsWith('.json')).length;
            if (existingStoryCount >= USER_STORY_MAX_COUNT) {
                throw new ScriptBundleError(`故事数量已达到 ${USER_STORY_MAX_COUNT} 个上限，请先清理旧故事`);
            }

            // 1. 世界书写入或同内容复用
            let installedWorldName = '';
            if (normalized.world) {
                const worldsDir = request.user.directories.worlds;
                journal.captureDirectory(worldsDir);
                fs.mkdirSync(worldsDir, { recursive: true });
                const preferredPath = path.join(worldsDir, `${normalized.world.name}.json`);
                let reuseExistingWorld = false;
                if (fs.existsSync(preferredPath)) {
                    const existingWorld = safeJson(fs.readFileSync(preferredPath, 'utf8'), null);
                    if (existingWorld && JSON.stringify(existingWorld.entries || {}) === JSON.stringify(normalized.world.data.entries)) {
                        reuseExistingWorld = true;
                        installedWorldName = normalized.world.name;
                    }
                }
                if (!reuseExistingWorld) {
                    installedWorldName = uniqueName(worldsDir, normalized.world.name, '.json');
                    const targetWorldPath = path.join(worldsDir, `${installedWorldName}.json`);
                    journal.captureFile(targetWorldPath);
                    writeFileSyncAtomic(
                        targetWorldPath,
                        JSON.stringify({ name: installedWorldName, entries: normalized.world.data.entries }, null, 4),
                        'utf8',
                    );
                }
            }

            // 2. 主持角色卡创建或复用
            const charactersDir = request.user.directories.characters;
            journal.captureDirectory(charactersDir);
            fs.mkdirSync(charactersDir, { recursive: true });
            let characterAvatar = '';

            if (normalized.hostCharacter.mode === 'reuse') {
                const targetPath = path.resolve(charactersDir, normalized.hostCharacter.existingAvatar);
                if (!targetPath.startsWith(`${charactersDir}${path.sep}`) || !fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
                    throw new ScriptBundleError('所选的复用主持角色卡不存在');
                }
                characterAvatar = normalized.hostCharacter.existingAvatar;
            } else {
                const host = normalized.hostCharacter;
                const preferredAvatar = `${host.name}.png`;
                const preferredCharPath = path.join(charactersDir, preferredAvatar);
                let reusedHost = false;
                if (!normalized.hostHasCustomCover && fs.existsSync(preferredCharPath)) {
                    try {
                        const existingRaw = await readCharacterData(preferredCharPath);
                        const existingObj = existingRaw ? safeJson(existingRaw, null) : null;
                        const existingData = existingObj?.data || existingObj;
                        if (
                            existingData
                            && String(existingData.description || '').trim() === host.description
                            && String(existingData.system_prompt || '').trim() === host.system_prompt
                            && String(existingData.post_history_instructions || '').trim() === host.post_history_instructions
                        ) {
                            characterAvatar = preferredAvatar;
                            reusedHost = true;
                        }
                    } catch {
                        // 无法解析既有同名卡时安全退回创建新文件名
                    }
                }

                if (!reusedHost) {
                    const characterBase = uniqueName(charactersDir, host.name, '.png');
                    characterAvatar = `${characterBase}.png`;
                    const targetCharPath = path.join(charactersDir, characterAvatar);
                    journal.captureFile(targetCharPath);
                    const formattedV2 = charaFormatData({
                        ch_name: host.name,
                        description: host.description,
                        personality: host.personality,
                        scenario: host.scenario,
                        first_mes: host.first_mes,
                        mes_example: host.mes_example,
                        creator_notes: host.creator_notes,
                        system_prompt: host.system_prompt,
                        post_history_instructions: host.post_history_instructions,
                        tags: host.tags,
                        world: '',
                    }, request.user.directories);
                    const coverInput = normalized.hostHasCustomCover && normalized.coverParsed
                        ? normalized.coverParsed.buffer
                        : DEFAULT_AVATAR_PATH;
                    const written = await writeCharacterData(coverInput, JSON.stringify(formattedV2), characterBase, request);
                    if (!written) {
                        throw new ScriptBundleError('主持角色卡写入失败', 500);
                    }
                    if (request.user.directories.thumbnailsAvatar) {
                        const thumbPath = path.join(request.user.directories.thumbnailsAvatar, characterAvatar);
                        journal.captureFile(thumbPath);
                        await generateThumbnail(request.user.directories, 'avatar', characterAvatar).catch(() => undefined);
                    }
                    const chatDir = path.join(request.user.directories.chats, characterBase);
                    journal.captureDirectory(chatDir);
                    fs.mkdirSync(chatDir, { recursive: true });
                }
            }

            // 3. 提示词 MOD 安装（默认 enabled: false 全局关闭，仅挂载到本故事卡）
            const { importedIds, installedMods } = installMods(request, normalized.mods, {
                reuseAnyState: false,
                journal,
            });
            const installedModIds = normalized.mods
                .map(mod => importedIds.get(mod.id))
                .filter(Boolean);

            // 4. 故事卡落盘
            const storyId = crypto.randomUUID();
            let separateCover = { coverAssetId: '', coverImage: '' };
            if (normalized.storyHasSeparateCover && normalized.coverParsed) {
                separateCover = saveSeparateStoryCoverAsset(request, normalized.coverParsed, storyId, journal);
            }
            const story = normalizeStory({
                id: storyId,
                ...normalized.story,
                characterAvatar,
                world: installedWorldName,
                modIds: installedModIds,
                ...(separateCover.coverAssetId ? separateCover : {}),
            });
            const { filePath: storyPath } = getStoryPath(request, story.id);
            journal.captureFile(storyPath);
            writeFileSyncAtomic(storyPath, JSON.stringify(story, null, 4), 'utf8');
            storySummaryCache.delete(storyPath);

            // 5. 可选：直接打包发布到公共社区
            let publishedWork = null;
            if (normalized.publishToCommunity) {
                const publishResult = await publishCommunitySource(
                    request,
                    {
                        ...(existingThreadWorkId ? { workId: existingThreadWorkId } : {}),
                        sourceType: 'story',
                        sourceId: story.id,
                        title: story.title,
                        summary: story.summary,
                        tags: story.tags,
                        versionNote: normalized.versionNote,
                    },
                    normalized.externalSource ? { externalSource: normalized.externalSource } : {},
                );
                publishedWork = publishResult.work;
            }

            journal.commit();
            return {
                status: publishedWork ? 'published' : 'installed',
                story,
                storyId: story.id,
                characterAvatar,
                worldName: installedWorldName,
                modIds: installedModIds,
                installedMods,
                workId: publishedWork?.id || '',
                work: publishedWork,
            };
        } catch (error) {
            try {
                journal.rollback();
            } catch (rollbackError) {
                console.error('AIBAR script bundle rollback failed:', rollbackError);
            }
            throw error;
        }
    });
}

router.post('/script-bundles/install', scriptBundleInstallLimiter, async (request, response) => {
    try {
        const result = await installScriptBundle(request, request.body || {});
        return response.status(result.status === 'duplicate' ? 200 : 201).json(result);
    } catch (error) {
        const status = error instanceof ScriptBundleError || error instanceof CommunityPublishError
            ? error.status
            : publicErrorStatus(error);
        if (status >= 500) {
            console.error('AIBAR script bundle install failed:', error);
        }
        return response.status(status).json({
            error: error instanceof ScriptBundleError || error instanceof CommunityPublishError
                ? error.message
                : publicError(error, '互动剧本导入失败'),
        });
    }
});

router.post('/script-bundles/install-batch', scriptBundleInstallLimiter, requireAdminMiddleware, async (request, response) => {
    try {
        const items = request.body?.items;
        if (!Array.isArray(items) || !items.length) {
            return response.status(400).json({ error: '批量剧本列表不能为空' });
        }
        if (items.length > MAX_BATCH_ITEMS) {
            return response.status(400).json({ error: `单批最多支持 ${MAX_BATCH_ITEMS} 个互动剧本` });
        }

        const results = [];
        for (let index = 0; index < items.length; index += 1) {
            const rawItem = items[index];
            const appId = typeof rawItem?.externalSource?.appId === 'string' ? rawItem.externalSource.appId.trim() : '';
            const title = typeof rawItem?.story?.title === 'string' ? rawItem.story.title.trim() : `第 ${index + 1} 项`;
            try {
                const outcome = await installScriptBundle(request, rawItem);
                results.push({
                    index,
                    appId,
                    title: outcome.story?.title || outcome.work?.title || title,
                    status: outcome.status,
                    storyId: outcome.storyId,
                    characterAvatar: outcome.characterAvatar,
                    worldName: outcome.worldName,
                    modIds: outcome.modIds,
                    workId: outcome.workId,
                    versionNumber: outcome.work?.versionNumber || 1,
                });
            } catch (error) {
                results.push({
                    index,
                    appId,
                    title,
                    status: 'failed',
                    storyId: '',
                    characterAvatar: '',
                    worldName: '',
                    modIds: [],
                    workId: '',
                    error: error instanceof ScriptBundleError || error instanceof CommunityPublishError
                        ? error.message
                        : publicError(error, '互动剧本导入失败'),
                });
            }
        }
        return response.json({ results });
    } catch (error) {
        console.error('AIBAR script bundle batch install failed:', error);
        return response.status(publicErrorStatus(error)).json({
            error: publicError(error, '批量导入互动剧本失败'),
        });
    }
});
