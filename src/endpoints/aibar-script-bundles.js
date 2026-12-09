import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import fetch from 'node-fetch';
import sanitize from 'sanitize-filename';
import { sync as writeFileSyncAtomic } from 'write-file-atomic';

import { DEFAULT_AVATAR_PATH } from '../constants.js';
import { publicError, publicErrorStatus } from '../aibar-errors.js';
import { PrivateRequestAgent } from '../private-request-filter.js';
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
const FENGYUE_PAGE_HOSTS = new Set(['aifuck.cc', 'www.aifuck.cc', 'aigirlfriend.baby', 'www.aigirlfriend.baby']);
const FETCH_SOURCE_MAX_HTML_BYTES = 2 * 1024 * 1024;
const FETCH_SOURCE_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const FETCH_SOURCE_TIMEOUT_MS = 15_000;
const FETCH_SOURCE_MAX_REDIRECTS = 3;

const safePublicAgent = new PrivateRequestAgent({
    privateAddressWhitelist: [],
    logBlocked: true,
    logAllowed: false,
    allowUnresolvedHosts: false,
    enableKeepAlive: false,
});

export const DEFAULT_SCRIPT_HOST_RULES = '你担任主持人和共同编剧，描写环境，扮演非玩家角色。玩家发出台词或行动时，演出人物的回应，把下一项决定留给玩家。玩家说“让她……”“跳到……”或使用【导演】时，照指定的人物、地点、事件与结果直接写下一幕。玩家说“改成……”或使用【修订】时，只替换点名的事实，保留同一场景的其他条件，之后沿用修订版。不要把创作指令写成角色听到的台词。';

const scriptBundleInstallLimiter = createUserRateLimiter({
    points: 20,
    duration: 60,
    message: '互动剧本导入过于频繁，请稍后再试',
});

