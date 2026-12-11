import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import sanitize from 'sanitize-filename';
import { sync as writeFileSyncAtomic } from 'write-file-atomic';

import { isSafePrivateFileName, safeJson, uniqueName } from '../aibar-community-shared.js';
import { publicError, publicErrorStatus } from '../aibar-errors.js';
import { withUserLock } from '../aibar-user-locks.js';
import {
    diskCache,
    evictCharacterCachesForFile,
    getCharaCardV2,
    readCharacterData,
    scanCharacterList,
    writeCharacterData,
} from './characters.js';
import { invalidateWorldInfoListCache } from './worldinfo.js';

export const router = express.Router();

const MAX_SNAPSHOTS_PER_CHARACTER = 10;
const MAX_SNAPSHOT_CARD_BYTES = 32 * 1024 * 1024;
const DUPLICATE_STEM_SUFFIX = /(?:\s*\[[0-9a-f]{8,16}\]|-\d+)$/i;

let lastSnapshotTimestampMs = 0;

function nextSnapshotIso() {
    const now = Math.max(Date.now(), lastSnapshotTimestampMs + 1);
    lastSnapshotTimestampMs = now;
    return new Date(now).toISOString();
}

export function isValidCharacterAvatarName(avatar) {
    return typeof avatar === 'string'
        && isSafePrivateFileName(avatar, '.png')
        && sanitize(avatar) === avatar;
}

export function compareDuplicateCardPriority(a, b) {
    const aFav = a?.fav === true || a?.fav === 'true' ? 0 : 1;
    const bFav = b?.fav === true || b?.fav === 'true' ? 0 : 1;
    if (aFav !== bFav) return aFav - bFav;

    const aStem = path.parse(String(a?.avatar || '')).name;
    const bStem = path.parse(String(b?.avatar || '')).name;
    const aPenalized = DUPLICATE_STEM_SUFFIX.test(aStem) ? 1 : 0;
    const bPenalized = DUPLICATE_STEM_SUFFIX.test(bStem) ? 1 : 0;
    if (aPenalized !== bPenalized) return aPenalized - bPenalized;

    const aChatSize = Number(a?.chat_size) || 0;
    const bChatSize = Number(b?.chat_size) || 0;
    if (aChatSize !== bChatSize) return bChatSize - aChatSize;

    const aDate = Number(a?.date_added) || 0;
    const bDate = Number(b?.date_added) || 0;
    if (aDate !== bDate) return aDate - bDate;

    return String(a?.avatar || '').localeCompare(String(b?.avatar || ''));
}

async function scanFlatDirectoryFiles(dirPath, predicate) {
    if (!dirPath) return { count: 0, bytes: 0, sizesByName: new Map() };
    let dirents;
    try {
        dirents = await fs.promises.readdir(dirPath, { withFileTypes: true });
    } catch {
        return { count: 0, bytes: 0, sizesByName: new Map() };
    }
    let count = 0;
    let bytes = 0;
    const sizesByName = new Map();
    for (const entry of dirents) {
        if (!entry.isFile() || !predicate(entry.name)) continue;
        try {
            const stat = await fs.promises.stat(path.join(dirPath, entry.name));
            count += 1;
            bytes += stat.size;
            sizesByName.set(entry.name, stat.size);
        } catch {
            // Ignore concurrently removed files
        }
    }
    return { count, bytes, sizesByName };
}