const scriptSourceFetchLimiter = createUserRateLimiter({
    points: 20,
    duration: 60,
    message: '外部页面解析过于频繁，请稍后再试',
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

    let duplicateWorkRow = null;
    let existingThreadWorkId = '';
    if (normalized.publishToCommunity && normalized.externalSource) {
        const lookup = findExistingFengyueCommunityWork(request.user.profile.handle, normalized.externalSource);
        duplicateWorkRow = lookup.duplicateRow;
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

            // 5. 可选：打包发布到公共社区（若公共区已有同指纹作品则直接关联，不重复发帖，同时保留当前用户的私人可玩副本）
            let publishedWork = null;
            let finalStatus = 'installed';
            if (normalized.publishToCommunity) {
                const latestDuplicateRow = duplicateWorkRow
                    || (normalized.externalSource
                        ? findExistingFengyueCommunityWork(request.user.profile.handle, normalized.externalSource).duplicateRow
                        : null);
                if (latestDuplicateRow) {
                    publishedWork = workStats(latestDuplicateRow, request.user.profile.handle, request.user.profile.admin);
                    finalStatus = 'duplicate';
                } else {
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
                    finalStatus = 'published';
                }
            }

            journal.commit();
            return {
                status: finalStatus,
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

router.post('/script-bundles/install-batch', scriptBundleInstallLimiter, async (request, response) => {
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

export function validateFengyueSourceUrl(rawUrl) {
    const text = cleanText(rawUrl, '卡片链接', 1024, { allowEmpty: false, allowNewlines: false });
    let parsed;
    try {
        parsed = new URL(text);
    } catch {
        throw new ScriptBundleError('请输入有效的 HTTPS 链接');
    }
    if (
        parsed.protocol !== 'https:'
        || parsed.username
        || parsed.password
        || parsed.port
        || !FENGYUE_PAGE_HOSTS.has(parsed.hostname.toLowerCase())
    ) {
        throw new ScriptBundleError('仅支持 AI 风月 (aifuck.cc / aigirlfriend.baby) 的标准 HTTPS 链接');
    }
    parsed.hash = '';
    const allowedParams = new Set(['ranking', 'display', 'id', 'tab', 'page', 'category', 'tag', 'q', 'sort']);
    for (const key of [...parsed.searchParams.keys()]) {
        if (!allowedParams.has(key)) parsed.searchParams.delete(key);
    }
    return parsed;
}

function extractAppIdFromPathname(pathname) {
    const uuidMatch = String(pathname || '').match(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i);
    if (uuidMatch) return uuidMatch[1].toLowerCase();
    const routeMatch = String(pathname || '').match(/\/(?:[a-z]{2}(?:-[A-Z]{2})?\/)?(?:explore\/(?:apps|characters|installed)|apps?|characters?)\/([A-Za-z0-9._:-]{4,120})(?:\/|$)/i);
    return routeMatch ? routeMatch[1] : '';
}

function isExploreListingPathname(pathname) {
    return /^\/(?:[a-z]{2}(?:-[A-Z]{2})?\/)?explore(?:\/(?:apps|characters))?\/?$/i.test(String(pathname || ''));
}

function decodeHtmlEntities(input) {
    return String(input || '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&#x27;/gi, '\'')
        .replace(/&#(\d+);/g, (_m, dec) => {
            const code = Number(dec);
            return Number.isFinite(code) && code > 31 && code < 0x10ffff ? String.fromCodePoint(code) : '';
        });
}

function stripSiteTitleSuffix(title) {
    return String(title || '')
        .replace(/\s*(?:[-|｜·—]\s*(?:AI\s*风月|AI风月|AIFuck|aifuck\.cc|aigirlfriend\.baby))+$/i, '')
        .trim();
}

function extractMetaMap(html) {
    const meta = new Map();
    const tagRe = /<meta\b[^>]*>/gi;
    let match;
    while ((match = tagRe.exec(html)) !== null) {
        const tag = match[0];
        const keyMatch = tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i);
        const valMatch = tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i);
        if (keyMatch && valMatch) {
            const key = keyMatch[1].toLowerCase().trim();
            const val = decodeHtmlEntities(valMatch[1]).trim();
            if (val && !meta.has(key)) meta.set(key, val);
        }
    }
    return meta;
}

function htmlToReadableText(html) {
    const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
    const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
    let fragment = mainMatch?.[1] || bodyMatch?.[1] || html;
    fragment = fragment
        .replace(/<(?:script|style|svg|noscript|iframe|nav|footer)\b[^>]*>[\s\S]*?<\/(?:script|style|svg|noscript|iframe|nav|footer)>/gi, ' ')
        .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
        .replace(/<\/(?:p|div|section|article|li|h[1-6]|tr|blockquote|summary|details)>/gi, '\n');
    fragment = fragment.replace(/<[^>]+>/g, ' ');
    return decodeHtmlEntities(fragment)
        .replace(/[ \t]+/g, ' ')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, 18_000);
}

function collectStructuredObjectsFromNextHtml(html) {
    const parsedObjects = [];
    const nextDataMatch = html.match(/<script\b[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (nextDataMatch?.[1]) {
        const obj = safeJson(nextDataMatch[1].trim(), null);
        if (obj) parsedObjects.push(obj);
    }

    const flightRe = /self\.__next_f\.push\(\[\s*\d+\s*,\s*("(?:\\.|[^"\\])*")\s*\]\)/g;
    let match;
    let combinedFlight = '';
    while ((match = flightRe.exec(html)) !== null) {
        const strChunk = safeJson(match[1], '');
        if (typeof strChunk === 'string' && strChunk) {
            combinedFlight += strChunk;
        }
    }
    if (combinedFlight) {
        for (const line of combinedFlight.split('\n')) {
            const colonIdx = line.indexOf(':');
            if (colonIdx < 0) continue;
            const jsonPart = line.slice(colonIdx + 1).trim();
            if ((jsonPart.startsWith('{') && jsonPart.endsWith('}')) || (jsonPart.startsWith('[') && jsonPart.endsWith(']'))) {
                const parsed = safeJson(jsonPart, null);
                if (parsed) parsedObjects.push(parsed);
            }
        }
    }
    return parsedObjects;
}

function harvestCandidatesFromJson(roots, baseUrl) {
    const byId = new Map();
    const detailNotes = [];
    const visited = new Set();

    function walk(node, depth = 0) {
        if (!node || typeof node !== 'object' || depth > 14 || visited.has(node)) return;
        visited.add(node);
        if (Array.isArray(node)) {
            for (const item of node) walk(item, depth + 1);
            return;
        }

        const rawId = typeof node.id === 'string' ? node.id.trim()
            : typeof node.appId === 'string' ? node.appId.trim()
                : typeof node.app_id === 'string' ? node.app_id.trim()
                    : typeof node.uuid === 'string' ? node.uuid.trim()
                        : '';
        const rawTitle = typeof node.title === 'string' ? node.title.trim()
            : typeof node.name === 'string' ? node.name.trim()
                : '';
        const rawSummary = typeof node.description === 'string' ? node.description.trim()
            : typeof node.summary === 'string' ? node.summary.trim()
                : typeof node.intro === 'string' ? node.intro.trim()
                    : typeof node.bio === 'string' ? node.bio.trim()
                        : '';

        if (rawId && rawTitle && /^[A-Za-z0-9._:-]{6,120}$/.test(rawId) && rawTitle.length <= 160) {
            const rawTags = Array.isArray(node.tags)
                ? node.tags.map(t => (typeof t === 'string' ? t : typeof t?.name === 'string' ? t.name : '')).map(s => s.trim()).filter(Boolean)
                : [];
            const rawAuthor = typeof node.authorName === 'string' ? node.authorName.trim()
                : typeof node.author === 'string' ? node.author.trim()
                    : typeof node.creator?.name === 'string' ? node.creator.name.trim()
                        : typeof node.user?.name === 'string' ? node.user.name.trim()
                            : '';
            const rawCover = typeof node.cover === 'string' ? node.cover.trim()
                : typeof node.coverUrl === 'string' ? node.coverUrl.trim()
                    : typeof node.avatar === 'string' ? node.avatar.trim()
                        : typeof node.image === 'string' ? node.image.trim()
                            : '';
            let coverUrl = '';
            if (rawCover) {
                try {
                    const resolved = new URL(rawCover, baseUrl);
                    if (resolved.protocol === 'https:') coverUrl = resolved.toString();
                } catch {
                    // ignore invalid cover url
                }
            }
            const kindPath = String(baseUrl.pathname).includes('/characters') ? 'characters' : 'apps';
            const itemUrl = new URL(`/zh/explore/${kindPath}/${encodeURIComponent(rawId)}`, baseUrl.origin).toString();

            const prev = byId.get(rawId);
            byId.set(rawId, {
                appId: rawId,
                title: rawTitle || prev?.title || '',
                summary: (rawSummary.length > (prev?.summary?.length || 0) ? rawSummary : prev?.summary || '').slice(0, 600),
                authorName: rawAuthor || prev?.authorName || '',
                tags: [...new Set([...(prev?.tags || []), ...rawTags])].slice(0, 12),
                coverUrl: coverUrl || prev?.coverUrl || '',
                sourceUrl: prev?.sourceUrl || itemUrl,
            });
        }

        for (const extraKey of ['greeting', 'first_mes', 'opening', 'scenario', 'system_prompt', 'prompt', 'rules']) {
            if (typeof node[extraKey] === 'string' && node[extraKey].trim().length > 10) {
                detailNotes.push(`【${extraKey}】\n${node[extraKey].trim().slice(0, 4000)}`);
            }
        }

        for (const value of Object.values(node)) {
            if (value && typeof value === 'object') walk(value, depth + 1);
        }
    }

    for (const root of roots) walk(root, 0);
    return { items: [...byId.values()], detailNotes };
}

function harvestCandidatesFromAnchors(html, baseUrl) {
    const items = new Map();
    const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = anchorRe.exec(html)) !== null) {
        const href = decodeHtmlEntities(match[1]).trim();
        let resolved;
        try {
            resolved = new URL(href, baseUrl.origin);
        } catch {
            continue;
        }
        if (!FENGYUE_PAGE_HOSTS.has(resolved.hostname.toLowerCase())) continue;
        const appId = extractAppIdFromPathname(resolved.pathname);
        if (!appId) continue;

        const innerHtml = match[2];
        const imgMatch = innerHtml.match(/<img\b[^>]*src=["']([^"']+)["']/i);
        let coverUrl = '';
        if (imgMatch?.[1]) {
            try {
                const imgUrl = new URL(decodeHtmlEntities(imgMatch[1]), baseUrl.origin);
                if (imgUrl.protocol === 'https:') coverUrl = imgUrl.toString();
            } catch {
                // ignore
            }
        }
        const headingMatch = innerHtml.match(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i);
        const rawText = decodeHtmlEntities(innerHtml.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
        const headingText = headingMatch
            ? decodeHtmlEntities(headingMatch[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
            : '';
        const title = (headingText || rawText.split(/[·｜|\n]/)[0] || '').trim().slice(0, 120);
        if (!title || title.length < 2) continue;
        const summary = headingText && rawText.startsWith(headingText)
            ? rawText.slice(headingText.length).trim().slice(0, 300)
            : rawText.slice(title.length).trim().slice(0, 300);

        resolved.hash = '';
        resolved.search = '';
        if (!items.has(appId)) {
            items.set(appId, {
                appId,
                title,
                summary,
                authorName: '',
                tags: [],
                coverUrl,
                sourceUrl: resolved.toString(),
            });
        }
    }
    return [...items.values()];
}

function isAntiBotOrLoginGate(status, headers, html, finalUrl) {
    if ([401, 403, 429, 503].includes(status)) return true;
    if (headers?.get?.('cf-mitigated')) return true;
    if (/\/(?:login|sign-?in|auth)(?:\/|$)/i.test(finalUrl.pathname)) return true;
    const snippet = String(html || '').slice(0, 16_384);
    if (/<title>\s*(?:Just a moment\.\.\.|Attention Required!\s*\|\s*Cloudflare|请稍候\.\.\.)\s*<\/title>/i.test(snippet)) {
        return true;
    }
    if (/cf-turnstile|\/cdn-cgi\/challenge-platform\//i.test(snippet) && snippet.length < 32_768) {
        return true;
    }
    return false;
}

async function fetchStreamedBuffer(targetUrl, {
    fetchImpl = fetch,
    maxBytes,
    accept,
    validateRedirectUrl,
}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_SOURCE_TIMEOUT_MS);
    let currentUrl = targetUrl;
    let upstream = null;
    try {
        for (let hop = 0; hop <= FETCH_SOURCE_MAX_REDIRECTS; hop += 1) {
            upstream = await fetchImpl(currentUrl.toString(), {
                method: 'GET',
                redirect: 'manual',
                signal: controller.signal,
                ...(fetchImpl === fetch ? { agent: safePublicAgent } : {}),
                headers: {
                    Accept: accept,
                    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
                    'User-Agent': 'Mozilla/5.0 (compatible; AIBAR-Importer/1.0)',
                },
            });
            if (![301, 302, 303, 307, 308].includes(upstream.status)) break;
            if (hop === FETCH_SOURCE_MAX_REDIRECTS) {
                upstream.body?.destroy?.();
                throw new ScriptBundleError('目标链接重定向次数过多', 502);
            }
            const location = upstream.headers.get('location');
            upstream.body?.destroy?.();
            if (!location) throw new ScriptBundleError('目标链接重定向无效', 502);
            currentUrl = validateRedirectUrl(new URL(location, currentUrl));
        }

        const chunks = [];
        let total = 0;
        if (upstream?.body) {
            if (typeof upstream.body[Symbol.asyncIterator] === 'function') {
                for await (const chunk of upstream.body) {
                    const buf = Buffer.from(chunk);
                    total += buf.byteLength;
                    if (total > maxBytes) {
                        upstream.body?.destroy?.();
                        throw new ScriptBundleError('外部页面响应体积超出安全上限', 413);
                    }
                    chunks.push(buf);
                }
            } else if (typeof upstream.arrayBuffer === 'function') {
                const ab = await upstream.arrayBuffer();
                if (ab.byteLength > maxBytes) {
                    throw new ScriptBundleError('外部页面响应体积超出安全上限', 413);
                }
                chunks.push(Buffer.from(ab));
                total = ab.byteLength;
            }
        }
        return {
            status: upstream?.status || 502,
            headers: upstream?.headers,
            finalUrl: currentUrl,
            buffer: Buffer.concat(chunks, total),
        };
    } finally {
        clearTimeout(timer);
    }
}

async function tryFetchSafeCoverDataUrl(coverUrl, fetchImpl = fetch) {
    if (!coverUrl) return '';
    let parsed;
    try {
        parsed = new URL(coverUrl);
    } catch {
        return '';
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return '';
    try {
        const res = await fetchStreamedBuffer(parsed, {
            fetchImpl,
            maxBytes: FETCH_SOURCE_MAX_IMAGE_BYTES,
            accept: 'image/png,image/jpeg,image/webp,image/*;q=0.8',
            validateRedirectUrl: (next) => {
                if (next.protocol !== 'https:' || next.username || next.password || next.port) {
                    throw new ScriptBundleError('Invalid cover redirect');
                }
                return next;
            },
        });
        if (res.status < 200 || res.status >= 300 || !res.buffer.length) return '';
        const base64 = res.buffer.toString('base64');
        const sniffed = parseImageData(base64);
        const mime = sniffed.format === 'jpg' ? 'image/jpeg' : `image/${sniffed.format}`;
        return `data:${mime};base64,${base64}`;
    } catch {
        return '';
    }
}

export async function fetchAndParseFengyueSource(rawUrl, { fetchImpl = fetch } = {}) {
    const validatedUrl = validateFengyueSourceUrl(rawUrl);
    const requestedAppId = extractAppIdFromPathname(validatedUrl.pathname) || validatedUrl.searchParams.get('id') || '';

    let fetched;
    try {
        fetched = await fetchStreamedBuffer(validatedUrl, {
            fetchImpl,
            maxBytes: FETCH_SOURCE_MAX_HTML_BYTES,
            accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
            validateRedirectUrl: (next) => {
                // 允许跳转到同站点登录页以便上层识别 requires_paste，禁止跳出白名单域名
                if (
                    next.protocol !== 'https:'
                    || next.username
                    || next.password
                    || next.port
                    || !FENGYUE_PAGE_HOSTS.has(next.hostname.toLowerCase())
                ) {
                    throw new ScriptBundleError('目标链接跳转到非允许域名');
                }
                return next;
            },
        });
    } catch (error) {
        if (error instanceof ScriptBundleError) throw error;
        return {
            status: 'requires_paste',
            sourceUrl: validatedUrl.toString(),
            appId: requestedAppId,
            reason: '服务器无法直连该外站链接；请在浏览器打开该页按 Ctrl+A 全选复制并粘贴到下方，即可一键自动生成落库。',
        };
    }

    const html = fetched.buffer.toString('utf8');
    if (isAntiBotOrLoginGate(fetched.status, fetched.headers, html, fetched.finalUrl)) {
        return {
            status: 'requires_paste',
            sourceUrl: validatedUrl.toString(),
            appId: requestedAppId,
            reason: '该页面需要原站浏览器登录态或触发了站点防护；请在浏览器打开该页按 Ctrl+A 全选复制并粘贴到下方，即可一键自动生成落库。',
        };
    }
    if (fetched.status < 200 || fetched.status >= 300) {
        throw new ScriptBundleError(`读取卡片页面失败 (HTTP ${fetched.status})`, 502);
    }

    const meta = extractMetaMap(html);
    const titleTagMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const pageTitle = stripSiteTitleSuffix(
        meta.get('og:title')
        || meta.get('twitter:title')
        || (titleTagMatch ? decodeHtmlEntities(titleTagMatch[1]) : ''),
    );
    const metaDesc = meta.get('og:description') || meta.get('description') || meta.get('twitter:description') || '';
    const metaImage = meta.get('og:image') || meta.get('twitter:image') || '';

    const nextObjects = collectStructuredObjectsFromNextHtml(html);
    const fromJson = harvestCandidatesFromJson(nextObjects, fetched.finalUrl);
    const fromAnchors = harvestCandidatesFromAnchors(html, fetched.finalUrl);

    const mergedItemsMap = new Map();
    for (const item of [...fromJson.items, ...fromAnchors]) {
        const existing = mergedItemsMap.get(item.appId);
        if (!existing) {
            mergedItemsMap.set(item.appId, item);
        } else {
            mergedItemsMap.set(item.appId, {
                ...existing,
                title: existing.title || item.title,
                summary: existing.summary.length >= item.summary.length ? existing.summary : item.summary,
                authorName: existing.authorName || item.authorName,
                tags: [...new Set([...existing.tags, ...item.tags])].slice(0, 12),
                coverUrl: existing.coverUrl || item.coverUrl,
                sourceUrl: existing.sourceUrl || item.sourceUrl,
            });
        }
    }
    const mergedItems = [...mergedItemsMap.values()];

    if (isExploreListingPathname(fetched.finalUrl.pathname) && !requestedAppId) {
        if (!mergedItems.length) {
            return {
                status: 'requires_paste',
                sourceUrl: validatedUrl.toString(),
                appId: '',
                reason: '该榜单页未返回公开静态卡片列表（需浏览器会话渲染）；可直接粘贴单个卡片链接，或把页面内容复制粘贴到下方一键自动生成。',
            };
        }
        return {
            status: 'ok',
            kind: 'list',
            sourceUrl: validatedUrl.toString(),
            title: pageTitle || '风月互动榜单',
            items: mergedItems.slice(0, 40),
        };
    }

    const finalAppId = requestedAppId
        || extractAppIdFromPathname(fetched.finalUrl.pathname)
        || (mergedItems.length === 1 ? mergedItems[0].appId : '');
    const matchedItem = (finalAppId && mergedItemsMap.get(finalAppId)) || mergedItems[0] || null;
    const readableText = htmlToReadableText(html);
    const finalTitle = stripSiteTitleSuffix(matchedItem?.title || pageTitle);
    const finalSummary = matchedItem?.summary || metaDesc;
    const finalTags = matchedItem?.tags || [];
    const finalAuthor = matchedItem?.authorName || '';

    const combinedNotes = [
        finalSummary ? `【简介】\n${finalSummary}` : '',
        ...fromJson.detailNotes,
        readableText ? `【页面可见内容】\n${readableText}` : '',
    ].filter(Boolean).join('\n\n').slice(0, 18_000);

    if (!finalTitle && combinedNotes.length < 20) {
        return {
            status: 'requires_paste',
            sourceUrl: validatedUrl.toString(),
            appId: finalAppId,
            reason: '该页面属于登录后动态渲染页面；请在浏览器打开该页按 Ctrl+A 全选复制并粘贴到下方，即可一键自动生成落库。',
        };
    }

    let resolvedCoverUrl = matchedItem?.coverUrl || '';
    if (!resolvedCoverUrl && metaImage) {
        try {
            resolvedCoverUrl = new URL(metaImage, fetched.finalUrl.origin).toString();
        } catch {
            resolvedCoverUrl = '';
        }
    }
    const coverDataUrl = await tryFetchSafeCoverDataUrl(resolvedCoverUrl, fetchImpl);

    return {
        status: 'ok',
        kind: 'single',
        sourceUrl: validatedUrl.toString(),
        appId: finalAppId,
        title: finalTitle || '未命名风月卡片',
        authorName: finalAuthor,
        summary: finalSummary,
        tags: finalTags,
        coverDataUrl,
        rawNotes: combinedNotes,
    };
}

router.post('/script-bundles/fetch-source', scriptSourceFetchLimiter, async (request, response) => {
    try {
        const result = await fetchAndParseFengyueSource(request.body?.url);
        return response.json(result);
    } catch (error) {
        const status = error instanceof ScriptBundleError ? error.status : publicErrorStatus(error);
        return response.status(status).json({
            error: error instanceof ScriptBundleError ? error.message : publicError(error, '卡片链接解析失败'),
        });
    }
});