async function scanChatDirectoryStats(chatsDir, groupChatsDir) {
    let count = 0;
    let bytes = 0;
    const visitedDirs = new Set();

    const scanDirRecursiveOneLevel = async (baseDir) => {
        if (!baseDir) return;
        const resolvedBase = path.resolve(baseDir);
        if (visitedDirs.has(resolvedBase)) return;
        visitedDirs.add(resolvedBase);

        let dirents;
        try {
            dirents = await fs.promises.readdir(resolvedBase, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of dirents) {
            const fullPath = path.join(resolvedBase, entry.name);
            if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
                try {
                    const stat = await fs.promises.stat(fullPath);
                    count += 1;
                    bytes += stat.size;
                } catch {
                    // Ignore concurrently removed files
                }
            } else if (entry.isDirectory()) {
                visitedDirs.add(path.resolve(fullPath));
                let subDirents;
                try {
                    subDirents = await fs.promises.readdir(fullPath, { withFileTypes: true });
                } catch {
                    continue;
                }
                for (const sub of subDirents) {
                    if (!sub.isFile() || !sub.name.toLowerCase().endsWith('.jsonl')) continue;
                    try {
                        const stat = await fs.promises.stat(path.join(fullPath, sub.name));
                        count += 1;
                        bytes += stat.size;
                    } catch {
                        // Ignore concurrently removed files
                    }
                }
            }
        }
    };

    await scanDirRecursiveOneLevel(chatsDir);
    await scanDirRecursiveOneLevel(groupChatsDir);
    return { count, bytes };
}

router.get('/storage/summary', async (request, response) => {
    try {
        response.setHeader('Cache-Control', 'no-store');
        const dirs = request.user.directories;
        const storiesDir = dirs.root ? path.resolve(dirs.root, 'aibar', 'stories') : '';
        const imagesDir = dirs.root ? path.resolve(dirs.root, 'aibar', 'images') : '';

        const [
            characterFiles,
            chats,
            stories,
            worlds,
            images,
            summaries,
        ] = await Promise.all([
            scanFlatDirectoryFiles(dirs.characters, name => name.toLowerCase().endsWith('.png')),
            scanChatDirectoryStats(dirs.chats, dirs.groupChats),
            scanFlatDirectoryFiles(storiesDir, name => name.toLowerCase().endsWith('.json')),
            scanFlatDirectoryFiles(dirs.worlds, name => name.toLowerCase().endsWith('.json')),
            scanFlatDirectoryFiles(imagesDir, name => name.toLowerCase() !== 'index.json'),
            scanCharacterList(dirs, 'aibar-summary'),
        ]);

        const byHash = new Map();
        for (const card of summaries) {
            if (!card?.content_hash || !isValidCharacterAvatarName(card.avatar)) continue;
            if (!characterFiles.sizesByName.has(card.avatar)) continue;
            const list = byHash.get(card.content_hash) || [];
            list.push(card);
            byHash.set(card.content_hash, list);
        }

        let duplicateGroups = 0;
        let redundantCharacterFiles = 0;
        let reclaimableBytes = 0;
        for (const group of byHash.values()) {
            if (group.length <= 1) continue;
            duplicateGroups += 1;
            const ordered = [...group].sort(compareDuplicateCardPriority);
            for (const dup of ordered.slice(1)) {
                redundantCharacterFiles += 1;
                reclaimableBytes += characterFiles.sizesByName.get(dup.avatar) || 0;
            }
        }

        const characters = { count: characterFiles.count, bytes: characterFiles.bytes };
        const storiesSummary = { count: stories.count, bytes: stories.bytes };
        const worldsSummary = { count: worlds.count, bytes: worlds.bytes };
        const imagesSummary = { count: images.count, bytes: images.bytes };
        const totalBytes = characters.bytes + chats.bytes + storiesSummary.bytes + worldsSummary.bytes + imagesSummary.bytes;

        return response.json({
            characters,
            chats,
            stories: storiesSummary,
            worlds: worldsSummary,
            images: imagesSummary,
            totalBytes,
            duplicateGroups,
            redundantCharacterFiles,
            reclaimableBytes,
        });
    } catch (error) {
        console.error('AIBAR storage summary failed:', error);
        return response.status(publicErrorStatus(error)).json({ error: publicError(error, '存储统计读取失败') });
    }
});

function getCharacterSnapshotsDirectory(request, avatar) {
    const bucket = crypto.createHash('sha256').update(avatar).digest('hex').slice(0, 16);
    const baseDir = path.resolve(request.user.directories.root, 'aibar', 'card-snapshots');
    const dir = path.resolve(baseDir, bucket);
    if (!dir.startsWith(`${baseDir}${path.sep}`)) {
        throw new Error('Invalid snapshot directory');
    }
    return dir;
}

function isValidSnapshotId(id) {
    return typeof id === 'string'
        && /^[a-zA-Z0-9_-]{4,120}$/.test(id)
        && sanitize(id) === id;
}

function listCharacterSnapshotRecords(snapshotDir, avatar) {
    if (!fs.existsSync(snapshotDir)) return [];
    const records = [];
    for (const file of fs.readdirSync(snapshotDir)) {
        if (!file.endsWith('.json')) continue;
        const filePath = path.join(snapshotDir, file);
        try {
            const stat = fs.statSync(filePath);
            if (!stat.isFile()) continue;
            const parsed = safeJson(fs.readFileSync(filePath, 'utf8'), null);
            if (!parsed || parsed.avatar !== avatar || !parsed.id) continue;
            records.push({
                filePath,
                sizeBytes: stat.size,
                mtimeMs: stat.mtimeMs,
                summary: {
                    id: String(parsed.id),
                    avatar: String(parsed.avatar),
                    characterName: String(parsed.characterName || ''),
                    label: String(parsed.label || ''),
                    createdAt: String(parsed.createdAt || ''),
                    sizeBytes: stat.size,
                },
            });
        } catch {
            // Skip unreadable snapshot files
        }
    }
    records.sort((a, b) => (
        String(b.summary.createdAt).localeCompare(String(a.summary.createdAt))
        || (b.mtimeMs - a.mtimeMs)
        || String(b.summary.id).localeCompare(String(a.summary.id))
    ));
    return records;
}

router.post('/characters/snapshots/list', (request, response) => {
    try {
        const avatar = String(request.body?.avatar || '').trim();
        if (!isValidCharacterAvatarName(avatar)) {
            return response.status(400).json({ error: '无效的角色文件名' });
        }
        const snapshotDir = getCharacterSnapshotsDirectory(request, avatar);
        const records = listCharacterSnapshotRecords(snapshotDir, avatar);
        return response.json({ snapshots: records.map(item => item.summary) });
    } catch (error) {
        console.error('AIBAR snapshot list failed:', error);
        return response.status(publicErrorStatus(error)).json({ error: publicError(error, '读取角色快照失败') });
    }
});

router.post('/characters/snapshots/create', async (request, response) => {
    return withUserLock(request.user?.profile?.handle, async () => {
        try {
            const avatar = String(request.body?.avatar || '').trim();
            if (!isValidCharacterAvatarName(avatar)) {
                return response.status(400).json({ error: '无效的角色文件名' });
            }
            const charactersDir = path.resolve(request.user.directories.characters);
            const characterPath = path.resolve(charactersDir, avatar);
            if (!characterPath.startsWith(`${charactersDir}${path.sep}`) || !fs.existsSync(characterPath)) {
                return response.status(404).json({ error: '角色不存在' });
            }

            const raw = await readCharacterData(characterPath);
            if (typeof raw !== 'string' || !raw) {
                return response.status(400).json({ error: '无法读取角色卡元数据' });
            }
            if (Buffer.byteLength(raw, 'utf8') > MAX_SNAPSHOT_CARD_BYTES) {
                return response.status(413).json({ error: '角色卡元数据超过 32 MiB 快照上限' });
            }
            const cardJson = safeJson(raw, null);
            if (!cardJson || typeof cardJson !== 'object' || Array.isArray(cardJson)) {
                return response.status(400).json({ error: '角色卡 JSON 格式无效' });
            }

            const id = crypto.randomUUID();
            const characterName = String(cardJson?.data?.name || cardJson?.name || path.parse(avatar).name).trim().slice(0, 120);
            const label = String(request.body?.label || '').trim().slice(0, 120) || '手动快照';
            const createdAt = nextSnapshotIso();
            const record = {
                id,
                avatar,
                characterName,
                label,
                createdAt,
                cardJson,
            };
            const serialized = JSON.stringify(record);
            if (Buffer.byteLength(serialized, 'utf8') > MAX_SNAPSHOT_CARD_BYTES) {
                return response.status(413).json({ error: '角色快照超过 32 MiB 上限' });
            }

            const snapshotDir = getCharacterSnapshotsDirectory(request, avatar);
            fs.mkdirSync(snapshotDir, { recursive: true });
            const snapshotPath = path.join(snapshotDir, `${id}.json`);
            writeFileSyncAtomic(snapshotPath, serialized, 'utf8');
            const sizeBytes = fs.statSync(snapshotPath).size;

            const allRecords = listCharacterSnapshotRecords(snapshotDir, avatar);
            for (const stale of allRecords.slice(MAX_SNAPSHOTS_PER_CHARACTER)) {
                try {
                    fs.unlinkSync(stale.filePath);
                } catch {
                    // Best-effort pruning
                }
            }

            return response.json({
                snapshot: {
                    id,
                    avatar,
                    characterName,
                    label,
                    createdAt,
                    sizeBytes,
                },
            });
        } catch (error) {
            console.error('AIBAR snapshot create failed:', error);
            return response.status(publicErrorStatus(error)).json({ error: publicError(error, '创建角色快照失败') });
        }
    });
});

router.post('/characters/snapshots/restore', async (request, response) => {
    return withUserLock(request.user?.profile?.handle, async () => {
        try {
            const avatar = String(request.body?.avatar || '').trim();
            const id = String(request.body?.id || '').trim();
            if (!isValidCharacterAvatarName(avatar)) {
                return response.status(400).json({ error: '无效的角色文件名' });
            }
            if (!isValidSnapshotId(id)) {
                return response.status(400).json({ error: '无效的快照编号' });
            }

            const charactersDir = path.resolve(request.user.directories.characters);
            const characterPath = path.resolve(charactersDir, avatar);
            if (!characterPath.startsWith(`${charactersDir}${path.sep}`) || !fs.existsSync(characterPath)) {
                return response.status(404).json({ error: '角色不存在' });
            }

            const snapshotDir = getCharacterSnapshotsDirectory(request, avatar);
            const snapshotPath = path.resolve(snapshotDir, `${id}.json`);
            if (!snapshotPath.startsWith(`${snapshotDir}${path.sep}`) || !fs.existsSync(snapshotPath)) {
                return response.status(404).json({ error: '角色快照不存在' });
            }

            const stat = fs.statSync(snapshotPath);
            const record = safeJson(fs.readFileSync(snapshotPath, 'utf8'), null);
            if (!record || record.avatar !== avatar || !record.cardJson || typeof record.cardJson !== 'object') {
                return response.status(400).json({ error: '角色快照数据损坏' });
            }

            const baseName = path.parse(avatar).name;
            const ok = await writeCharacterData(characterPath, JSON.stringify(record.cardJson), baseName, request);
            if (!ok) {
                return response.status(500).json({ error: '回滚角色卡失败' });
            }
            evictCharacterCachesForFile(characterPath);
            if (request.user?.profile?.handle) {
                diskCache.syncQueue.add(request.user.profile.handle);
            }

            return response.json({
                restored: true,
                snapshot: {
                    id: String(record.id),
                    avatar: String(record.avatar),
                    characterName: String(record.characterName || ''),
                    label: String(record.label || ''),
                    createdAt: String(record.createdAt || ''),
                    sizeBytes: stat.size,
                },
            });
        } catch (error) {
            console.error('AIBAR snapshot restore failed:', error);
            return response.status(publicErrorStatus(error)).json({ error: publicError(error, '回滚角色快照失败') });
        }
    });
});

router.post('/characters/snapshots/delete', async (request, response) => {
    return withUserLock(request.user?.profile?.handle, async () => {
        try {
            const avatar = String(request.body?.avatar || '').trim();
            const id = String(request.body?.id || '').trim();
            if (!isValidCharacterAvatarName(avatar)) {
                return response.status(400).json({ error: '无效的角色文件名' });
            }
            if (!isValidSnapshotId(id)) {
                return response.status(400).json({ error: '无效的快照编号' });
            }

            const snapshotDir = getCharacterSnapshotsDirectory(request, avatar);
            const snapshotPath = path.resolve(snapshotDir, `${id}.json`);
            if (!snapshotPath.startsWith(`${snapshotDir}${path.sep}`) || !fs.existsSync(snapshotPath)) {
                return response.status(404).json({ error: '角色快照不存在' });
            }
            const record = safeJson(fs.readFileSync(snapshotPath, 'utf8'), null);
            if (record && record.avatar && record.avatar !== avatar) {
                return response.status(404).json({ error: '角色快照不存在' });
            }

            fs.unlinkSync(snapshotPath);
            return response.json({ ok: true });
        } catch (error) {
            console.error('AIBAR snapshot delete failed:', error);
            return response.status(publicErrorStatus(error)).json({ error: publicError(error, '删除角色快照失败') });
        }
    });
});

function convertEmbeddedBookToWorldEntries(rawEntries) {
    const entriesList = Array.isArray(rawEntries)
        ? rawEntries
        : (rawEntries && typeof rawEntries === 'object' ? Object.values(rawEntries) : []);
    const entries = {};

    entriesList.forEach((entry, index) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
        const candidateUid = Number.isInteger(entry.id)
            ? entry.id
            : (Number.isInteger(entry.uid) ? entry.uid : index);
        let keyId = String(candidateUid);
        if (Object.prototype.hasOwnProperty.call(entries, keyId)) {
            keyId = String(index);
            while (Object.prototype.hasOwnProperty.call(entries, keyId)) {
                keyId = String(Number(keyId) + 1);
            }
        }
        const uid = Number.isInteger(Number(keyId)) ? Number(keyId) : index;
        const keys = Array.isArray(entry.keys)
            ? entry.keys.map(k => String(k))
            : (Array.isArray(entry.key) ? entry.key.map(k => String(k)) : []);
        const secondaryKeys = Array.isArray(entry.secondary_keys)
            ? entry.secondary_keys.map(k => String(k))
            : (Array.isArray(entry.keysecondary) ? entry.keysecondary.map(k => String(k)) : []);
        const ext = entry.extensions && typeof entry.extensions === 'object' && !Array.isArray(entry.extensions)
            ? entry.extensions
            : {};
        const enabled = entry.enabled !== undefined ? Boolean(entry.enabled) : !entry.disable;
        const position = ext.position ?? (
            typeof entry.position === 'number'
                ? entry.position
                : (entry.position === 'before_char' ? 0 : 1)
        );
        const order = Number.isFinite(Number(entry.insertion_order))
            ? Number(entry.insertion_order)
            : (Number.isFinite(Number(entry.order)) ? Number(entry.order) : 100);
        const comment = String(entry.comment || entry.name || '');

        entries[keyId] = {
            uid,
            key: keys,
            keysecondary: secondaryKeys,
            comment,
            content: String(entry.content || ''),
            constant: Boolean(entry.constant),
            selective: entry.selective !== undefined ? Boolean(entry.selective) : secondaryKeys.length > 0,
            selectiveLogic: ext.selectiveLogic ?? 0,
            addMemo: Boolean(comment),
            order,
            position,
            disable: !enabled,
            excludeRecursion: Boolean(ext.exclude_recursion ?? entry.excludeRecursion),
            preventRecursion: Boolean(ext.prevent_recursion ?? entry.preventRecursion),
            delayUntilRecursion: Boolean(ext.delay_until_recursion ?? entry.delayUntilRecursion),
            probability: ext.probability ?? 100,
            useProbability: ext.useProbability ?? true,
            depth: ext.depth ?? 4,
            group: ext.group ?? '',
            groupOverride: Boolean(ext.group_override),
            groupWeight: ext.group_weight ?? 100,
            scanDepth: ext.scan_depth ?? null,
            caseSensitive: ext.case_sensitive ?? null,
            matchWholeWords: ext.match_whole_words ?? null,
            useGroupScoring: ext.use_group_scoring ?? false,
            automationId: ext.automation_id ?? '',
            role: ext.role ?? 0,
            sticky: ext.sticky ?? null,
            cooldown: ext.cooldown ?? null,
            delay: ext.delay ?? null,
            vectorized: Boolean(ext.vectorized),
            displayIndex: ext.display_index ?? index,
            outletName: ext.outlet_name ?? '',
            triggers: Array.isArray(ext.triggers) ? ext.triggers : [],
            ignoreBudget: Boolean(ext.ignore_budget),
            matchPersonaDescription: Boolean(ext.match_persona_description),
            matchCharacterDescription: Boolean(ext.match_character_description),
            matchCharacterPersonality: Boolean(ext.match_character_personality),
            matchCharacterDepthPrompt: Boolean(ext.match_character_depth_prompt),
            matchScenario: Boolean(ext.match_scenario),
            matchCreatorNotes: Boolean(ext.match_creator_notes),
            extensions: ext,
        };
    });

    return entries;
}

router.post('/characters/extract-worldbook', async (request, response) => {
    return withUserLock(request.user?.profile?.handle, async () => {
        try {
            const avatar = String(request.body?.avatar || '').trim();
            if (!isValidCharacterAvatarName(avatar)) {
                return response.status(400).json({ error: '无效的角色文件名' });
            }
            const charactersDir = path.resolve(request.user.directories.characters);
            const characterPath = path.resolve(charactersDir, avatar);
            if (!characterPath.startsWith(`${charactersDir}${path.sep}`) || !fs.existsSync(characterPath)) {
                return response.status(404).json({ error: '角色不存在' });
            }

            const raw = await readCharacterData(characterPath);
            if (!raw) {
                return response.status(400).json({ error: '无法读取角色卡数据' });
            }
            const parsed = safeJson(raw, null);
            if (!parsed || typeof parsed !== 'object') {
                return response.status(400).json({ error: '角色卡 JSON 格式无效' });
            }
            const v2Card = getCharaCardV2(parsed, request.user.directories, false);
            const characterBook = v2Card?.data?.character_book || parsed?.data?.character_book || parsed?.character_book;
            const entries = convertEmbeddedBookToWorldEntries(characterBook?.entries);
            const entryCount = Object.keys(entries).length;
            if (!entryCount) {
                return response.status(400).json({ error: '该角色卡未包含可提取的内嵌世界书条目' });
            }

            const requestedName = String(request.body?.worldName || '').trim();
            const fallbackName = String(
                characterBook?.name || v2Card?.data?.name || v2Card?.name || path.parse(avatar).name,
            ).trim();
            const preferredName = (requestedName || `${fallbackName}-世界书`).slice(0, 120);

            const worldsDir = path.resolve(request.user.directories.worlds);
            fs.mkdirSync(worldsDir, { recursive: true });
            const finalWorldName = uniqueName(worldsDir, preferredName, '.json');
            const worldFilePath = path.join(worldsDir, `${finalWorldName}.json`);
            writeFileSyncAtomic(
                worldFilePath,
                JSON.stringify({ name: finalWorldName, entries }, null, 4),
                'utf8',
            );
            invalidateWorldInfoListCache(worldsDir);

            return response.json({
                worldName: finalWorldName,
                entryCount,
            });
        } catch (error) {
            console.error('AIBAR extract worldbook failed:', error);
            return response.status(publicErrorStatus(error)).json({ error: publicError(error, '提取内嵌世界书失败') });
        }
    });
});
