/* global globalThis */
/* eslint-disable playwright/expect-expect, playwright/no-conditional-in-test */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';

import Database from 'better-sqlite3';
import { imageSize as sizeOf } from 'image-size';
import storage from 'node-persist';

import '../src/fetch-patch.js';
import { setConfigFilePath } from '../src/util.js';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aibar-backend-regressions-'));
const userRoot = path.join(testRoot, 'user');
const directories = {
    root: userRoot,
    characters: path.join(userRoot, 'characters'),
    chats: path.join(userRoot, 'chats'),
    thumbnailsAvatar: path.join(userRoot, 'thumbnails', 'avatar'),
    worlds: path.join(userRoot, 'worlds'),
};

for (const directory of [
    directories.root,
    directories.characters,
    directories.chats,
    directories.thumbnailsAvatar,
    directories.worlds,
    path.join(userRoot, 'aibar', 'stories'),
]) {
    fs.mkdirSync(directory, { recursive: true });
}

globalThis.DATA_ROOT = testRoot;
setConfigFilePath(path.resolve('default/config.yaml'));
await storage.init({ dir: path.join(testRoot, '_storage'), ttl: false, expiredInterval: 0 });

const [
    { createCommunityDatabase, getCommunityDb, getCommunityRoot, hashInviteCode },
    { communityCoverPreviewPath },
    modelsModule,
    publicModule,
    { router: communityRouter },
    { router: aibarRouter, validateDiscordAttachmentUrl, fetchDiscordAttachment },
    { getChatDataStrict, getChatSnapshot, trySaveChat, ChatRevisionConflictError },
    { isCsrfProtectionDisabled, setupPrivateEndpoints },
    { getClaudeApiConfig, generateChatCompletion },
    { createUserRateLimiter },
    { publicError },
] = await Promise.all([
    import('../src/aibar-community-db.js'),
    import('../src/aibar-community-previews.js'),
    import('../src/endpoints/aibar-models.js'),
    import('../src/endpoints/aibar-public.js'),
    import('../src/endpoints/aibar-community.js'),
    import('../src/endpoints/aibar.js'),
    import('../src/endpoints/chats.js'),
    import('../src/server-startup.js'),
    import('../src/endpoints/backends/chat-completions.js'),
    import('../src/aibar-rate-limit.js'),
    import('../src/aibar-errors.js'),
]);

globalThis.DATA_ROOT = path.relative(process.cwd(), testRoot);
assert.equal(getCommunityRoot(), path.join(testRoot, '_aibar'));
globalThis.DATA_ROOT = testRoot;

const {
    determineReservationMicros,
    determineSettlementCharge,
    estimateInputTokens,
    estimateSettlementInputTokens,
    isSupportedSharedModelSource,
    legacyProviderGuard,
    releaseStaleReservations,
    router: modelsRouter,
    settleGeneration,
    sharedModelGuard,
    summarizeCapture,
    trackActiveReservation,
    untrackActiveReservation,
    validateGenerationMessages,
} = modelsModule;
const { charaFormatData, router: charactersRouter } = await import('../src/endpoints/characters.js');
const { router: settingsRouter } = await import('../src/endpoints/settings.js');
const { toKey } = await import('../src/users.js');
const { normalizeRegistrationHandle, registrationRateLimitKey } = publicModule;

async function sharedImageFixture(context, options = {}) {
    const { default: express } = await import('express');
    const { createSharedImageRouter } = await import('../src/endpoints/aibar-image-generation.js');
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => {
        if (request.headers['x-test-user']) request.user = { profile: { handle: request.headers['x-test-user'], admin: false } };
        next();
    });
    app.use(createSharedImageRouter({
        resolveProvider: async () => ({ url: 'https://trusted.example/v1/images/generations', key: 'private-image-test-key', model: 'qwen-image-2.1' }),
        ...options,
    }));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    context.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    return async (pathname, body, user = 'ordinary-image-user') => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}${pathname}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers: { 'Content-Type': 'application/json', ...(user ? { 'X-Test-User': user } : {}) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await response.text();
        return { status: response.status, text, body: text.startsWith('{') ? JSON.parse(text) : null };
    };
}

const imageTestPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9+0AAAAASUVORK5CYII=';

test('shared images are available to ordinary accounts without exposing or accepting credentials', async context => {
    let upstreamCalls = 0;
    const send = await sharedImageFixture(context, { fetchImpl: async (url, options) => {
        upstreamCalls += 1;
        assert.equal(url, 'https://trusted.example/v1/images/generations');
        assert.equal(options.redirect, 'error');
        assert.equal(options.headers.Authorization, 'Bearer private-image-test-key');
        assert.deepEqual(JSON.parse(options.body), { model: 'qwen-image-2.1', prompt: 'a cat', size: '1024x1024', n: 1, response_format: 'b64_json' });
        return new Response(JSON.stringify({ data: [{ b64_json: imageTestPng }], internalKey: 'must-not-leak' }));
    } });
    assert.equal((await send('/images/config', undefined, '')).status, 403);
    assert.equal((await send('/images/generate', { prompt: 'a cat' }, '')).status, 403);
    const config = await send('/images/config');
    assert.equal(config.status, 200);
    assert.equal(config.body.model, 'qwen-image-2.1');
    assert.doesNotMatch(config.text, /trusted|private|key|url/i);
    for (const body of [{ prompt: '' }, { prompt: 'a cat', size: '99999x99999' }, { prompt: 'a cat', reverse_proxy: 'http://attacker.invalid' }, { prompt: 'a cat', model: 'another-model' }, { prompt: 'a cat', api_key: 'override' }]) {
        assert.equal((await send('/images/generate', body, 'invalid-image-user')).status, 400);
    }
    assert.equal(upstreamCalls, 0);
    const generated = await send('/images/generate', { prompt: 'a cat' });
    assert.equal(generated.status, 200);
    assert.equal(generated.body.image, imageTestPng);
    assert.equal(generated.body.width, 1);
    assert.equal(generated.body.format, 'png');
    assert.doesNotMatch(generated.text, /private|must-not-leak|trusted/);
    assert.equal(upstreamCalls, 1);
});

test('shared image URLs preserve complete chat endpoints and normalize image base URLs', async () => {
    const { resolveSharedImageUrl } = await import('../src/endpoints/aibar-image-generation.js');
    assert.equal(resolveSharedImageUrl('https://trusted.example/deployment/v1/'), 'https://trusted.example/deployment/v1/images/generations');
    assert.equal(resolveSharedImageUrl('https://trusted.example/v1/images/generations/'), 'https://trusted.example/v1/images/generations');
    assert.equal(resolveSharedImageUrl('https://trusted.example/deployment/v1/chat/completions/'), 'https://trusted.example/deployment/v1/chat/completions');
    for (const url of ['file:///etc/passwd', 'https://user:pass@trusted.example/v1', 'https://trusted.example/v1?key=secret', 'https://trusted.example/v1#fragment']) {
        assert.equal(resolveSharedImageUrl(url), null);
    }
});

test('shared chat image generation sends messages and decodes inline image content', async context => {
    const send = await sharedImageFixture(context, {
        resolveProvider: async () => ({ url: 'https://trusted.example/deployment/v1/chat/completions', key: 'private-image-test-key', model: 'Qwen-Image-2.1' }),
        fetchImpl: async (url, options) => {
            assert.equal(url, 'https://trusted.example/deployment/v1/chat/completions');
            assert.equal(options.redirect, 'error');
            assert.deepEqual(JSON.parse(options.body), {
                model: 'Qwen-Image-2.1', messages: [{ role: 'user', content: 'a cup' }], stream: false, width: 1792, height: 1024,
            });
            return new Response(JSON.stringify({ choices: [{ message: { content: [
                { type: 'text', text: 'upstream-private-description' },
                { type: 'image_url', image_url: { url: `data:image/png;base64,${imageTestPng}` } },
            ] } }] }));
        },
    });
    const result = await send('/images/generate', { prompt: ' a cup ', size: '1792x1024' });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { image: imageTestPng, format: 'png', model: 'Qwen-Image-2.1', width: 1, height: 1 });
    assert.doesNotMatch(result.text, /upstream-private|trusted.example|private-image-test-key/);
});

test('chat image responses reject remote URLs, text and invalid images without fetching output URLs', async context => {
    const contents = [
        [{ type: 'image_url', image_url: { url: 'http://127.0.0.1/private' } }],
        [{ type: 'text', text: 'No image produced' }],
        [{ type: 'image_url', image_url: { url: 'data:image/svg+xml;base64,PHN2Zz4=' } }],
        [{ type: 'image_url', image_url: { url: 'data:image/png;base64,invalid!' } }],
    ];
    let calls = 0;
    const send = await sharedImageFixture(context, {
        resolveProvider: async () => ({ url: 'https://trusted.example/v1/chat/completions', key: 'private-image-test-key', model: 'Qwen-Image-2.1' }),
        fetchImpl: async url => {
            assert.equal(url, 'https://trusted.example/v1/chat/completions');
            return new Response(JSON.stringify({ choices: [{ message: { content: contents[calls++] } }] }));
        },
    });
    for (let index = 0; index < contents.length; index += 1) {
        assert.equal((await send('/images/generate', { prompt: 'a cup' })).status, 502);
    }
    assert.equal(calls, contents.length);
});

test('shared image concurrency is bounded per user and globally and slots recover after failures', async context => {
    let release;
    let entered;
    const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    let shouldFail = true;
    const send = await sharedImageFixture(context, { maxConcurrent: 1, fetchImpl: async () => {
        entered();
        await gate;
        if (shouldFail) throw new Error('secret-url-and-key');
        return new Response(JSON.stringify({ data: [{ b64_json: imageTestPng }] }));
    } });
    const first = send('/images/generate', { prompt: 'a cat' });
    await started;
    assert.equal((await send('/images/generate', { prompt: 'a cat' })).status, 429);
    assert.equal((await send('/images/generate', { prompt: 'a cat' }, 'another-user')).status, 429);
    release();
    const failed = await first;
    assert.equal(failed.status, 502);
    assert.doesNotMatch(failed.text, /secret-url-and-key/);
    shouldFail = false;
    assert.equal((await send('/images/generate', { prompt: 'a cat' })).status, 200);
});

test('shared image timeout aborts the upstream and failed responses never expose upstream text', async context => {
    const sendTimeout = await sharedImageFixture(context, { timeoutMs: 20, fetchImpl: async (_url, options) => new Promise((_, reject) => {
        options.signal.addEventListener('abort', () => reject(Object.assign(new Error('private timeout'), { name: 'AbortError' })), { once: true });
    }) });
    assert.equal((await sendTimeout('/images/generate', { prompt: 'a cat' })).status, 504);
    const sendFailure = await sharedImageFixture(context, { fetchImpl: async () => new Response('secret-upstream-diagnostics', { status: 401 }) });
    const failed = await sendFailure('/images/generate', { prompt: 'a cat' });
    assert.equal(failed.status, 502);
    assert.doesNotMatch(failed.text, /secret-upstream-diagnostics/);
    const disabled = await sharedImageFixture(context, { resolveProvider: async () => null });
    assert.equal((await disabled('/images/config')).body.enabled, false);
    assert.equal((await disabled('/images/generate', { prompt: 'a cat' })).status, 503);
});

test('silent IP rejection closes malformed, oversized and preflight requests before body parsing', async (context) => {
    const { default: express } = await import('express');
    const { default: getWhitelistMiddleware } = await import('../src/middleware/whitelist.js');
    const app = express();
    app.use(await getWhitelistMiddleware({ silentDrop: true }));
    let parsedRequests = 0;
    app.use((_request, _response, next) => { parsedRequests += 1; next(); });
    app.use(express.json({ limit: '1kb' }));
    app.post('/upload', (_request, response) => response.sendStatus(200));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    context.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const port = server.address().port;
    const send = (localAddress, method, headers, body) => new Promise((resolve, reject) => {
        const request = http.request({ hostname: '127.0.0.1', port, path: '/upload', method, localAddress, headers }, response => {
            response.resume();
            resolve(response.statusCode);
        });
        request.setTimeout(1500, () => request.destroy(new Error('Rejection waited for the body')));
        request.on('error', reject);
        request.end(body);
    });
    for (const [method, headers, body] of [
        ['POST', { 'Content-Type': 'application/json' }, '{'],
        ['POST', { 'Content-Type': 'application/json', 'Content-Length': String(500 * 1024 * 1024) }, '{'],
        ['OPTIONS', { Origin: 'https://scanner.invalid' }, ''],
        ['POST', { 'Content-Type': 'application/json', 'X-Forwarded-For': '127.0.0.1', 'X-Real-IP': '127.0.0.1' }, '{}'],
    ]) {
        await assert.rejects(send('127.0.0.2', method, headers, body), { code: 'ECONNRESET' });
    }
    assert.equal(parsedRequests, 0);
    assert.equal(await send('127.0.0.1', 'POST', { 'Content-Type': 'application/json' }, '{}'), 200);
    assert.equal(parsedRequests, 1);
});

test('anonymous request bodies are bounded without reducing authenticated card upload limits', async (context) => {
    const { default: express } = await import('express');
    const { default: requestBodyMiddleware } = await import('../src/middleware/requestBody.js');
    const app = express();
    app.use((request, _response, next) => {
        if (request.path === '/authenticated') request.user = { profile: { handle: 'test-user' } };
        next();
    });
    app.use(requestBodyMiddleware);
    app.post('*', (request, response) => response.json({ length: request.body.text.length }));
    app.use((error, _request, response, _next) => response.sendStatus(error.status || 500));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    context.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const base = `http://127.0.0.1:${server.address().port}`;
    const send = (route, size) => fetch(base + route, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'x'.repeat(size) }),
    });
    const small = await send('/login', 100);
    assert.equal(small.status, 200);
    assert.equal((await small.json()).length, 100);
    const oversized = await send('/login', 70 * 1024);
    assert.equal(oversized.status, 413);
    await oversized.text();
    const authenticated = await send('/authenticated', 70 * 1024);
    assert.equal(authenticated.status, 200);
    assert.equal((await authenticated.json()).length, 70 * 1024);
});

const settingsPath = path.join(userRoot, 'settings.json');
const settings = {
    aibar: {
        simple_ui_mods: [
            {
                id: 'valid-mod',
                name: 'Valid MOD',
                description: '',
                content: 'Keep the response focused.',
                position: 'system_append',
                enabled: true,
                builtin: false,
            },
            {
                id: 'invalid-mod',
                name: 'Invalid MOD',
                description: '',
                content: '',
                position: 'system_append',
                enabled: true,
                builtin: false,
            },
        ],
    },
};
fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 4), 'utf8');

const characterAvatar = 'story-character.png';
fs.copyFileSync(
    path.resolve('default/content/default_Seraphina.png'),
    path.join(directories.characters, characterAvatar),
);

function writeStory(id, modIds, world = '') {
    fs.writeFileSync(
        path.join(userRoot, 'aibar', 'stories', `${id}.json`),
        JSON.stringify({
            id,
            title: id,
            summary: '',
            characterAvatar,
            modIds,
            world,
        }, null, 4),
        'utf8',
    );
}

writeStory('missing-mod-story', ['missing-mod']);
writeStory('invalid-mod-story', ['invalid-mod']);
writeStory('valid-mod-story', ['valid-mod']);
writeStory('missing-world-story', [], 'missing-world');
writeStory('invalid-world-story', [], 'invalid-world');
writeStory('valid-world-story', [], 'valid-world');
fs.writeFileSync(path.join(directories.worlds, 'invalid-world.json'), '{ invalid json', 'utf8');
fs.writeFileSync(path.join(directories.worlds, 'valid-world.json'), JSON.stringify({ entries: {} }), 'utf8');

// aibar-community.js 通过 router.use() 合并 Discord 导入与注册审核子 router，路由层可能嵌套一层，这里递归查找。
function findRouteLayer(router, routePath, method) {
    for (const layer of router.stack) {
        if (layer.route?.path === routePath && layer.route.methods[method]) return layer;
        if (!layer.route && Array.isArray(layer.handle?.stack)) {
            const nested = findRouteLayer(layer.handle, routePath, method);
            if (nested) return nested;
        }
    }
    return undefined;
}

function getRouteHandler(router, routePath) {
    const routeLayer = findRouteLayer(router, routePath, 'post');
    assert.ok(routeLayer, `missing POST route ${routePath}`);
    return routeLayer.route.stack.at(-1).handle;
}

function getGetRouteHandler(router, routePath) {
    const routeLayer = findRouteLayer(router, routePath, 'get');
    assert.ok(routeLayer, `missing GET route ${routePath}`);
    return routeLayer.route.stack.at(-1).handle;
}

const saveModel = getRouteHandler(modelsRouter, '/admin/models/save');
const listModels = getRouteHandler(modelsRouter, '/models/list');

test('strict chat reads distinguish a missing chat from malformed JSONL', () => {
    const chatPath = path.join(testRoot, 'strict-chat.jsonl');
    assert.deepEqual(getChatDataStrict(chatPath), []);

    fs.writeFileSync(chatPath, '{"chat_metadata":{}}\n{"mes":"hello"}', 'utf8');
    assert.equal(getChatDataStrict(chatPath)[1].mes, 'hello');

    fs.writeFileSync(chatPath, '{"chat_metadata":{}}\nnot-json', 'utf8');
    assert.throws(() => getChatDataStrict(chatPath), SyntaxError);
});

test('revision-checked chat saves reject stale bot snapshots and preserve a newer web save', async () => {
    const chatPath = path.join(testRoot, 'revision-chat.jsonl');
    const backups = path.join(testRoot, 'revision-backups');
    fs.mkdirSync(backups);
    const initial = getChatSnapshot(chatPath);
    assert.deepEqual(initial.chat, []);
    const first = [{ chat_metadata: { variables: { hp: 10 } } }, { mes: 'TG message', extra: { custom: 1 } }];
    const revision = await trySaveChat(first, chatPath, true, 'revision-first', 'card', backups, initial.revision);
    assert.equal(revision, getChatSnapshot(chatPath).revision);
    const web = [...first, { mes: 'newer web message', extra: { stat_data: { hp: 9 } } }];
    fs.writeFileSync(chatPath, web.map(item => JSON.stringify(item)).join('\n'));
    await assert.rejects(trySaveChat([...first, { mes: 'stale reply' }], chatPath, true, 'revision-stale', 'card', backups, revision), ChatRevisionConflictError);
    assert.deepEqual(getChatSnapshot(chatPath).chat, web);
    await assert.rejects(trySaveChat([], chatPath, true, 'revision-create', 'card', backups, initial.revision), ChatRevisionConflictError);
    fs.writeFileSync(chatPath, 'not-json');
    assert.throws(() => getChatSnapshot(chatPath), SyntaxError);
});

test('editing a Tavern Card V3 preserves its spec and executable extension payload', () => {
    const original = {
        spec: 'chara_card_v3',
        spec_version: '3.0',
        vendor_extension: { keep: true },
        data: {
            name: 'Complex card',
            description: 'before',
            personality: '',
            scenario: '',
            first_mes: 'start',
            mes_example: '',
            creator_notes: '',
            system_prompt: '',
            post_history_instructions: '',
            tags: [],
            creator: '',
            character_version: '1',
            alternate_greetings: [],
            character_book: { entries: [{ content: 'state' }] },
            extensions: {
                tavern_helper: { scripts: [{ name: 'MVU', content: 'initialize()' }] },
                regex_scripts: [{ script_name: 'render' }],
            },
        },
    };

    const edited = charaFormatData({
        json_data: JSON.stringify(original),
        ch_name: 'Complex card',
        description: 'after',
        personality: '',
        scenario: '',
        first_mes: 'start',
        mes_example: '',
        creator_notes: '',
        system_prompt: '',
        post_history_instructions: '',
        tags: [],
        creator: '',
        character_version: '2',
        alternate_greetings: [],
    }, directories);

    assert.equal(edited.spec, 'chara_card_v3');
    assert.equal(edited.spec_version, '3.0');
    assert.equal(edited.data.description, 'after');
    assert.deepEqual(edited.data.character_book, original.data.character_book);
    assert.deepEqual(edited.data.extensions.tavern_helper, original.data.extensions.tavern_helper);
    assert.deepEqual(edited.data.extensions.regex_scripts, original.data.extensions.regex_scripts);
    assert.deepEqual(edited.vendor_extension, { keep: true });
});

test('the ST compatibility entry point cache-busts the module graph and bypasses onboarding only with approval', () => {
    const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
    const clientScript = fs.readFileSync(path.resolve('public/script.js'), 'utf8');

    const entry = indexHtml.match(/src="(script\.js\?v=aibar-compat-\d+)"/);
    assert.ok(entry, 'compatibility entry must be versioned');
    const imports = JSON.parse(indexHtml.match(/<script type="importmap">([\s\S]*?)<\/script>/)[1]).imports;
    assert.equal(imports['/script.js'], `/${entry[1]}`, 'imports must share the same ST module instance');
    assert.equal(imports['/lib.js'], `/${entry[1].replace('script.js', 'lib.js')}`);
    assert.match(clientScript, /from '\.\/lib\.js';/);
    assert.match(clientScript, /if \(firstRun && !hasValidAibarCompatibilityApproval\(\)\)/);
    assert.match(clientScript, /getAibarCompatibilityApproval\(\{ consume: true \}\)/);
});
const registerUser = getRouteHandler(publicModule.router, '/register');
const saveImage = getRouteHandler(aibarRouter, '/images/save');
const saveStory = getRouteHandler(aibarRouter, '/stories/save');
const listStories = getRouteHandler(aibarRouter, '/stories/list');
const generateShared = getRouteHandler(modelsRouter, '/models/generate');
const listWorks = getRouteHandler(communityRouter, '/works/list');
const getWork = getRouteHandler(communityRouter, '/works/get');
const publishWork = getRouteHandler(communityRouter, '/works/publish');
const publishDiscordWork = getRouteHandler(communityRouter, '/works/publish-discord');
const registerDiscordBatch = getRouteHandler(communityRouter, '/admin/discord-import/batches');
const uploadDiscordItem = getRouteHandler(communityRouter, '/admin/discord-import/items/:itemId/upload');
const publishDiscordItem = getRouteHandler(communityRouter, '/admin/discord-import/items/:itemId/publish');
const setWorkStatus = getRouteHandler(communityRouter, '/works/status');
const deleteWork = getRouteHandler(communityRouter, '/works/delete');
const launchWork = getRouteHandler(communityRouter, '/works/launch');
const reviewRegistration = getRouteHandler(communityRouter, '/admin/registrations/review');
const getWorkVersion = getGetRouteHandler(communityRouter, '/works/version/:versionId/:kind');

function makeDirectoriesWritable(directory) {
    if (!fs.existsSync(directory)) return;
    fs.chmodSync(directory, 0o755);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) makeDirectoriesWritable(path.join(directory, entry.name));
    }
}

function snapshotTree(directory) {
    if (!fs.existsSync(directory)) return [];
    const entries = [];
    const visit = (current, relative = '') => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
            const absolute = path.join(current, entry.name);
            const childRelative = path.join(relative, entry.name);
            if (entry.isDirectory()) {
                entries.push(['directory', childRelative]);
                visit(absolute, childRelative);
            } else {
                entries.push(['file', childRelative, fs.readFileSync(absolute).toString('base64')]);
            }
        }
    };
    visit(directory);
    return entries;
}

after(async () => {
    await storage.clear();
    getCommunityDb().close();
    makeDirectoriesWritable(testRoot);
    fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
});

function insertInvite(id, code, maxUses = 10) {
    getCommunityDb().prepare(`
        INSERT INTO invites (id, code_hash, label, created_by, max_uses, created_at)
        VALUES (?, ?, '', 'admin', ?, ?)
    `).run(id, hashInviteCode(code), maxUses, new Date().toISOString());
}

function insertRegistration(id, handle, inviteId) {
    getCommunityDb().prepare(`
        INSERT INTO registration_requests (
            id, handle, name, password_hash, password_salt, invite_id, created_at
        ) VALUES (?, ?, ?, 'hash', 'salt', ?, ?)
    `).run(id, handle, handle, inviteId, new Date().toISOString());
}

async function invokeRoute(
    handler,
    requestBody,
    profile = { handle: 'admin', name: 'Admin', admin: true },
    { params = {}, query = {}, file = undefined, userDirectories = directories, requestExtras = {} } = {},
) {
    const request = {
        body: requestBody,
        params,
        query,
        file,
        headers: {},
        socket: { remoteAddress: '127.0.0.1' },
        user: {
            profile,
            directories: userDirectories,
        },
        ...requestExtras,
    };
    const result = { status: 200, body: null, headers: {} };
    const response = {
        status(value) {
            result.status = value;
            return this;
        },
        json(value) {
            result.body = value;
            return this;
        },
        send(value) {
            result.body = value;
            return this;
        },
        sendFile(value) {
            result.body = value;
            return this;
        },
        setHeader(name, value) {
            result.headers[String(name).toLowerCase()] = String(value);
            return this;
        },
        sendStatus(value) {
            result.status = value;
            return this;
        },
    };
    await handler(request, response, () => {});
    return result;
}

const DISCORD_TEST_GUILD_ID = '1380075940285124724';
const DISCORD_TEST_CHANNEL_ID = '1478612237869519021';

function discordManifest({
    threadId,
    cardId = threadId,
    syncedAt,
    title = 'Discord Test Card',
    period = 'today',
    filters,
}) {
    return {
        version: 1,
        guildId: DISCORD_TEST_GUILD_ID,
        channelId: DISCORD_TEST_CHANNEL_ID,
        channelName: 'hot-cards',
        syncedAt,
        timezone: 'Asia/Shanghai',
        period,
        sort: 'reactions',
        ...(filters ? { filters } : {}),
        cards: [{
            id: cardId,
            threadId,
            title,
            authorName: 'Discord Author',
            sourceUrl: `https://discord.com/channels/${DISCORD_TEST_GUILD_ID}/${threadId}`,
            tags: ['中文', '剧情'],
            publishedAt: syncedAt,
            lastActiveAt: syncedAt,
            reactionCount: 12,
            replyCount: 3,
            resource: {
                availability: 'ready',
                kind: 'character-card',
                fileName: 'card.png',
            },
        }],
    };
}

async function uploadDiscordTestFile(
    itemId,
    contents,
    fileName = 'card.png',
    profile = { handle: 'admin', name: 'Admin', admin: true },
) {
    const uploadPath = path.join(testRoot, `discord-upload-${crypto.randomUUID()}`);
    fs.writeFileSync(uploadPath, contents);
    return invokeRoute(uploadDiscordItem, {}, profile, {
        params: { itemId },
        file: {
            path: uploadPath,
            size: Buffer.byteLength(contents),
            originalname: fileName,
        },
    });
}

async function suppressExpectedErrors(callback) {
    const originalError = console.error;
    const originalInfo = console.info;
    const originalLog = console.log;
    const originalWarn = console.warn;
    console.error = () => {};
    console.info = () => {};
    console.log = () => {};
    console.warn = () => {};
    try {
        return await callback();
    } finally {
        console.error = originalError;
        console.info = originalInfo;
        console.log = originalLog;
        console.warn = originalWarn;
    }
}

function runSharedModelGuard(requestPath, admin = false) {
    let nextCalls = 0;
    let status = 200;
    let body;
    const response = {
        status(value) {
            status = value;
            return this;
        },
        json(value) {
            body = value;
            return this;
        },
    };
    sharedModelGuard(
        { path: requestPath, user: { profile: { admin } } },
        response,
        () => { nextCalls += 1; },
    );
    return { body, nextCalls, status };
}

test('sharedModelGuard blocks case and trailing-slash variants', () => {
    for (const requestPath of ['/generate', '/generate/', '/Generate', '/GeNeRaTe/', '/STATUS/']) {
        const result = runSharedModelGuard(requestPath);
        assert.equal(result.status, 403, requestPath);
        assert.equal(result.nextCalls, 0, requestPath);
        assert.match(result.body.error.message, /共享模型/);
    }

    assert.equal(runSharedModelGuard('/models').nextCalls, 1);
    assert.equal(runSharedModelGuard('/GeNeRaTe/', true).nextCalls, 1);
});

test('legacyProviderGuard blocks ordinary users and permits administrators', () => {
    for (const admin of [false, undefined]) {
        let nextCalls = 0;
        let status = 200;
        let body;
        legacyProviderGuard(
            { user: { profile: { admin } } },
            {
                status(value) {
                    status = value;
                    return this;
                },
                json(value) {
                    body = value;
                    return this;
                },
            },
            () => { nextCalls += 1; },
        );
        assert.equal(status, 403);
        assert.equal(nextCalls, 0);
        assert.match(body.error.message, /共享模型/);
    }

    let adminNextCalls = 0;
    legacyProviderGuard(
        { user: { profile: { admin: true } } },
        {},
        () => { adminNextCalls += 1; },
    );
    assert.equal(adminNextCalls, 1);
});

test('every legacy provider route registers its guard before the upstream router', async () => {
    const { AIBAR_LEGACY_PROVIDER_ROUTES, extensionsGuard } = await import('../src/aibar-guards.js');
    const { requireAdminMiddleware } = await import('../src/users.js');
    const mounts = [];
    const fakeApp = {
        use(...args) {
            mounts.push(args);
        },
    };
    await suppressExpectedErrors(() => setupPrivateEndpoints(fakeApp, { disableCsrf: false }));

    // guard 由 applyAibarProviderGuards 预挂载，必须先于上游 router 注册；
    // 两次挂载缺一（guard 丢失或 router 丢失）都意味着权限回归或路由失效。
    for (const route of AIBAR_LEGACY_PROVIDER_ROUTES) {
        const routeMounts = mounts.filter(mount => mount[0] === route);
        assert.ok(routeMounts.length >= 2, `${route} must mount both the guard and the upstream router`);
        assert.ok(routeMounts[0].includes(legacyProviderGuard), `${route} must be guarded before its router`);
    }
    const extensionsMounts = mounts.filter(mount => mount[0] === '/api/extensions');
    assert.ok(extensionsMounts.length >= 2, '/api/extensions must mount both extensionsGuard and the upstream router');
    assert.ok(extensionsMounts[0].includes(extensionsGuard), '/api/extensions must be guarded by extensionsGuard before its router');
    const secretsMounts = mounts.filter(mount => mount[0] === '/api/secrets');
    assert.ok(secretsMounts.length >= 2, '/api/secrets must mount both the admin guard and the upstream router');
    assert.ok(secretsMounts[0].includes(requireAdminMiddleware), '/api/secrets must require an administrator');
    const chatCompletionMounts = mounts.filter(mount => mount[0] === '/api/backends/chat-completions');
    assert.ok(chatCompletionMounts[0].includes(sharedModelGuard), 'chat completions must sit behind sharedModelGuard');
});

test('AIBAR routers refuse to mount when CSRF protection is disabled', () => {
    assert.equal(isCsrfProtectionDisabled({ disableCsrf: true }), true);
    assert.equal(isCsrfProtectionDisabled({ disableCsrf: false }), false);

    const source = fs.readFileSync(path.resolve('src/server-startup.js'), 'utf8');
    assert.match(source, /const csrfDisabled = isCsrfProtectionDisabled\(cliArgs\);/);
    assert.match(source, /} else if \(csrfDisabled\) \{[\s\S]*?aibarCsrfRequired\);/);
    assert.ok(
        source.indexOf('aibarCsrfRequired);') < source.indexOf('app.use(\'/api/aibar\', aibarRouter);'),
        'the CSRF stub must short-circuit before the AIBAR routers are mounted',
    );
    assert.match(fs.readFileSync(path.resolve('src/server-main.js'), 'utf8'), /setupPrivateEndpoints\(app, cliArgs\)/);
});

test('story saves cap unbounded fields and reject oversized covers', async () => {
    const result = await invokeRoute(saveStory, {
        story: {
            id: 'capped-story',
            title: 'T'.repeat(5_000),
            summary: 'S'.repeat(100_000),
            characterAvatar,
            world: 'W'.repeat(100_000),
            scenario: 'C'.repeat(100_000),
            openingUserMessage: 'U'.repeat(200_000),
            openingAssistantMessage: 'A'.repeat(200_000),
            systemAppend: 'P'.repeat(200_000),
            coverAssetId: 'i'.repeat(5_000),
            modelProfileId: 'm'.repeat(5_000),
            tags: Array.from({ length: 500 }, (_, index) => `tag-${index}`.padEnd(500, 'x')),
            modIds: Array.from({ length: 500 }, (_, index) => `mod-${index}`.padEnd(500, 'x')),
        },
    });

    assert.equal(result.status, 200);
    const story = result.body;
    assert.equal(story.title.length, 200);
    assert.equal(story.summary.length, 20_000);
    assert.equal(story.world.length, 20_000);
    assert.equal(story.scenario.length, 20_000);
    assert.equal(story.openingUserMessage.length, 50_000);
    assert.equal(story.openingAssistantMessage.length, 50_000);
    assert.equal(story.systemAppend.length, 50_000);
    assert.equal(story.coverAssetId.length, 200);
    assert.equal(story.modelProfileId.length, 200);
    assert.equal(story.tags.length, 50);
    assert.equal(story.tags[0].length, 100);
    assert.equal(story.modIds.length, 50);
    assert.equal(story.modIds[0].length, 200);
    assert.ok(
        Buffer.byteLength(JSON.stringify(story), 'utf8') < 1024 * 1024,
        'a normalized story must stay far below the 500 MB body limit',
    );

    const oversized = await suppressExpectedErrors(() => invokeRoute(saveStory, {
        story: {
            id: 'oversized-cover-story',
            title: 'Oversized cover',
            characterAvatar,
            coverImage: `data:image/png;base64,${'A'.repeat(28 * 1000 * 1000)}`,
        },
    }));
    assert.equal(oversized.status, 413);
    assert.match(String(oversized.body), /20 MB/);
    assert.equal(fs.existsSync(path.join(userRoot, 'aibar', 'stories', 'oversized-cover-story.json')), false);
});

test('chat completion proxy preserves provider usage fields required for billing', () => {
    const source = fs.readFileSync(path.resolve('src/endpoints/backends/chat-completions.js'), 'utf8');
    assert.match(source, /usage:\s*generateResponseJson\.usage/);
    assert.match(source, /usageMetadata:\s*generateResponseJson\.usageMetadata/);
});

test('saved images reject invalid data and payloads above 20 MB', async () => {
    const invalid = await suppressExpectedErrors(() => invokeRoute(saveImage, { image: 'not-base64%%%' }));
    assert.equal(invalid.status, 400);

    const oversized = Buffer.alloc((20 * 1024 * 1024) + 1).toString('base64');
    const result = await suppressExpectedErrors(() => invokeRoute(saveImage, {
        id: 'oversized-image',
        image: oversized,
        format: 'png',
    }));
    assert.equal(result.status, 413);
    assert.match(String(result.body), /20 MB/);
    assert.equal(fs.existsSync(path.join(userRoot, 'aibar', 'images', 'oversized-image.png')), false);
});

test('saved images reject non-image bytes regardless of the declared format', async () => {
    // 合法 base64 但不是 PNG/JPG/WebP 魔数开头
    const notAnImage = Buffer.from('<script>alert(1)</script>' + 'x'.repeat(64)).toString('base64');
    const rejected = await suppressExpectedErrors(() => invokeRoute(saveImage, {
        id: 'not-an-image',
        image: notAnImage,
        format: 'png',
    }));
    assert.equal(rejected.status, 400);
    assert.match(String(rejected.body), /PNG/);
    assert.equal(fs.existsSync(path.join(userRoot, 'aibar', 'images', 'not-an-image.png')), false);

    // 真实 PNG：落盘扩展名按魔数取 png，与声明格式一致
    const realPng = fs.readFileSync(path.resolve('default/content/default_Seraphina.png'));
    const accepted = await invokeRoute(saveImage, {
        id: 'real-png',
        image: realPng.toString('base64'),
        format: 'jpg',
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.format, 'png');
    assert.equal(accepted.body.fileName, 'real-png.png');
});

test('message estimation includes fields outside message.content', () => {
    assert.equal(typeof estimateInputTokens, 'function', 'aibar-models.js must export estimateInputTokens');
    assert.equal(typeof estimateSettlementInputTokens, 'function', 'aibar-models.js must export estimateSettlementInputTokens');

    const contentOnly = estimateInputTokens([{ content: 'same content' }]);
    const completeMessage = estimateInputTokens([{
        role: 'assistant',
        name: 'tool-runner',
        content: 'same content',
        tool_call_id: 'call_123',
        tool_calls: [{
            id: 'call_123',
            type: 'function',
            function: {
                name: 'lookup',
                arguments: JSON.stringify({ query: 'x'.repeat(400) }),
            },
        }],
    }]);

    assert.ok(completeMessage > contentOnly, `${completeMessage} should exceed ${contentOnly}`);
    const highEntropyMessage = {
        role: 'user',
        content: Buffer.from(Array.from({ length: 512 }, (_, index) => (index * 47) % 256)).toString('base64'),
    };
    const serializedBytes = Buffer.byteLength(JSON.stringify(highEntropyMessage), 'utf8');
    assert.ok(estimateInputTokens([highEntropyMessage]) >= serializedBytes);
    assert.ok(estimateSettlementInputTokens([highEntropyMessage]) < estimateInputTokens([highEntropyMessage]));
    assert.equal(estimateInputTokens('高熵\n输入'), Buffer.byteLength(JSON.stringify('高熵\n输入'), 'utf8'));
    assert.equal(estimateSettlementInputTokens('高熵\n输入'), 5);
});

test('settlement can charge beyond an underestimated reservation without consuming other holds', () => {
    const reservedMicros = 100;
    const chargedMicros = determineSettlementCharge(600, 1_000, 200, reservedMicros);
    assert.equal(chargedMicros, 600);
    assert.ok(chargedMicros > reservedMicros);

    assert.equal(determineSettlementCharge(1_200, 1_000, 200, reservedMicros), 900);
});

test('reservation holds the byte upper bound when affordable and falls back to the realistic estimate', () => {
    assert.equal(typeof determineReservationMicros, 'function', 'aibar-models.js must export determineReservationMicros');

    // 余额充足：按保守上限冻结，覆盖高熵内容
    assert.equal(determineReservationMicros(1_000, 300, 5_000), 1_000);
    // 上限冻不住但现实成本付得起：放行并冻结全部可用余额，而不是拒绝
    assert.equal(determineReservationMicros(1_000, 300, 400), 400);
    assert.equal(determineReservationMicros(1_000, 300, 300), 300);
    // 连现实成本都不够：拒绝
    assert.equal(determineReservationMicros(1_000, 300, 299), null);
    assert.equal(determineReservationMicros(1_000, 300, 0), null);
    // 边界：非法输入按 0 处理，现实成本与可用余额同为 0 时放行 0 冻结
    assert.equal(determineReservationMicros(NaN, NaN, NaN), 0);
    assert.equal(determineReservationMicros(0, 0, 0), 0);
});

test('settlement prefers provider usage and does not count wrapped Claude content twice', () => {
    const claude = summarizeCapture({
        body: {
            choices: [{ message: { content: 'abcd' } }],
            content: [{ type: 'text', text: 'abcd' }],
            usage: { input_tokens: 123, output_tokens: 7 },
        },
        chunks: [],
        capturedBytes: 10,
        statusCode: 200,
    }, 999);
    assert.deepEqual(claude, {
        inputTokens: 123,
        outputTokens: 7,
        truncated: false,
        hasError: false,
        hasContent: true,
        usageReported: true,
    });

    const fallback = summarizeCapture({
        body: {
            choices: [{ message: { content: 'abcd' } }],
            content: [{ type: 'text', text: 'abcd' }],
        },
        chunks: [],
        statusCode: 200,
    }, 5);
    assert.equal(fallback.inputTokens, 5);
    assert.equal(fallback.outputTokens, 1);

    const gemini = summarizeCapture({
        body: {
            choices: [{ message: { content: 'reply' } }],
            usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4 },
        },
        chunks: [],
        statusCode: 200,
    }, 99);
    assert.equal(gemini.inputTokens, 9);
    assert.equal(gemini.outputTokens, 4);
});

test('summarizeCapture flags truncated captures so settlement can fall back to the requested cap', () => {
    const truncated = summarizeCapture({
        body: { choices: [{ message: { content: 'partial' } }] },
        chunks: [],
        capturedBytes: 8 * 1024 * 1024,
        statusCode: 200,
    }, 10);
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.usageReported, false);

    // 提供商上报了用量时截断标记仍在，但结算端会优先采用上报值
    const truncatedWithUsage = summarizeCapture({
        body: {
            choices: [{ message: { content: 'partial' } }],
            usage: { prompt_tokens: 5, completion_tokens: 2 },
        },
        chunks: [],
        capturedBytes: 8 * 1024 * 1024,
        statusCode: 200,
    }, 10);
    assert.equal(truncatedWithUsage.truncated, true);
    assert.equal(truncatedWithUsage.usageReported, true);
    assert.equal(truncatedWithUsage.outputTokens, 2);
});

test('stale cleanup preserves active reservations until the request completes', () => {
    const db = getCommunityDb();
    const usageId = 'active-stale-reservation';
    const handle = 'active-stale-user';
    db.prepare(`
        INSERT INTO point_accounts (user_handle, balance_micros, held_micros, updated_at)
        VALUES (?, 1000, 200, ?)
    `).run(handle, new Date().toISOString());
    db.prepare(`
        INSERT INTO model_usage (
            id, user_handle, model_id, reserved_micros, status, created_at
        ) VALUES (?, ?, 'model', 200, 'reserved', ?)
    `).run(usageId, handle, '2020-01-01T00:00:00.000Z');

    trackActiveReservation(usageId);
    releaseStaleReservations(db);
    assert.equal(db.prepare('SELECT status FROM model_usage WHERE id = ?').get(usageId).status, 'reserved');
    assert.equal(db.prepare('SELECT held_micros FROM point_accounts WHERE user_handle = ?').get(handle).held_micros, 200);

    untrackActiveReservation(usageId);
    releaseStaleReservations(db);
    assert.equal(db.prepare('SELECT status FROM model_usage WHERE id = ?').get(usageId).status, 'failed');
    assert.equal(db.prepare('SELECT held_micros FROM point_accounts WHERE user_handle = ?').get(handle).held_micros, 0);
});

test('shared model source validation rejects providers needing unsupported persisted fields', async () => {
    const accepted = await invokeRoute(saveModel, {
        id: 'accepted-openai',
        name: 'Accepted OpenAI',
        source: 'openai',
        model: 'gpt-test',
    });
    assert.equal(accepted.status, 200);

    const acceptedClaude = await invokeRoute(saveModel, {
        id: 'accepted-claude',
        name: 'Accepted Anthropic',
        source: 'claude',
        model: 'claude-sonnet-4-5',
        endpoint: 'https://anthropic-compatible.example/v1',
    });
    assert.equal(acceptedClaude.status, 200);
    assert.equal(acceptedClaude.body.source, 'claude');
    assert.equal(acceptedClaude.body.endpoint, 'https://anthropic-compatible.example/v1');

    for (const source of ['azure_openai', 'vertexai', 'workers_ai', 'cometapi', 'unknown-provider']) {
        const result = await invokeRoute(saveModel, {
            id: `blocked-${source}`,
            name: `Blocked ${source}`,
            source,
            model: 'model-test',
        });
        assert.equal(result.status, 400, source);
    }
});

test('Claude requests use the native Anthropic endpoint and authentication contract', () => {
    const config = getClaudeApiConfig({
        reverse_proxy: 'https://anthropic-compatible.example/v1/',
        proxy_password: 'anthropic-test-key',
    }, directories);
    assert.deepEqual(config, {
        apiUrl: 'https://anthropic-compatible.example/v1',
        apiKey: 'anthropic-test-key',
        apiKeyHeader: 'x-api-key',
        headers: { 'anthropic-version': '2023-06-01' },
    });
});

test('non-streaming Claude replies join text blocks without exposing thinking or tool blocks', async (t) => {
    t.mock.method(console, 'debug', () => {});
    let content = [];
    const usage = { input_tokens: 12, output_tokens: 34 };
    const upstream = http.createServer((request, response) => {
        request.resume();
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ content, usage }));
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => upstream.close(resolve)));

    for (const fixture of [
        {
            blocks: [
                { type: 'thinking', thinking: 'private reasoning', text: 'not final text' },
                { type: 'text', text: '{"questions":[' },
                { type: 'tool_use', text: 'not final text' },
                { type: 'text', text: '{"question":"Which tone?"}]}' },
            ],
            expected: '{"questions":[{"question":"Which tone?"}]}',
        },
        { blocks: [{ type: 'text', text: 'ordinary reply' }], expected: 'ordinary reply' },
        { blocks: [{ type: 'thinking', thinking: 'private reasoning' }], expected: '' },
        { blocks: null, expected: '' },
    ]) {
        content = fixture.blocks;
        let reply;
        let status = 200;
        await generateChatCompletion({
            body: {
                chat_completion_source: 'claude', model: 'claude-sonnet-5',
                reverse_proxy: `http://127.0.0.1:${upstream.address().port}/v1`,
                proxy_password: 'test-key', stream: false, max_tokens: 4096,
                messages: [{ role: 'user', content: 'Return a JSON object.' }],
            },
            user: { directories }, socket: new EventEmitter(),
        }, {
            status(code) { status = code; return this; },
            send(value) { reply = value; return this; },
        });
        assert.equal(status, 200);
        assert.equal(reply.choices[0].message.content, fixture.expected);
        assert.deepEqual(reply.content, fixture.blocks);
        assert.deepEqual(reply.usage, usage);
    }
});

test('editing a shared model preserves its credential owner', async () => {
    const id = 'owner-preservation';
    const created = await invokeRoute(saveModel, {
        id,
        name: 'Owner Preservation',
        source: 'openai',
        model: 'gpt-test',
        secretId: 'owner-secret',
    });
    assert.equal(created.status, 200);

    const edited = await invokeRoute(saveModel, {
        id,
        name: 'Edited By Another Admin',
        source: 'openai',
        model: 'gpt-test-2',
        secretId: 'owner-secret',
    }, { handle: 'other-admin', name: 'Other Admin', admin: true });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.canManageCredentials, false);
    assert.equal(Object.hasOwn(edited.body, 'secretId'), false);
    assert.equal(Object.hasOwn(edited.body, 'endpoint'), false);
    assert.equal(getCommunityDb().prepare('SELECT owner_handle FROM shared_models WHERE id = ?').get(id).owner_handle, 'admin');
});

test('shared model credential metadata is visible only to its owner', async () => {
    const id = 'owner-list-isolation';
    const created = await invokeRoute(saveModel, {
        id,
        name: 'Owner List Isolation',
        source: 'openai',
        model: 'gpt-test',
        endpoint: 'https://owner.example/v1?token=private',
        secretId: 'private-secret-id',
    });
    assert.equal(created.body.canManageCredentials, true);
    assert.equal(created.body.secretId, 'private-secret-id');

    const otherAdmin = await invokeRoute(
        listModels,
        {},
        { handle: 'other-admin', name: 'Other Admin', admin: true },
    );
    const redacted = otherAdmin.body.models.find(model => model.id === id);
    assert.equal(redacted.canManageCredentials, false);
    assert.equal(redacted.apiKeySaved, true);
    assert.equal(Object.hasOwn(redacted, 'secretId'), false);
    assert.equal(Object.hasOwn(redacted, 'endpoint'), false);

    const edited = await invokeRoute(saveModel, {
        ...redacted,
        name: 'Safely Edited By Another Admin',
        model: 'gpt-test-2',
    }, { handle: 'other-admin', name: 'Other Admin', admin: true });
    assert.equal(edited.status, 200);
    const stored = getCommunityDb().prepare(`
        SELECT endpoint, secret_id, owner_handle FROM shared_models WHERE id = ?
    `).get(id);
    assert.deepEqual(stored, {
        endpoint: 'https://owner.example/v1?token=private',
        secret_id: 'private-secret-id',
        owner_handle: 'admin',
    });
});

test('another admin cannot redirect credentials owned by the original admin', async () => {
    const id = 'owner-endpoint-isolation';
    const created = await invokeRoute(saveModel, {
        id,
        name: 'Owner Endpoint Isolation',
        source: 'openai',
        model: 'gpt-test',
        endpoint: 'https://owner.example/v1',
        secretId: 'owner-secret',
    });
    assert.equal(created.status, 200);

    const edited = await invokeRoute(saveModel, {
        id,
        name: 'Redirected By Another Admin',
        source: 'openai',
        model: 'gpt-test',
        endpoint: 'https://attacker.example/v1',
        secretId: 'owner-secret',
    }, { handle: 'other-admin', name: 'Other Admin', admin: true });
    assert.equal(edited.status, 403);

    const stored = getCommunityDb().prepare(`
        SELECT endpoint, secret_id, owner_handle FROM shared_models WHERE id = ?
    `).get(id);
    assert.deepEqual(stored, {
        endpoint: 'https://owner.example/v1',
        secret_id: 'owner-secret',
        owner_handle: 'admin',
    });
});

test('registration handles are normalized and bounded', () => {
    assert.equal(normalizeRegistrationHandle('  Alice Smith  '), 'alice-smith');
    assert.equal(normalizeRegistrationHandle('a'.repeat(64)), 'a'.repeat(64));
    assert.equal(normalizeRegistrationHandle('a'.repeat(65)), '');
    assert.equal(normalizeRegistrationHandle('a'.repeat(1_000)), '');
    assert.equal(normalizeRegistrationHandle('../'), '');
});

test('registration rate limiting can distinguish clients behind a reverse proxy', () => {
    const request = {
        headers: { 'x-real-ip': '203.0.113.42' },
        socket: { remoteAddress: '127.0.0.1' },
    };
    assert.equal(registrationRateLimitKey(request, false), '127.0.0.1');
    assert.equal(registrationRateLimitKey(request, true), '127.0.0.1 (forwarded: 203.0.113.42)');
    assert.equal(registrationRateLimitKey({ ...request, socket: { remoteAddress: '192.0.2.10' } }, true), '192.0.2.10', '直连客户端不能伪造代理 IP 绕过限流');
});

test('closed public registration rejects normal and invite registrations without creating accounts', async () => {
    const previous = process.env.SILLYTAVERN_AIBAR_REGISTRATIONENABLED;
    process.env.SILLYTAVERN_AIBAR_REGISTRATIONENABLED = 'false';
    try {
        insertInvite('closed-registration-invite', 'CLOSED-REGISTRATION', 2);
        for (const inviteCode of ['', 'CLOSED-REGISTRATION']) {
            const result = await invokeRoute(registerUser, {
                handle: 'closed-registration-user', name: 'Closed Registration', password: 'test-password-123', inviteCode,
            });
            assert.equal(result.status, 403);
            assert.match(result.body.error, /注册已关闭/);
        }
        const db = getCommunityDb();
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM registration_requests WHERE handle = ?').get('closed-registration-user').count, 0);
        assert.equal(db.prepare('SELECT use_count FROM invites WHERE id = ?').get('closed-registration-invite').use_count, 0);
        assert.equal(await storage.getItem('user:closed-registration-user'), undefined);
    } finally {
        if (previous === undefined) delete process.env.SILLYTAVERN_AIBAR_REGISTRATIONENABLED;
        else process.env.SILLYTAVERN_AIBAR_REGISTRATIONENABLED = previous;
    }
});

test('registration without an invite creates a pending review request', async () => {
    const body = {
        inviteCode: '',
        handle: 'review-registration-user',
        name: 'Review Registration',
        password: 'password-123',
    };
    const result = await invokeRoute(registerUser, body);
    assert.equal(result.status, 202);
    assert.equal(result.body.status, 'pending');

    const db = getCommunityDb();
    assert.equal(db.prepare(`
        SELECT invite_id FROM registration_requests WHERE id = ?
    `).get(result.body.id).invite_id, null);
    assert.equal(await storage.getItem(`user:${body.handle}`), undefined);
    assert.equal(db.prepare('SELECT 1 FROM point_accounts WHERE user_handle = ?').get(body.handle), undefined);
});

test('concurrent invite registrations create one approved account with initial points', async () => {
    const inviteId = 'registration-race-invite';
    const inviteCode = 'REGISTRATION-RACE';
    insertInvite(inviteId, inviteCode, 2);

    const body = {
        inviteCode,
        handle: 'registration-race-user',
        name: 'Registration Race',
        password: 'password-123',
    };
    const results = await Promise.all([
        invokeRoute(registerUser, body),
        invokeRoute(registerUser, body),
    ]);
    assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);

    const db = getCommunityDb();
    assert.equal(db.prepare(`
        SELECT COUNT(*) AS count FROM registration_requests
        WHERE handle = ? AND status = 'approved'
    `).get(body.handle).count, 1);
    assert.equal(db.prepare('SELECT use_count FROM invites WHERE id = ?').get(inviteId).use_count, 1);
    assert.equal((await storage.getItem(`user:${body.handle}`)).handle, body.handle);
    assert.deepEqual(
        db.prepare(`
            SELECT balance_micros, held_micros FROM point_accounts WHERE user_handle = ?
        `).get(body.handle),
        { balance_micros: 10_000_000_000, held_micros: 0 },
    );
    assert.deepEqual(
        db.prepare(`
            SELECT delta_micros, balance_after_micros, kind
            FROM point_ledger WHERE user_handle = ?
        `).get(body.handle),
        { delta_micros: 10_000_000_000, balance_after_micros: 10_000_000_000, kind: 'signup_bonus' },
    );
});

test('concurrent approval of one request cannot delete the winning account', async () => {
    const inviteId = 'same-request-approval-invite';
    const registrationId = 'same-request-approval';
    const handle = 'same-request-user';
    insertInvite(inviteId, 'SAME-REQUEST-APPROVAL');
    insertRegistration(registrationId, handle, inviteId);

    const results = await suppressExpectedErrors(() => Promise.all([
        invokeRoute(reviewRegistration, { id: registrationId, action: 'approve' }, { handle: 'admin-a', name: 'Admin A', admin: true }),
        invokeRoute(reviewRegistration, { id: registrationId, action: 'approve' }, { handle: 'admin-b', name: 'Admin B', admin: true }),
    ]));
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);

    const account = await storage.getItem(`user:${handle}`);
    assert.equal(account.handle, handle);
    assert.equal(account._aibarApprovalClaim, undefined);
    assert.equal(
        getCommunityDb().prepare('SELECT balance_micros FROM point_accounts WHERE user_handle = ?').get(handle).balance_micros,
        10_000_000_000,
    );
    assert.equal(
        getCommunityDb().prepare(`
            SELECT COUNT(*) AS count FROM point_ledger
            WHERE user_handle = ? AND kind = 'signup_bonus'
        `).get(handle).count,
        1,
    );
    assert.deepEqual(
        getCommunityDb().prepare(`
            SELECT status, password_hash, password_salt
            FROM registration_requests WHERE id = ?
        `).get(registrationId),
        { status: 'approved', password_hash: '', password_salt: '' },
    );
});

test('registration rejection clears retained password material', async () => {
    const inviteId = 'rejected-registration-invite';
    const registrationId = 'rejected-registration';
    insertInvite(inviteId, 'REJECTED-REGISTRATION');
    insertRegistration(registrationId, 'rejected-registration-user', inviteId);

    const result = await invokeRoute(reviewRegistration, {
        id: registrationId,
        action: 'reject',
        reviewNote: 'not approved',
    });
    assert.equal(result.status, 200);
    assert.deepEqual(
        getCommunityDb().prepare(`
            SELECT status, password_hash, password_salt
            FROM registration_requests WHERE id = ?
        `).get(registrationId),
        { status: 'rejected', password_hash: '', password_salt: '' },
    );
});

test('the database rejects duplicate active registration handles', () => {
    const inviteId = 'duplicate-handle-approval-invite';
    const handle = 'duplicate-handle-user';
    insertInvite(inviteId, 'DUPLICATE-HANDLE-APPROVAL');
    insertRegistration('duplicate-handle-a', handle, inviteId);
    assert.throws(
        () => insertRegistration('duplicate-handle-b', handle, inviteId),
        error => String(error.code || '').startsWith('SQLITE_CONSTRAINT'),
    );
});

test('registration requests allow review-based submissions without invites', () => {
    const db = getCommunityDb();
    const id = 'registration-without-invite';
    db.prepare(`
        INSERT INTO registration_requests (
            id, handle, name, password_hash, password_salt, invite_id, created_at
        ) VALUES (?, 'registration-without-invite', 'No Invite', 'hash', 'salt', NULL, ?)
    `).run(id, new Date().toISOString());
    assert.equal(db.prepare('SELECT invite_id FROM registration_requests WHERE id = ?').get(id).invite_id, null);
});

test('database migration makes legacy registration invite references optional', () => {
    const databasePath = path.join(testRoot, 'legacy-required-invites.sqlite');
    let db = new Database(databasePath);
    db.exec(`
        CREATE TABLE invites (
            id TEXT PRIMARY KEY,
            code_hash TEXT NOT NULL UNIQUE,
            label TEXT NOT NULL DEFAULT '',
            created_by TEXT NOT NULL,
            max_uses INTEGER NOT NULL DEFAULT 1,
            use_count INTEGER NOT NULL DEFAULT 0,
            expires_at TEXT,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL
        );
        CREATE TABLE registration_requests (
            id TEXT PRIMARY KEY,
            handle TEXT NOT NULL,
            name TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            password_salt TEXT NOT NULL,
            invite_id TEXT NOT NULL REFERENCES invites(id),
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
            review_note TEXT NOT NULL DEFAULT '',
            reviewed_by TEXT,
            created_at TEXT NOT NULL,
            reviewed_at TEXT
        );
        INSERT INTO invites (id, code_hash, created_by, created_at)
        VALUES ('legacy-required-invite', 'legacy-required-hash', 'admin', '2026-01-01T00:00:00.000Z');
        INSERT INTO registration_requests (
            id, handle, name, password_hash, password_salt, invite_id, created_at
        ) VALUES (
            'legacy-required-registration', 'legacy-required-registration', 'Legacy',
            'hash', 'salt', 'legacy-required-invite', '2026-01-01T00:00:00.000Z'
        );
    `);
    db.close();

    db = createCommunityDatabase(databasePath);
    try {
        assert.equal(
            db.prepare('SELECT invite_id FROM registration_requests WHERE id = ?')
                .get('legacy-required-registration').invite_id,
            'legacy-required-invite',
        );
        db.prepare(`
            INSERT INTO registration_requests (
                id, handle, name, password_hash, password_salt, invite_id, created_at
            ) VALUES ('legacy-review-registration', 'legacy-review-registration', 'Review', 'hash', 'salt', NULL, ?)
        `).run(new Date().toISOString());
    } finally {
        db.close();
    }
});

test('database migration closes historical duplicate active registrations', () => {
    const databasePath = path.join(testRoot, 'legacy-registrations.sqlite');
    let db = createCommunityDatabase(databasePath);
    db.exec('DROP INDEX idx_registrations_active_handle');
    db.prepare(`
        INSERT INTO invites (id, code_hash, label, created_by, max_uses, created_at)
        VALUES ('legacy-invite', 'legacy-hash', '', 'admin', 10, ?)
    `).run(new Date().toISOString());
    const insert = db.prepare(`
        INSERT INTO registration_requests (
            id, handle, name, password_hash, password_salt, invite_id, created_at
        ) VALUES (?, 'legacy-duplicate', 'Legacy', 'hash', 'salt', 'legacy-invite', ?)
    `);
    insert.run('legacy-a', '2026-01-01T00:00:00.000Z');
    insert.run('legacy-b', '2026-01-02T00:00:00.000Z');
    // 模拟版本化迁移引入之前的历史库：游标拨回 2，重开时应重放去重迁移。
    db.pragma('user_version = 2');
    db.close();

    db = createCommunityDatabase(databasePath);
    try {
        const statuses = db.prepare(`
            SELECT status FROM registration_requests WHERE handle = 'legacy-duplicate' ORDER BY id
        `).all().map(row => row.status).sort();
        assert.deepEqual(statuses, ['pending', 'rejected']);
        assert.throws(
            () => db.prepare(`
                INSERT INTO registration_requests (
                    id, handle, name, password_hash, password_salt, invite_id, created_at
                ) VALUES ('legacy-c', 'legacy-duplicate', 'Legacy', 'hash', 'salt', 'legacy-invite', ?)
            `).run(new Date().toISOString()),
            error => String(error.code || '').startsWith('SQLITE_CONSTRAINT'),
        );
    } finally {
        db.close();
    }
});

test('database migration erases credentials from historical reviewed registrations', () => {
    const databasePath = path.join(testRoot, 'legacy-reviewed-registration.sqlite');
    let db = createCommunityDatabase(databasePath);
    db.prepare(`
        INSERT INTO invites (id, code_hash, label, created_by, max_uses, created_at)
        VALUES ('reviewed-invite', 'reviewed-hash', '', 'admin', 10, ?)
    `).run(new Date().toISOString());
    db.prepare(`
        INSERT INTO registration_requests (
            id, handle, name, password_hash, password_salt, invite_id,
            status, reviewed_by, created_at, reviewed_at
        ) VALUES (
            'legacy-reviewed', 'legacy-reviewed', 'Legacy', 'old-hash', 'old-salt',
            'reviewed-invite', 'approved', 'admin', ?, ?
        )
    `).run(new Date().toISOString(), new Date().toISOString());
    db.close();

    db = createCommunityDatabase(databasePath);
    try {
        assert.deepEqual(
            db.prepare(`
                SELECT password_hash, password_salt
                FROM registration_requests WHERE id = 'legacy-reviewed'
            `).get(),
            { password_hash: '', password_salt: '' },
        );
    } finally {
        db.close();
    }
});

test('failed approval provisioning rolls back only its claimed account and directory', async () => {
    const inviteId = 'failed-approval-invite';
    const registrationId = 'failed-approval';
    const handle = 'failed-approval-user';
    const accountRoot = path.join(testRoot, handle);
    const expectedSettingsPath = path.join(accountRoot, 'settings.json');
    insertInvite(inviteId, 'FAILED-APPROVAL');
    insertRegistration(registrationId, handle, inviteId);

    const originalExistsSync = fs.existsSync;
    fs.existsSync = target => target === expectedSettingsPath ? false : originalExistsSync(target);
    let result;
    try {
        result = await suppressExpectedErrors(() => invokeRoute(
            reviewRegistration,
            { id: registrationId, action: 'approve' },
            { handle: 'admin-a', name: 'Admin A', admin: true },
        ));
    } finally {
        fs.existsSync = originalExistsSync;
    }

    assert.equal(result.status, 400);
    assert.equal(await storage.getItem(`user:${handle}`), undefined);
    assert.equal(fs.existsSync(accountRoot), false);
    const registration = getCommunityDb().prepare(`
        SELECT status, reviewed_at FROM registration_requests WHERE id = ?
    `).get(registrationId);
    assert.equal(registration.status, 'pending');
    assert.equal(registration.reviewed_at, null);
    assert.equal(getCommunityDb().prepare('SELECT 1 FROM point_accounts WHERE user_handle = ?').get(handle), undefined);
});

test('failed invite registration returns its invite use and leaves no account or points', async () => {
    const inviteId = 'failed-invite-registration-invite';
    const inviteCode = 'FAILED-INVITE-REGISTRATION';
    const handle = 'failed-invite-registration-user';
    const accountRoot = path.join(testRoot, handle);
    const expectedSettingsPath = path.join(accountRoot, 'settings.json');
    insertInvite(inviteId, inviteCode, 1);

    const originalExistsSync = fs.existsSync;
    fs.existsSync = target => target === expectedSettingsPath ? false : originalExistsSync(target);
    let result;
    try {
        result = await suppressExpectedErrors(() => invokeRoute(registerUser, {
            inviteCode,
            handle,
            name: 'Failed Invite Registration',
            password: 'password-123',
        }));
    } finally {
        fs.existsSync = originalExistsSync;
    }

    assert.equal(result.status, 500);
    assert.equal(await storage.getItem(`user:${handle}`), undefined);
    assert.equal(fs.existsSync(accountRoot), false);
    assert.equal(getCommunityDb().prepare('SELECT use_count FROM invites WHERE id = ?').get(inviteId).use_count, 0);
    assert.equal(getCommunityDb().prepare('SELECT 1 FROM registration_requests WHERE handle = ?').get(handle), undefined);
    assert.equal(getCommunityDb().prepare('SELECT 1 FROM point_accounts WHERE user_handle = ?').get(handle), undefined);
});

test('Discord import batches validate provenance and register idempotently', async () => {
    const manifest = discordManifest({
        threadId: '1478612237869519201',
        syncedAt: '2026-08-03T01:00:00.000Z',
        period: 'previous-day',
        filters: { tags: ['中文', '剧情'], tagMatch: 'all' },
    });
    const invalid = await suppressExpectedErrors(() => invokeRoute(registerDiscordBatch, {
        manifest: { ...manifest, guildId: '1478612237869519299' },
    }));
    assert.equal(invalid.status, 400);
    assert.match(invalid.body.error, /来源/);

    const created = await invokeRoute(registerDiscordBatch, { manifest });
    assert.equal(created.status, 201);
    assert.equal(created.body.items.length, 1);
    assert.equal(created.body.items[0].status, 'queued');
    assert.equal(created.body.manifest.period, 'previous-day');
    assert.deepEqual(created.body.manifest.filters, { tags: ['中文', '剧情'], tagMatch: 'all' });

    const mismatchedFilters = await suppressExpectedErrors(() => invokeRoute(registerDiscordBatch, {
        manifest: { ...manifest, syncedAt: '2026-08-03T01:01:00.000Z', filters: { tags: ['原创'], tagMatch: 'any' } },
    }));
    assert.equal(mismatchedFilters.status, 400);
    assert.match(mismatchedFilters.body.error, /筛选条件/);

    const repeated = await invokeRoute(registerDiscordBatch, { manifest });
    assert.equal(repeated.status, 200);
    assert.equal(repeated.body.id, created.body.id);
    assert.equal(getCommunityDb().prepare(`
        SELECT COUNT(*) AS count FROM discord_import_items WHERE batch_id = ?
    `).get(created.body.id).count, 1);
});

test('Discord imports store trusted hashes, publish versions, and deduplicate cross-posts', async () => {
    const firstManifest = discordManifest({
        threadId: '1478612237869519202',
        syncedAt: '2026-08-03T02:00:00.000Z',
        title: 'Discord Imported Work',
    });
    const firstBatch = await invokeRoute(registerDiscordBatch, { manifest: firstManifest });
    const firstItem = firstBatch.body.items[0];
    const firstBytes = Buffer.from('discord-card-version-one');
    const firstHash = crypto.createHash('sha256').update(firstBytes).digest('hex');
    const foreignUpload = await uploadDiscordTestFile(
        firstItem.id,
        firstBytes,
        'card.png',
        { handle: 'other-admin', name: 'Other Admin', admin: true },
    );
    assert.equal(foreignUpload.status, 404);
    assert.equal(getCommunityDb().prepare(`
        SELECT status FROM discord_import_items WHERE id = ?
    `).get(firstItem.id).status, 'queued');

    const firstUpload = await uploadDiscordTestFile(firstItem.id, firstBytes);
    assert.equal(firstUpload.status, 200);
    assert.equal(firstUpload.body.status, 'validated');
    assert.equal(firstUpload.body.fileSha256, firstHash);
    const repeatedValidatedBatch = await invokeRoute(registerDiscordBatch, { manifest: firstManifest });
    assert.equal(repeatedValidatedBatch.body.items[0].status, 'validated');
    const storedAsset = getCommunityDb().prepare(`
        SELECT raw_asset_path FROM discord_import_items WHERE id = ?
    `).get(firstItem.id).raw_asset_path;
    assert.equal(fs.readFileSync(path.join(testRoot, '_aibar', storedAsset)).toString(), firstBytes.toString());

    const firstPublish = await invokeRoute(publishDiscordItem, { sourceId: characterAvatar }, undefined, {
        params: { itemId: firstItem.id },
    });
    assert.equal(firstPublish.status, 201);
    assert.equal(firstPublish.body.item.status, 'published');
    assert.equal(firstPublish.body.work.versionNumber, 1);
    const firstWorkId = firstPublish.body.work.id;
    const firstVersionId = firstPublish.body.item.workVersionId;
    const firstSnapshot = JSON.parse(getCommunityDb().prepare(`
        SELECT payload_json FROM work_versions WHERE id = ?
    `).get(firstVersionId).payload_json);
    assert.equal(firstSnapshot.externalSource.provider, 'discord');
    assert.equal(firstSnapshot.externalSource.fileSha256, firstHash);
    assert.equal(firstSnapshot.externalSource.threadId, firstManifest.cards[0].threadId);
    const repeatedPublish = await invokeRoute(publishDiscordItem, { sourceId: characterAvatar }, undefined, {
        params: { itemId: firstItem.id },
    });
    assert.equal(repeatedPublish.status, 200);
    assert.equal(repeatedPublish.body.work.id, firstWorkId);
    assert.equal(getCommunityDb().prepare(`
        SELECT COUNT(*) AS count FROM work_versions WHERE work_id = ?
    `).get(firstWorkId).count, 1);

    const updateManifest = discordManifest({
        threadId: firstManifest.cards[0].threadId,
        syncedAt: '2026-08-03T03:00:00.000Z',
        title: 'Discord Imported Work v2',
    });
    const updateBatch = await invokeRoute(registerDiscordBatch, { manifest: updateManifest });
    const updateItem = updateBatch.body.items[0];
    await uploadDiscordTestFile(updateItem.id, Buffer.from('discord-card-version-two'));
    const updatedPublish = await invokeRoute(publishDiscordItem, { sourceId: characterAvatar }, undefined, {
        params: { itemId: updateItem.id },
    });
    assert.equal(updatedPublish.status, 200);
    assert.equal(updatedPublish.body.work.id, firstWorkId);
    assert.equal(updatedPublish.body.work.versionNumber, 2);

    const mirrorManifest = discordManifest({
        threadId: '1478612237869519203',
        syncedAt: '2026-08-03T04:00:00.000Z',
        title: 'Mirrored Discord Work',
    });
    const mirrorBatch = await invokeRoute(registerDiscordBatch, { manifest: mirrorManifest });
    const mirrorItem = mirrorBatch.body.items[0];
    await uploadDiscordTestFile(mirrorItem.id, firstBytes);
    const duplicatePublish = await invokeRoute(publishDiscordItem, { sourceId: characterAvatar }, undefined, {
        params: { itemId: mirrorItem.id },
    });
    assert.equal(duplicatePublish.status, 200);
    assert.equal(duplicatePublish.body.item.status, 'duplicate');
    assert.equal(duplicatePublish.body.item.workId, firstWorkId);
    assert.equal(duplicatePublish.body.item.workVersionId, firstVersionId);
    assert.equal(getCommunityDb().prepare('SELECT COUNT(*) AS count FROM works WHERE id = ?').get(firstWorkId).count, 1);
});

test('manual Discord publication creates one public work and deduplicates by server-side PNG hash', async () => {
    const firstSource = {
        guildId: DISCORD_TEST_GUILD_ID,
        channelId: '1478601254312874024',
        threadId: '1478612237869519301',
        cardId: '1478612237869519301',
        sourceUrl: `https://discord.com/channels/${DISCORD_TEST_GUILD_ID}/1478612237869519301`,
        title: 'Manual Discord Public Work',
        authorName: 'Discord Author',
        tags: ['中文', '剧情'],
    };
    const { parse: parseCard } = await import('../src/character-card-parser.js');
    const { characterContentHash } = await import('../src/aibar-character-summary.js');
    const parsedCard = JSON.parse(await parseCard(path.join(directories.characters, characterAvatar), 'png'));
    const trustedHash = `content:${characterContentHash(parsedCard)}`;

    const firstPublish = await invokeRoute(publishDiscordWork, {
        sourceId: characterAvatar,
        source: firstSource,
    });
    assert.equal(firstPublish.status, 201);
    assert.equal(firstPublish.body.status, 'published');
    assert.equal(firstPublish.body.work.status, 'published');
    assert.equal(firstPublish.body.work.versionNumber, 1);
    const firstWorkId = firstPublish.body.work.id;
    const firstSnapshot = JSON.parse(getCommunityDb().prepare(`
        SELECT payload_json FROM work_versions WHERE id = ?
    `).get(firstPublish.body.versionId).payload_json);
    assert.equal(firstSnapshot.externalSource.provider, 'discord');
    assert.equal(firstSnapshot.externalSource.fileSha256, trustedHash);
    assert.equal(firstSnapshot.externalSource.channelId, firstSource.channelId);
    // 查重走索引列而不是 json_extract 全表扫描：发布后两列都必须落库
    const indexed = getCommunityDb().prepare(`
        SELECT external_sha256, external_thread_key FROM work_versions WHERE id = ?
    `).get(firstPublish.body.versionId);
    assert.equal(indexed.external_sha256, trustedHash);
    assert.equal(indexed.external_thread_key, `${firstSource.guildId}:${firstSource.channelId}:${firstSource.threadId}@admin`);

    const duplicatePublish = await invokeRoute(publishDiscordWork, {
        sourceId: characterAvatar,
        source: {
            ...firstSource,
            threadId: '1478612237869519302',
            cardId: '1478612237869519302',
            sourceUrl: `https://discord.com/channels/${DISCORD_TEST_GUILD_ID}/1478612237869519302`,
            title: 'Mirrored Manual Discord Work',
        },
    });
    assert.equal(duplicatePublish.status, 200);
    assert.equal(duplicatePublish.body.status, 'duplicate');
    assert.equal(duplicatePublish.body.work.id, firstWorkId);
    assert.equal(getCommunityDb().prepare(`
        SELECT COUNT(*) AS count FROM work_versions WHERE work_id = ?
    `).get(firstWorkId).count, 1);
});

test('simultaneous manual Discord publications create only one public version', async () => {
    const { read, write } = await import('../src/character-card-parser.js');
    const original = fs.readFileSync(path.join(directories.characters, characterAvatar));
    const card = JSON.parse(read(original));
    card.name = 'Concurrent Discord publication';
    if (card.data) card.data.name = card.name;
    const sourceId = 'concurrent-discord.png';
    fs.writeFileSync(path.join(directories.characters, sourceId), write(original, JSON.stringify(card)));
    const source = {
        guildId: DISCORD_TEST_GUILD_ID,
        channelId: '1478601254312874024',
        threadId: '1478612237869519401',
        cardId: '1478612237869519401',
        sourceUrl: `https://discord.com/channels/${DISCORD_TEST_GUILD_ID}/1478612237869519401`,
        title: card.name,
        authorName: 'Test Author',
        tags: [],
    };
    const responses = await Promise.all(Array.from({ length: 3 }, () => invokeRoute(publishDiscordWork, { sourceId, source })));
    assert.deepEqual(responses.map(response => response.body.status).sort(), ['duplicate', 'duplicate', 'published']);
    const workIds = new Set(responses.map(response => response.body.work.id));
    assert.equal(workIds.size, 1);
    assert.equal(getCommunityDb().prepare('SELECT COUNT(*) AS count FROM work_versions WHERE work_id = ?').get([...workIds][0]).count, 1);
});

test('story publication rejects missing and invalid MOD snapshots', async () => {
    for (const sourceId of ['missing-mod-story', 'invalid-mod-story']) {
        const result = await suppressExpectedErrors(() => invokeRoute(publishWork, {
            sourceType: 'story',
            sourceId,
            title: sourceId,
        }));
        assert.equal(result.status, 400, sourceId);
        assert.match(result.body.error, /MOD|提示词/);
    }
});

test('community character publication creates and serves an immutable WebP preview', async () => {
    const published = await invokeRoute(publishWork, {
        sourceType: 'character',
        sourceId: characterAvatar,
        title: 'Preview Character',
    });
    assert.equal(published.status, 201);

    const previewPath = communityCoverPreviewPath(published.body.id, published.body.latestVersionId);
    assert.equal(fs.existsSync(previewPath), true);
    const preview = fs.readFileSync(previewPath);
    const original = fs.readFileSync(path.join(directories.characters, characterAvatar));
    const dimensions = sizeOf(preview);
    assert.equal(preview.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(preview.subarray(8, 12).toString('ascii'), 'WEBP');
    assert.deepEqual({ width: dimensions.width, height: dimensions.height }, { width: 384, height: 512 });
    assert.ok(preview.length < original.length);

    const asset = await invokeRoute(getWorkVersion, {}, undefined, {
        params: { versionId: published.body.latestVersionId, kind: 'asset' },
    });
    assert.match(asset.body, /character\.png$/);

    fs.unlinkSync(previewPath);
    const cover = await invokeRoute(getWorkVersion, {}, undefined, {
        params: { versionId: published.body.latestVersionId, kind: 'cover' },
    });
    assert.equal(cover.status, 200);
    assert.equal(cover.body, previewPath);
    assert.equal(cover.headers['cache-control'], 'private, max-age=31536000, immutable');
    assert.equal(fs.existsSync(previewPath), true);

    assert.equal((await invokeRoute(deleteWork, { id: published.body.id })).status, 204);
    assert.equal(fs.existsSync(previewPath), false);
});

test('hidden community works enforce author and administrator governance', async () => {
    const author = { handle: 'community-author', name: 'Community Author', admin: false };
    const outsider = { handle: 'community-outsider', name: 'Community Outsider', admin: false };
    const administrator = { handle: 'community-admin', name: 'Community Admin', admin: true };
    const published = await invokeRoute(publishWork, {
        sourceType: 'mod',
        sourceId: 'valid-mod',
        title: 'Governed Work',
    }, author);
    assert.equal(published.status, 201);
    assert.equal(published.body.canManage, true);

    const forbiddenStatus = await invokeRoute(setWorkStatus, {
        id: published.body.id,
        status: 'hidden',
    }, outsider);
    assert.equal(forbiddenStatus.status, 403);

    const hidden = await invokeRoute(setWorkStatus, {
        id: published.body.id,
        status: 'hidden',
    }, author);
    assert.equal(hidden.status, 200);
    assert.equal(hidden.body.status, 'hidden');

    const publicList = await invokeRoute(listWorks, {}, outsider);
    assert.equal(publicList.body.works.some(work => work.id === published.body.id), false);
    const authorList = await invokeRoute(listWorks, { mineOnly: true }, author);
    assert.equal(authorList.body.works.find(work => work.id === published.body.id)?.status, 'hidden');
    const moderationList = await invokeRoute(listWorks, { includeHidden: true }, administrator);
    assert.equal(moderationList.body.works.find(work => work.id === published.body.id)?.canManage, true);

    assert.equal((await invokeRoute(getWork, { id: published.body.id }, outsider)).status, 404);
    assert.equal((await invokeRoute(getWork, { id: published.body.id }, author)).status, 200);
    assert.equal((await invokeRoute(getWorkVersion, {}, outsider, {
        params: { versionId: published.body.latestVersionId, kind: 'asset' },
    })).status, 404);

    const republished = await invokeRoute(publishWork, {
        sourceType: 'mod',
        sourceId: 'valid-mod',
        workId: published.body.id,
        title: 'Governed Work v2',
    }, author);
    assert.equal(republished.status, 200);
    assert.equal(republished.body.status, 'published');

    const hiddenByAdmin = await invokeRoute(setWorkStatus, {
        id: published.body.id,
        status: 'hidden',
    }, administrator);
    assert.equal(hiddenByAdmin.status, 200);
    assert.equal(hiddenByAdmin.body.canManage, true);
    assert.equal((await invokeRoute(deleteWork, { id: published.body.id }, outsider)).status, 403);
    assert.equal((await invokeRoute(deleteWork, { id: published.body.id }, administrator)).status, 204);
    assert.equal(getCommunityDb().prepare('SELECT 1 FROM works WHERE id = ?').get(published.body.id), undefined);
});

test('story publication rejects missing and invalid world dependencies', async () => {
    for (const sourceId of ['missing-world-story', 'invalid-world-story']) {
        const result = await suppressExpectedErrors(() => invokeRoute(publishWork, {
            sourceType: 'story',
            sourceId,
            title: sourceId,
        }));
        assert.equal(result.status, 400, sourceId);
        assert.match(result.body.error, /世界书|JSON/);
    }
});

test('story launch returns the installed MOD snapshots', async () => {
    const published = await invokeRoute(publishWork, {
        sourceType: 'story',
        sourceId: 'valid-mod-story',
        title: 'Valid MOD Story',
    });
    assert.equal(published.status, 201);

    const launched = await invokeRoute(launchWork, { id: published.body.id });
    assert.equal(launched.status, 201);
    assert.equal(fs.existsSync(path.join(directories.thumbnailsAvatar, launched.body.avatar)), true);
    assert.deepEqual(launched.body.story.modIds, ['valid-mod']);
    assert.equal(launched.body.installedMods.length, 1);
    assert.deepEqual(launched.body.installedMods[0], settings.aibar.simple_ui_mods[0]);
});

test('story launch rejects an old snapshot with a missing world dependency', async () => {
    const published = await invokeRoute(publishWork, {
        sourceType: 'story',
        sourceId: 'valid-world-story',
        title: 'Missing Snapshot World',
    });
    assert.equal(published.status, 201);

    const db = getCommunityDb();
    const work = db.prepare('SELECT latest_version_id FROM works WHERE id = ?').get(published.body.id);
    const version = db.prepare('SELECT payload_json FROM work_versions WHERE id = ?').get(work.latest_version_id);
    const snapshot = JSON.parse(version.payload_json);
    delete snapshot.dependencies.world;
    db.prepare('UPDATE work_versions SET payload_json = ? WHERE id = ?')
        .run(JSON.stringify(snapshot), work.latest_version_id);

    const launched = await suppressExpectedErrors(() => invokeRoute(launchWork, { id: published.body.id }));
    assert.equal(launched.status, 400);
    assert.match(launched.body.error, /世界书/);
});

test('launch database failure rolls back MOD and story filesystem changes', async () => {
    const sources = [
        { sourceType: 'mod', sourceId: 'valid-mod', title: 'Rollback MOD Launch' },
        { sourceType: 'story', sourceId: 'valid-world-story', title: 'Rollback Story Launch' },
    ];

    for (const source of sources) {
        const published = await invokeRoute(publishWork, source);
        assert.equal(published.status, 201, source.sourceType);

        const db = getCommunityDb();
        const beforeTree = snapshotTree(userRoot);
        const beforeLaunches = db.prepare('SELECT COUNT(*) AS count FROM launch_events').get().count;
        db.exec(`
            CREATE TRIGGER fail_launch_insert
            BEFORE INSERT ON launch_events
            BEGIN
                SELECT RAISE(ABORT, 'injected launch insert failure');
            END;
        `);

        let launched;
        try {
            launched = await suppressExpectedErrors(() => invokeRoute(launchWork, { id: published.body.id }));
        } finally {
            db.exec('DROP TRIGGER fail_launch_insert');
        }

        // 注入的 SQLite 故障属于内部错误，publicErrorStatus 应给出 500 而非 400。
        assert.equal(launched.status, 500, source.sourceType);
        assert.deepEqual(snapshotTree(userRoot), beforeTree, source.sourceType);
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM launch_events').get().count, beforeLaunches, source.sourceType);
    }
});

test('publish finalization failure leaves no committed database rows', async (t) => {
    const originalChmodSync = fs.chmodSync;
    let injected = false;
    fs.chmodSync = (target, mode) => {
        if (!injected && mode === 0o444) {
            injected = true;
            throw new Error('injected publish finalization failure');
        }
        return originalChmodSync(target, mode);
    };
    t.after(() => { fs.chmodSync = originalChmodSync; });

    const title = 'Rollback Probe';
    const result = await suppressExpectedErrors(() => invokeRoute(publishWork, {
        sourceType: 'mod',
        sourceId: 'valid-mod',
        title,
    }));
    assert.equal(result.status, 400);
    assert.equal(injected, true);

    const db = getCommunityDb();
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM works WHERE title = ?').get(title).count, 0);
    assert.equal(db.prepare(`
        SELECT COUNT(*) AS count
        FROM work_versions v
        LEFT JOIN works w ON w.id = v.work_id
        WHERE v.title = ? OR w.id IS NULL
    `).get(title).count, 0);
});

test('the per-user rate limiter rejects excess requests with 429 and isolates users', async () => {
    const limiter = createUserRateLimiter({ points: 2, duration: 60, message: '测试限流' });
    const run = async (handle) => {
        const result = { status: 200, body: null, headers: {}, nextCalls: 0 };
        const response = {
            headersSent: false,
            set(name, value) {
                result.headers[String(name).toLowerCase()] = String(value);
                return this;
            },
            status(value) {
                result.status = value;
                return this;
            },
            json(value) {
                result.body = value;
                return this;
            },
        };
        await limiter({ user: { profile: { handle } } }, response, () => { result.nextCalls += 1; });
        return result;
    };

    assert.equal((await run('rate-limit-user')).nextCalls, 1);
    assert.equal((await run('rate-limit-user')).nextCalls, 1);
    const limited = await run('rate-limit-user');
    assert.equal(limited.status, 429);
    assert.equal(limited.nextCalls, 0);
    assert.match(limited.body.error, /测试限流/);
    assert.ok(Number(limited.headers['retry-after']) >= 1);
    assert.equal((await run('other-rate-limit-user')).nextCalls, 1, 'other users must not share the budget');
});

test('expensive AIBAR routes are mounted behind per-user rate limiters', () => {
    const guardedRoutes = [
        [modelsRouter, '/models/generate'],
        [modelsRouter, '/points/redeem'],
        [aibarRouter, '/discord-import/fetch'],
        [aibarRouter, '/images/save'],
        [communityRouter, '/works/publish'],
        [communityRouter, '/works/launch'],
        [communityRouter, '/works/comments/add'],
    ];
    for (const [router, routePath] of guardedRoutes) {
        const layer = findRouteLayer(router, routePath, 'post');
        assert.ok(layer, routePath);
        assert.ok(layer.route.stack.length >= 2, `${routePath} must have a middleware in front of the handler`);
        assert.equal(layer.route.stack[0].handle.name, 'userRateLimit', routePath);
    }
});

test('the story list skips corrupt files, strips oversized covers, and caps at 500 items', async () => {
    const storiesDirectory = path.join(userRoot, 'aibar', 'stories');
    fs.writeFileSync(path.join(storiesDirectory, 'corrupt-story.json'), '{ not json', 'utf8');
    fs.writeFileSync(path.join(storiesDirectory, 'big-cover-story.json'), JSON.stringify({
        id: 'big-cover-story',
        title: 'Big Cover',
        characterAvatar,
        updatedAt: '2099-01-01T00:00:00.000Z',
        coverImage: `data:image/png;base64,${'A'.repeat(70_000)}`,
    }), 'utf8');

    const listed = await suppressExpectedErrors(() => invokeRoute(listStories, {}));
    assert.equal(listed.status, 200);
    assert.equal(listed.body.some(story => story.id === 'corrupt-story'), false, 'corrupt stories must be skipped');
    assert.equal(listed.body.find(story => story.id === 'big-cover-story').coverImage, '', 'oversized covers must be stripped');
    assert.equal(listed.body.some(story => story.id === 'valid-mod-story'), true, 'valid stories must still be listed');

    for (let index = 0; index < 510; index += 1) {
        fs.writeFileSync(
            path.join(storiesDirectory, `bulk-story-${index}.json`),
            JSON.stringify({ id: `bulk-story-${index}`, title: 'Bulk', characterAvatar }),
            'utf8',
        );
    }
    const capped = await suppressExpectedErrors(() => invokeRoute(listStories, {}));
    assert.equal(capped.status, 200);
    assert.equal(capped.body.length, 500);
    for (let index = 0; index < 510; index += 1) {
        fs.rmSync(path.join(storiesDirectory, `bulk-story-${index}.json`), { force: true });
    }
});

test('shared generation rejects oversized or malformed message payloads', async () => {
    assert.equal(validateGenerationMessages([{ role: 'user', content: 'hi' }]), null);
    assert.equal(validateGenerationMessages('prompt'), null);
    assert.match(validateGenerationMessages(Array.from({ length: 401 }, () => ({ content: 'x' }))), /上限/);
    assert.match(validateGenerationMessages([42]), /无效/);
    assert.match(validateGenerationMessages(null), /消息列表/);
    assert.match(validateGenerationMessages([{ content: 'y'.repeat(400_001) }]), /长度上限/);

    const tooMany = await suppressExpectedErrors(() => invokeRoute(generateShared, {
        aibar_model_id: 'any',
        messages: Array.from({ length: 401 }, () => ({ content: 'x' })),
    }, { handle: 'bounds-user', name: 'Bounds', admin: false }));
    assert.equal(tooMany.status, 400);
    assert.match(tooMany.body.error.message, /消息数量/);

    const badEntry = await suppressExpectedErrors(() => invokeRoute(generateShared, {
        aibar_model_id: 'any',
        messages: [{ content: 'ok' }, 42],
    }, { handle: 'bounds-user', name: 'Bounds', admin: false }));
    assert.equal(badEntry.status, 400);
    assert.match(badEntry.body.error.message, /无效/);
});

test('public error messages hide internal details but keep validation text', async () => {
    const validation = new Error('作品标题不能为空');
    assert.equal(publicError(validation, '请求处理失败'), '作品标题不能为空');

    const statusError = new Error('自定义校验失败');
    statusError.statusCode = 422;
    assert.equal(publicError(statusError, '请求处理失败'), '自定义校验失败');

    await suppressExpectedErrors(() => {
        const fsError = new Error(`ENOENT: no such file or directory, open '${path.join(userRoot, 'secret.json')}'`);
        fsError.code = 'ENOENT';
        fsError.syscall = 'open';
        assert.equal(publicError(fsError, '请求处理失败'), '请求处理失败');

        const sqliteError = new Error('UNIQUE constraint failed: works.id');
        sqliteError.code = 'SQLITE_CONSTRAINT_PRIMARYKEY';
        assert.equal(publicError(sqliteError, '请求处理失败'), '请求处理失败');

        assert.equal(publicError(new SyntaxError('Unexpected token in JSON'), '请求处理失败'), '请求处理失败');
    });
});

test('settlement charges produced content even when the stream reports a trailing error', () => {
    const db = getCommunityDb();
    const model = { id: 'partial-billing-model', input_price_micros: 10, output_price_micros: 20 };
    const now = new Date().toISOString();
    const insertReservedUsage = (usageId, handle, reservedMicros) => {
        db.prepare(`
            INSERT OR REPLACE INTO point_accounts (user_handle, balance_micros, held_micros, updated_at)
            VALUES (?, 1000000, ?, ?)
        `).run(handle, reservedMicros, now);
        db.prepare(`
            INSERT INTO model_usage (
                id, user_handle, model_id, input_tokens, reserved_micros, status, created_at
            ) VALUES (?, ?, ?, 0, ?, 'reserved', ?)
        `).run(usageId, handle, model.id, reservedMicros, now);
    };

    insertReservedUsage('partial-billing-usage', 'partial-billing-user', 500);
    settleGeneration({ usageId: 'partial-billing-usage' }, model, {
        body: null,
        chunks: [
            'data: {"choices":[{"delta":{"content":"partial reply"}}]}\n\n',
            'data: {"error":{"message":"stream aborted"}}\n\n',
        ],
        statusCode: 200,
    }, 50);
    const partial = db.prepare('SELECT * FROM model_usage WHERE id = ?').get('partial-billing-usage');
    assert.equal(partial.status, 'failed');
    assert.ok(partial.charged_micros > 0, 'produced content must still be charged');
    assert.equal(db.prepare(`
        SELECT COUNT(*) AS count FROM point_ledger WHERE reference_id = ?
    `).get('partial-billing-usage').count, 1);

    insertReservedUsage('empty-billing-usage', 'empty-billing-user', 500);
    settleGeneration({ usageId: 'empty-billing-usage' }, model, {
        body: null,
        chunks: ['data: {"error":{"message":"upstream exploded"}}\n\n'],
        statusCode: 200,
    }, 50);
    const empty = db.prepare('SELECT * FROM model_usage WHERE id = ?').get('empty-billing-usage');
    assert.equal(empty.status, 'failed');
    assert.equal(empty.charged_micros, 0, 'content-free errors stay free');

    insertReservedUsage('http-failure-usage', 'http-failure-user', 500);
    settleGeneration({ usageId: 'http-failure-usage' }, model, {
        body: null,
        chunks: ['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'],
        statusCode: 502,
    }, 50);
    const httpFailure = db.prepare('SELECT * FROM model_usage WHERE id = ?').get('http-failure-usage');
    assert.equal(httpFailure.status, 'failed');
    assert.equal(httpFailure.charged_micros, 0, 'HTTP-level failures stay free');
});

test('PNG character metadata survives zTXt/iTXt chunks, broken CRCs and corrupt ccv3 payloads', async () => {
    const zlib = await import('node:zlib');
    const crc32 = (await import('crc-32')).default;
    const { read } = await import('../src/character-card-parser.js');

    const signature = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    /** @type {(name: string, data: Buffer, corruptCrc?: boolean) => Buffer} */
    const pngChunk = (name, data, corruptCrc = false) => {
        const nameBuffer = Buffer.from(name, 'latin1');
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        const crcBuffer = Buffer.alloc(4);
        const crcValue = (crc32.buf(Buffer.concat([nameBuffer, data])) >>> 0);
        crcBuffer.writeUInt32BE(corruptCrc ? ((crcValue ^ 0xDEADBEEF) >>> 0) : crcValue);
        return Buffer.concat([length, nameBuffer, data, crcBuffer]);
    };
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(1, 0);
    ihdrData.writeUInt32BE(1, 4);
    ihdrData[8] = 8;
    ihdrData[9] = 6;
    /** @type {(chunks: Buffer[], trailing?: Buffer) => Buffer} */
    const buildPng = (chunks, trailing = Buffer.alloc(0)) => Buffer.concat([
        signature,
        pngChunk('IHDR', ihdrData),
        ...chunks,
        pngChunk('IEND', Buffer.alloc(0)),
        trailing,
    ]);
    /** @type {(json: object) => string} */
    const encodeCard = json => Buffer.from(JSON.stringify(json), 'utf8').toString('base64');

    const v2Card = { name: '测试角色', description: 'v2' };
    const v3Card = { spec: 'chara_card_v3', data: { name: '测试角色', description: 'v3' } };

    // zTXt：keyword \0 compressionMethod(0) + deflate(base64)
    const ztxtData = Buffer.concat([
        Buffer.from('chara', 'latin1'),
        Buffer.from([0, 0]),
        zlib.deflateSync(Buffer.from(encodeCard(v2Card), 'latin1')),
    ]);
    assert.deepEqual(JSON.parse(read(buildPng([pngChunk('zTXt', ztxtData)]))), v2Card);

    // iTXt（压缩）：keyword \0 compFlag(1) compMethod(0) lang \0 translated \0 deflate(base64)
    const itxtData = Buffer.concat([
        Buffer.from('ccv3', 'latin1'),
        Buffer.from([0, 1, 0, 0, 0]),
        zlib.deflateSync(Buffer.from(encodeCard(v3Card), 'utf8')),
    ]);
    assert.deepEqual(JSON.parse(read(buildPng([pngChunk('iTXt', itxtData)]))), v3Card);

    // CRC 损坏 + IEND 后尾随垃圾：仍能读出 tEXt chara
    const textData = Buffer.concat([
        Buffer.from('chara', 'latin1'),
        Buffer.from([0]),
        Buffer.from(encodeCard(v2Card), 'latin1'),
    ]);
    const brokenPng = buildPng([pngChunk('tEXt', textData, true)], Buffer.from('junk-after-iend'));
    assert.deepEqual(JSON.parse(read(brokenPng)), v2Card);

    // ccv3 载荷损坏时回退到有效的 chara，而不是判死整张卡
    const corruptCcv3 = Buffer.concat([
        Buffer.from('ccv3', 'latin1'),
        Buffer.from([0]),
        Buffer.from('!!not-base64-json!!', 'latin1'),
    ]);
    const mixedPng = buildPng([pngChunk('tEXt', corruptCcv3), pngChunk('tEXt', textData)]);
    assert.deepEqual(JSON.parse(read(mixedPng)), v2Card);

    // 没有任何角色数据 chunk：保持原错误语义
    assert.throws(() => read(buildPng([])), /No PNG metadata/);
});

test('discord batch publish orchestration caps fetch concurrency and isolates failures', async () => {
    const { runDiscordPublishBatch } = await import('../src/endpoints/aibar-community.js');

    const items = Array.from({ length: 7 }, (_, index) => ({ id: `card-${index}` }));
    let inFlightFetches = 0;
    let maxInFlightFetches = 0;
    let publishActive = 0;
    const publishOrder = [];

    const results = await runDiscordPublishBatch(items, {
        fetchConcurrency: 3,
        fetchItem: async (item, index) => {
            inFlightFetches += 1;
            maxInFlightFetches = Math.max(maxInFlightFetches, inFlightFetches);
            await new Promise(resolve => setTimeout(resolve, 12 - index));
            inFlightFetches -= 1;
            if (index === 2) throw new Error(`fetch failed for ${item.id}`);
            return { buffer: Buffer.from(item.id) };
        },
        publishItem: async (item, fetched, index) => {
            publishActive += 1;
            assert.equal(publishActive, 1, 'imports/publishes must be serialized');
            await new Promise(resolve => setTimeout(resolve, 2));
            publishActive -= 1;
            publishOrder.push(index);
            if (index === 4) throw new Error(`publish failed for ${item.id}`);
            return { status: 'published', workId: `work-${fetched.buffer.toString()}` };
        },
    });

    assert.equal(results.length, items.length);
    assert.ok(maxInFlightFetches <= 3, `fetch concurrency must stay <= 3, saw ${maxInFlightFetches}`);
    assert.equal(results[2].status, 'failed');
    assert.match(String(results[2].error?.message), /fetch failed/);
    assert.equal(results[4].status, 'failed');
    assert.match(String(results[4].error?.message), /publish failed/);
    for (const index of [0, 1, 3, 5, 6]) {
        assert.equal(results[index].status, 'published', `item ${index} should publish`);
        assert.equal(results[index].workId, `work-card-${index}`);
    }
    assert.equal(publishOrder.length, 6, 'failed fetch skips publish; failed publish still counts as attempted');
});

test('the discord batch publish route is admin-gated behind a per-user rate limiter', () => {
    const layer = findRouteLayer(communityRouter, '/works/publish-discord-batch', 'post');
    assert.ok(layer, 'batch route must exist');
    assert.ok(layer.route.stack.length >= 3, 'admin middleware + rate limiter + handler');
    assert.equal(layer.route.stack[1].handle.name, 'userRateLimit');
});

test('Discord batches share eight attachment slots through publication and serialize single publishes', async () => {
    const { createDiscordPublishQueue } = await import('../src/aibar-discord-publish-queue.js');
    const queue = createDiscordPublishQueue();
    let releaseFetch;
    let releasePublish;
    const fetchGate = new Promise(resolve => { releaseFetch = resolve; });
    const publishGate = new Promise(resolve => { releasePublish = resolve; });
    const fetched = [];
    let retained = 0;
    let peakRetained = 0;
    let activePublish = 0;
    let peakPublish = 0;
    const deps = {
        fetchItem: async item => {
            fetched.push(item);
            retained += 1;
            peakRetained = Math.max(peakRetained, retained);
            await fetchGate;
            if (item === 2) { retained -= 1; throw new Error('download failure'); }
            return item;
        },
        publishItem: async (item, result) => {
            activePublish += 1;
            peakPublish = Math.max(peakPublish, activePublish);
            await publishGate;
            activePublish -= 1;
            retained -= 1;
            assert.equal(item, result);
            if (item === 11) throw new Error('publish failure');
            return { status: 'published', workId: String(item) };
        },
    };
    const first = queue.run(Array.from({ length: 10 }, (_, i) => i), deps);
    const second = queue.run(Array.from({ length: 10 }, (_, i) => i + 10), deps);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fetched.length, 8, 'separate HTTP batches must share the download limit');
    releaseFetch();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fetched.length, 9, 'only the failed download frees a slot before publication');
    let singlePublished = false;
    const single = queue.publish(() => { assert.equal(activePublish, 0); singlePublished = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(singlePublished, false, 'single-item publish waits for the same commit queue');
    releasePublish();
    const batches = await Promise.all([first, second]);
    await single;
    const results = batches.flat();
    assert.equal(results.length, 20);
    assert.equal(peakRetained, 8);
    assert.equal(peakPublish, 1);
    assert.equal(retained, 0);
    assert.equal(singlePublished, true);
    for (let index = 0; index < results.length; index += 1) {
        assert.equal(results[index].status, [2, 11].includes(index) ? 'failed' : 'published');
        if (![2, 11].includes(index)) assert.equal(results[index].workId, String(index));
    }
});

test('Discord queue overload fails only the excess item and the queue remains usable', async () => {
    const { createDiscordPublishQueue } = await import('../src/aibar-discord-publish-queue.js');
    const queue = createDiscordPublishQueue({ fetchConcurrency: 1, maxPending: 1 });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const deps = { fetchItem: async item => { await gate; return item; }, publishItem: async () => ({ status: 'published' }) };
    const running = queue.run([1, 2, 3], deps);
    release();
    const results = await running;
    assert.deepEqual(results.map(result => result.status), ['published', 'published', 'failed']);
    assert.equal(results[2].error.status, 503);
    assert.equal((await queue.run([4], deps))[0].status, 'published');
});

test('invalid Discord concurrency settings cannot leave items unprocessed', async () => {
    const { createDiscordPublishQueue, normalizeDiscordFetchConcurrency } = await import('../src/aibar-discord-publish-queue.js');
    assert.equal(normalizeDiscordFetchConcurrency(1), 1);
    assert.equal(normalizeDiscordFetchConcurrency('16'), 16);
    for (const fetchConcurrency of [0, -1, NaN, Infinity, 1.5, 17, 'invalid']) {
        const queue = createDiscordPublishQueue({ fetchConcurrency });
        const results = await queue.run([1, 2], { fetchItem: async item => item, publishItem: async item => ({ status: 'published', item }) });
        assert.deepEqual(results.map(result => result.item), [1, 2]);
        assert.equal(normalizeDiscordFetchConcurrency(fetchConcurrency), 8);
    }
});

test('work tags aggregate published latest-version tags for the filter chips', async () => {
    const worksTags = getRouteHandler(communityRouter, '/works/tags');
    const all = await invokeRoute(worksTags, {});
    assert.equal(all.status, 200);
    assert.ok(Array.isArray(all.body.tags));
    for (const entry of all.body.tags) {
        assert.equal(typeof entry.tag, 'string');
        assert.ok(Number.isInteger(entry.count) && entry.count >= 1);
    }
    // 类型过滤只接受白名单值；非法类型按“全部”处理而不是报错
    const typed = await invokeRoute(worksTags, { type: 'character' });
    assert.equal(typed.status, 200);
    const bogus = await invokeRoute(worksTags, { type: 'DROP TABLE' });
    assert.equal(bogus.status, 200);
    assert.deepEqual(bogus.body.tags, all.body.tags);
});

const redeemPoints = getRouteHandler(modelsRouter, '/points/redeem');
const createCreditCodes = getRouteHandler(modelsRouter, '/admin/points/codes/create');
const getStory = getRouteHandler(aibarRouter, '/stories/get');
const deleteStory = getRouteHandler(aibarRouter, '/stories/delete');
const deleteImage = getRouteHandler(aibarRouter, '/images/delete');
const getImageFile = getGetRouteHandler(aibarRouter, '/images/file/:fileName');
const getAibarSettings = getRouteHandler(aibarRouter, '/settings/get');
const saveAibarSettings = getRouteHandler(aibarRouter, '/settings/save');

function insertCreditCode(id, code, amountMicros, { enabled = 1, expiresAt = null, redeemedBy = null } = {}) {
    getCommunityDb().prepare(`
        INSERT INTO credit_codes (
            id, code_hash, label, amount_micros, created_by, enabled, expires_at,
            redeemed_by, redeemed_at, created_at
        ) VALUES (?, ?, '', ?, 'admin', ?, ?, ?, ?, ?)
    `).run(
        id, hashInviteCode(code), amountMicros, enabled, expiresAt,
        redeemedBy, redeemedBy ? new Date().toISOString() : null, new Date().toISOString(),
    );
}

function deleteRedemptionRows(cardIds, handles) {
    const db = getCommunityDb();
    for (const cardId of cardIds) db.prepare('DELETE FROM credit_codes WHERE id = ?').run(cardId);
    for (const handle of handles) {
        db.prepare('DELETE FROM point_ledger WHERE user_handle = ?').run(handle);
        db.prepare('DELETE FROM point_accounts WHERE user_handle = ?').run(handle);
    }
}

test('concurrent credit code redemption pays the amount out exactly once', async (t) => {
    const cardId = 'redeem-race-card';
    const code = 'REDEEM-RACE-CODE';
    const amountMicros = 5_000_000;
    const handles = ['redeem-race-a', 'redeem-race-b'];
    insertCreditCode(cardId, code, amountMicros);
    t.after(() => deleteRedemptionRows([cardId], handles));

    const results = await Promise.all(handles.map(handle => invokeRoute(
        redeemPoints,
        { code },
        { handle, name: handle, admin: false },
    )));
    assert.deepEqual(results.map(result => result.status).sort(), [200, 400]);
    const loser = results.find(result => result.status === 400);
    assert.match(String(loser.body.error), /兑换码/, 'the loser must get an explicit redemption error');

    const db = getCommunityDb();
    const winnerIndex = results.findIndex(result => result.status === 200);
    assert.equal(
        db.prepare('SELECT redeemed_by FROM credit_codes WHERE id = ?').get(cardId).redeemed_by,
        handles[winnerIndex],
        'the card must record exactly the winning handle',
    );
    // 两个账户的余额总增量必须恰好等于卡面额一次；输家的事务整体回滚，不能拿到任何积分。
    assert.equal(db.prepare(`
        SELECT COALESCE(SUM(balance_micros), 0) AS total FROM point_accounts WHERE user_handle IN (?, ?)
    `).get(...handles).total, amountMicros);
    assert.equal(db.prepare(`
        SELECT COUNT(*) AS count FROM point_ledger WHERE reference_id = ?
    `).get(cardId).count, 1);
    assert.equal(results[winnerIndex].body.balance, amountMicros / 1_000_000);
});

test('credit code redemption rejects disabled, expired, and already redeemed cards', async (t) => {
    const handle = 'redeem-reject-user';
    const cases = [
        ['redeem-disabled-card', 'REDEEM-DISABLED', { enabled: 0 }],
        ['redeem-expired-card', 'REDEEM-EXPIRED', { expiresAt: '2000-01-01T00:00:00.000Z' }],
        ['redeem-used-card', 'REDEEM-USED', { redeemedBy: 'someone-else' }],
    ];
    for (const [id, code, options] of cases) insertCreditCode(id, code, 1_000_000, options);
    t.after(() => deleteRedemptionRows(cases.map(([id]) => id), [handle]));

    for (const [id, code] of cases) {
        const result = await invokeRoute(redeemPoints, { code }, { handle, name: 'Reject', admin: false });
        assert.equal(result.status, 400, id);
        assert.match(String(result.body.error), /兑换码/, id);
    }
    // 三次失败的兑换都不能给账户入账。
    assert.equal(getCommunityDb().prepare(
        'SELECT COALESCE(SUM(balance_micros), 0) AS total FROM point_accounts WHERE user_handle = ?',
    ).get(handle).total, 0);
});

test('credit code redemption refuses to overflow the safe integer balance', async (t) => {
    const handle = 'redeem-overflow-user';
    const cardId = 'redeem-overflow-card';
    const code = 'REDEEM-OVERFLOW';
    const startingBalance = Number.MAX_SAFE_INTEGER - 1_000_000;
    insertCreditCode(cardId, code, 2_000_000);
    const db = getCommunityDb();
    db.prepare(`
        INSERT OR REPLACE INTO point_accounts (user_handle, balance_micros, held_micros, updated_at)
        VALUES (?, ?, 0, ?)
    `).run(handle, startingBalance, new Date().toISOString());
    t.after(() => deleteRedemptionRows([cardId], [handle]));

    const result = await invokeRoute(redeemPoints, { code }, { handle, name: 'Overflow', admin: false });
    // Number.isSafeInteger 保护：超过安全整数上限的入账整体拒绝并回滚，卡片保持未兑换。
    assert.equal(result.status, 400);
    assert.match(String(result.body.error), /上限/);
    assert.equal(
        db.prepare('SELECT balance_micros FROM point_accounts WHERE user_handle = ?').get(handle).balance_micros,
        startingBalance,
    );
    assert.equal(db.prepare('SELECT redeemed_by FROM credit_codes WHERE id = ?').get(cardId).redeemed_by, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM point_ledger WHERE reference_id = ?').get(cardId).count, 0);
});

test('admin credit code creation clamps the count and rejects non-positive amounts', async (t) => {
    const db = getCommunityDb();
    const label = 'boundary-credit-codes';
    t.after(() => db.prepare('DELETE FROM credit_codes WHERE label = ?').run(label));

    // count 上限 100：请求 1000 张只会发出 100 张，防止一次性刷爆数据库。
    const clamped = await invokeRoute(createCreditCodes, { amount: 5, count: 1000, label });
    assert.equal(clamped.status, 201);
    assert.equal(clamped.body.cards.length, 100);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM credit_codes WHERE label = ?').get(label).count, 100);
    assert.ok(clamped.body.cards.every(card => /^POINTS(-[0-9A-F]{4}){3}$/.test(card.code)));

    const rejected = await invokeRoute(createCreditCodes, { amount: 0, count: 1, label });
    assert.equal(rejected.status, 400);
    assert.match(String(rejected.body.error), /大于 0/);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM credit_codes WHERE label = ?').get(label).count, 100);
});

test('story routes neutralize path traversal ids without touching files outside the stories directory', async (t) => {
    const storiesDirectory = path.join(userRoot, 'aibar', 'stories');
    const settingsBefore = fs.readFileSync(settingsPath, 'utf8');

    // stories/../../settings.json 恰好指向账号根目录的 settings.json，是最现实的越界目标。
    const read = await invokeRoute(getStory, { id: '../../settings' });
    assert.equal(read.status, 404);
    assert.ok(!String(read.body).includes('simple_ui_mods'), 'must not return the settings file content');
    assert.ok(!String(read.body).includes(testRoot), 'must not leak absolute paths');

    const removed = await invokeRoute(deleteStory, { id: '../../settings' });
    assert.equal(removed.status, 404);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), settingsBefore, 'settings.json must survive the delete attempt');

    const saved = await invokeRoute(saveStory, {
        story: { id: '../../escaped-story', title: 'Traversal Story', characterAvatar },
    });
    assert.equal(saved.status, 200);
    const savedPath = path.resolve(storiesDirectory, `${saved.body.id}.json`);
    t.after(() => fs.rmSync(savedPath, { force: true }));
    assert.ok(savedPath.startsWith(`${storiesDirectory}${path.sep}`), 'the sanitized id must stay inside the stories directory');
    assert.equal(fs.existsSync(savedPath), true);
    assert.equal(fs.existsSync(path.join(userRoot, 'escaped-story.json')), false);
    assert.equal(fs.existsSync(path.join(testRoot, 'escaped-story.json')), false);
});

test('image file routes reject traversal file names without serving or deleting outside files', async () => {
    const outside = await invokeRoute(getImageFile, {}, undefined, { params: { fileName: '../../settings.json' } });
    assert.equal(outside.status, 404);
    assert.equal(outside.body, null, 'no file path may reach sendFile');

    // '..' 会被 sanitize 成空串并触发显式拒绝。
    const invalid = await suppressExpectedErrors(() => invokeRoute(getImageFile, {}, undefined, { params: { fileName: '..' } }));
    assert.ok([400, 404].includes(invalid.status), String(invalid.status));
    assert.ok(!String(invalid.body).includes(testRoot), 'must not leak absolute paths');

    // 删除走 index.json 的 id 查找，越界 id 根本找不到条目。
    const removed = await invokeRoute(deleteImage, { id: '../../settings' });
    assert.equal(removed.status, 404);
    assert.equal(fs.existsSync(settingsPath), true);
});

test('community publication rejects traversal private source file names', async () => {
    const attempts = [
        { sourceType: 'character', sourceId: `../characters/${characterAvatar}`, title: 'Traversal Character Publish' },
        { sourceType: 'story', sourceId: '../../settings', title: 'Traversal Story Publish' },
    ];
    for (const attempt of attempts) {
        const result = await suppressExpectedErrors(() => invokeRoute(publishWork, attempt));
        // assertPrivateFile 要求 sanitize 后的文件名与原名一致，任何路径片段都会被拒绝。
        assert.equal(result.status, 400, attempt.sourceType);
        assert.ok(!String(result.body.error).includes(testRoot), attempt.sourceType);
        assert.equal(
            getCommunityDb().prepare('SELECT COUNT(*) AS count FROM works WHERE title = ?').get(attempt.title).count,
            0,
            attempt.sourceType,
        );
    }
});

test('community version assets refuse paths escaping the community root', async (t) => {
    const db = getCommunityDb();
    const workId = 'traversal-asset-work';
    const versionId = 'traversal-asset-version';
    const absoluteVersionId = 'traversal-asset-version-absolute';
    const now = new Date().toISOString();
    // 直接在数据库里伪造越界 asset_path，验证 resolveCommunityAsset 是数据被污染后的最后一道防线。
    // '../user/settings.json' 相对社区根目录（DATA_ROOT/_aibar）解析后正好落在真实存在的账号 settings.json 上。
    db.prepare(`
        INSERT INTO works (
            id, type, author_handle, author_name, title, summary,
            latest_version_id, status, published_at, updated_at
        ) VALUES (?, 'character', 'admin', 'Admin', 'Traversal Asset Work', '', ?, 'published', ?, ?)
    `).run(workId, versionId, now, now);
    const insertVersion = db.prepare(`
        INSERT INTO work_versions (id, work_id, version_number, title, payload_json, asset_path, cover_path, created_at)
        VALUES (?, ?, ?, 'Traversal Asset Work', '{}', ?, ?, ?)
    `);
    insertVersion.run(versionId, workId, 1, path.join('..', 'user', 'settings.json'), path.join('..', 'user', 'settings.json'), now);
    insertVersion.run(absoluteVersionId, workId, 2, settingsPath, settingsPath, now);
    t.after(() => db.prepare('DELETE FROM works WHERE id = ?').run(workId));

    for (const id of [versionId, absoluteVersionId]) {
        const result = await suppressExpectedErrors(() => invokeRoute(getWorkVersion, {}, undefined, {
            params: { versionId: id, kind: 'asset' },
        }));
        assert.equal(result.status, 404, id);
        assert.equal(result.body, null, 'sendFile must never receive the escaped path');
    }
});

test('the model list advertises supportedSources consistent with the shared source validator', async () => {
    const result = await invokeRoute(listModels, {});
    assert.equal(result.status, 200);
    const sources = result.body.supportedSources;
    assert.ok(Array.isArray(sources) && sources.length > 0, 'supportedSources must be a non-empty array');
    assert.ok(sources.includes('ai21'));
    // 清单与 isSupportedSharedModelSource 必须同源，防止前端下拉与后端校验漂移。
    for (const source of sources) {
        assert.equal(isSupportedSharedModelSource(source), true, source);
    }
    assert.equal(new Set(sources).size, sources.length, 'supportedSources must not contain duplicates');
    for (const blocked of ['azure_openai', 'vertexai', 'workers_ai', 'unknown-provider']) {
        assert.equal(sources.includes(blocked), false, blocked);
    }
});

test('validateDiscordAttachmentUrl accepts only canonical Discord CDN attachment URLs', () => {
    const valid = validateDiscordAttachmentUrl('https://cdn.discordapp.com/attachments/12345678901234567/76543210987654321/card.png');
    assert.equal(valid.hostname, 'cdn.discordapp.com');
    assert.equal(
        validateDiscordAttachmentUrl('https://media.discordapp.net/attachments/12345678901234567/76543210987654321/card.json').hostname,
        'media.discordapp.net',
    );

    const rejected = [
        // http 明文
        'http://cdn.discordapp.com/attachments/12345678901234567/76543210987654321/card.png',
        // 显式端口
        'https://cdn.discordapp.com:8443/attachments/12345678901234567/76543210987654321/card.png',
        // 带用户名密码（SSRF 混淆常用手法）
        'https://user:secret@cdn.discordapp.com/attachments/12345678901234567/76543210987654321/card.png',
        // 非白名单主机
        'https://cdn.evil.example/attachments/12345678901234567/76543210987654321/card.png',
        // 路径前缀不匹配
        'https://cdn.discordapp.com/files/12345678901234567/76543210987654321/card.png',
        // 不支持的扩展名
        'https://cdn.discordapp.com/attachments/12345678901234567/76543210987654321/card.exe',
        // '..' 会被 URL 规范化掉，规范化后的路径同样不匹配附件模式
        'https://cdn.discordapp.com/attachments/../76543210987654321/card.png',
    ];
    for (const url of rejected) {
        assert.throws(
            () => validateDiscordAttachmentUrl(url),
            error => error.status === 400 && /Only supported Discord CDN attachments/.test(error.message),
            url,
        );
    }
    assert.throws(
        () => validateDiscordAttachmentUrl('not-a-url'),
        error => error.status === 400 && /Invalid Discord attachment URL/.test(error.message),
    );
});

const settingsRouteProfile = { handle: 'settings-route-user', name: 'Settings Route User', admin: false };

test('native settings saves retain current AIBAR settings even with a stale or missing section', async (t) => {
    const root = path.join(testRoot, 'native-settings-root');
    fs.mkdirSync(root, { recursive: true });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const filePath = path.join(root, 'settings.json');
    const currentAibar = { simple_ui_personas: [{ id: 'new-persona' }] };
    fs.writeFileSync(filePath, JSON.stringify({ temperature: 0.5, aibar: currentAibar }));
    const saveNativeSettings = getRouteHandler(settingsRouter, '/save');
    for (const payload of [{ temperature: 0.8 }, { temperature: 0.8, aibar: { simple_ui_personas: [] } }]) {
        const saved = await invokeRoute(saveNativeSettings, payload, settingsRouteProfile, { userDirectories: { ...directories, root } });
        assert.equal(saved.status, 200);
        assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), { temperature: 0.8, aibar: currentAibar });
    }
});

test('AIBAR settings writes cannot replace a corrupt existing settings file with partial settings', async (t) => {
    const root = path.join(testRoot, 'corrupt-settings-root');
    fs.mkdirSync(root, { recursive: true });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    t.mock.method(console, 'error', () => {});
    const filePath = path.join(root, 'settings.json');
    for (const original of ['{"aibar": {"simple_ui_personas":', '[]', 'null']) {
        fs.writeFileSync(filePath, original);
        const saved = await invokeRoute(saveAibarSettings, { theme: 'new' }, settingsRouteProfile, { userDirectories: { ...directories, root } });
        assert.equal(saved.status, 409);
        assert.equal(fs.readFileSync(filePath, 'utf8'), original);
    }
});

function captureResponse() {
    const response = new EventEmitter();
    response.statusCode = 200;
    response.sent = [];
    response.status = function (code) { this.statusCode = code; return this; };
    response.write = function (chunk) { this.sent.push(chunk); return true; };
    response.end = function (chunk) {
        if (chunk != null && typeof chunk !== 'function') this.sent.push(chunk);
        this.emit('finish');
        this.emit('close');
        return this;
    };
    response.send = function (body) { return this.end(JSON.stringify(body)); };
    response.json = response.send;
    return response;
}

test('response capture preserves split UTF-8 and captures usage sent in end exactly once', () => {
    const response = captureResponse();
    let captured;
    let completed = 0;
    modelsModule.instrumentResponse(response, (capture) => { captured = capture; completed += 1; });
    const frame = Buffer.from('data: {"choices":[{"delta":{"content":"你好世界"}}]}\n\n');
    const boundary = frame.indexOf(Buffer.from('你')) + 1;
    response.write(frame.subarray(0, boundary));
    response.write(frame.subarray(boundary));
    response.end('data: {"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\ndata: [DONE]\n\n');
    assert.equal(completed, 1);
    assert.ok(captured.chunks.join('').includes('你好世界'));
    const summary = summarizeCapture(captured, 99);
    assert.equal(summary.inputTokens, 12);
    assert.equal(summary.outputTokens, 4);
    assert.equal(summary.usageReported, true);
});

test('response capture bounds retained UTF-8 bytes without truncating the response sent to the user', () => {
    const response = captureResponse();
    let captured;
    modelsModule.instrumentResponse(response, (capture) => { captured = capture; });
    const content = '你'.repeat(4 * 1024 * 1024);
    response.write(content);
    response.end();
    assert.ok(Buffer.byteLength(captured.chunks.join('')) <= 8 * 1024 * 1024);
    assert.equal(response.sent[0], content);
    assert.equal(summarizeCapture(captured, 1).truncated, true);
});

test('JSON responses are captured once and still use provider-reported usage', () => {
    const response = captureResponse();
    let captured;
    modelsModule.instrumentResponse(response, (capture) => { captured = capture; });
    response.json({ choices: [{ message: { content: '你好' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
    const summary = summarizeCapture(captured, 99);
    assert.equal(summary.inputTokens, 10);
    assert.equal(summary.outputTokens, 2);
    assert.equal(captured.chunks.join('').match(/你好/g).length, 1);
});

test('a failed settlement still releases the shared generation concurrency slot', async (t) => {
    t.mock.method(console, 'error', () => {});
    t.mock.method(console, 'warn', () => {});
    const handle = 'settlement-failure-user';
    const owner = { handle: 'settlement-failure-admin', name: 'Test Admin', admin: true, enabled: true };
    await storage.setItem(toKey(owner.handle), owner);
    const model = await invokeRoute(saveModel, { id: 'settlement-failure-model', name: 'test', source: 'cohere', model: 'test', inputPrice: 0, outputPrice: 0 }, owner);
    assert.equal(model.status, 200);
    const db = getCommunityDb();
    db.exec(`CREATE TRIGGER fail_test_settlement BEFORE UPDATE ON model_usage
        WHEN OLD.user_handle = 'settlement-failure-user'
        BEGIN SELECT RAISE(ABORT, 'test settlement failure'); END`);
    t.after(() => db.exec('DROP TRIGGER IF EXISTS fail_test_settlement'));
    for (let i = 0; i < 4; i++) {
        const response = captureResponse();
        await generateShared({
            body: { aibar_model_id: 'settlement-failure-model', messages: [{ role: 'user', content: 'test' }] },
            user: { profile: { handle, admin: false }, directories },
            socket: new EventEmitter(),
        }, response);
        // 无 API Key 的 Cohere 路径在本地返回 400，不访问外部模型。
        assert.equal(response.statusCode, 400, `request ${i + 1} must not be blocked by a leaked slot`);
    }
});

test('AIBAR settings get returns the aibar section for every settings.json shape', async (t) => {
    // 用独立的账号根目录，避免污染其他测试共享的 settings.json 夹具。
    const root = path.join(testRoot, 'settings-get-root');
    fs.mkdirSync(root, { recursive: true });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const userDirectories = { ...directories, root };
    const filePath = path.join(root, 'settings.json');

    const missing = await invokeRoute(getAibarSettings, {}, settingsRouteProfile, { userDirectories });
    assert.equal(missing.status, 200);
    assert.deepEqual(missing.body, { settings: {} }, 'a missing settings.json must read as empty');

    fs.writeFileSync(filePath, JSON.stringify({ foo: 1 }), 'utf8');
    assert.deepEqual(
        (await invokeRoute(getAibarSettings, {}, settingsRouteProfile, { userDirectories })).body,
        { settings: {} },
        'settings.json without an aibar key must read as empty',
    );

    fs.writeFileSync(filePath, JSON.stringify({ foo: 1, aibar: [1, 2] }), 'utf8');
    assert.deepEqual(
        (await invokeRoute(getAibarSettings, {}, settingsRouteProfile, { userDirectories })).body,
        { settings: {} },
        'a non-object aibar key must read as empty',
    );

    fs.writeFileSync(filePath, JSON.stringify({ foo: 1, aibar: { theme: 'dark' } }), 'utf8');
    assert.deepEqual(
        (await invokeRoute(getAibarSettings, {}, settingsRouteProfile, { userDirectories })).body,
        { settings: { theme: 'dark' } },
    );
});

test('AIBAR settings save shallow-merges the aibar key and leaves other top-level keys alone', async (t) => {
    const root = path.join(testRoot, 'settings-save-root');
    fs.mkdirSync(root, { recursive: true });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const userDirectories = { ...directories, root };
    const filePath = path.join(root, 'settings.json');
    fs.writeFileSync(filePath, JSON.stringify({ foo: 1, aibar: { keep: 'x', old: 1 } }), 'utf8');

    // triggerAutoSave 的 throttle 定时器由 --test-force-exit 兜底，不会拖住测试进程。
    const saved = await invokeRoute(saveAibarSettings, { old: 2, added: true }, settingsRouteProfile, { userDirectories });
    assert.equal(saved.status, 200);
    // 返回值必须就是合并后的 aibar 对象。
    assert.deepEqual(saved.body, { settings: { keep: 'x', old: 2, added: true } });
    const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal(onDisk.foo, 1, 'foreign top-level keys must survive the merge');
    assert.deepEqual(onDisk.aibar, { keep: 'x', old: 2, added: true });

    for (const body of [[1, 2], 'not-an-object', null]) {
        const invalid = await invokeRoute(saveAibarSettings, body, settingsRouteProfile, { userDirectories });
        assert.equal(invalid.status, 400, JSON.stringify(body));
    }
    assert.deepEqual(
        JSON.parse(fs.readFileSync(filePath, 'utf8')),
        { foo: 1, aibar: { keep: 'x', old: 2, added: true } },
        'invalid bodies must not modify the file',
    );
});

test('a fresh community database lands on user_version 5 and replays from 0 without data loss', () => {
    const databasePath = path.join(testRoot, 'user-version-cursor.sqlite');
    let db = createCommunityDatabase(databasePath);
    try {
        assert.equal(Number(db.pragma('user_version', { simple: true })), 5);
        db.prepare(`
            INSERT INTO invites (id, code_hash, label, created_by, max_uses, created_at)
            VALUES ('cursor-invite', 'cursor-hash', '', 'admin', 10, ?)
        `).run(new Date().toISOString());
        db.prepare(`
            INSERT INTO registration_requests (
                id, handle, name, password_hash, password_salt, invite_id, created_at
            ) VALUES ('cursor-registration', 'cursor-registration', 'Cursor', 'hash', 'salt', 'cursor-invite', ?)
        `).run(new Date().toISOString());
        db.prepare(`
            INSERT INTO works (
                id, type, author_handle, author_name, title, summary,
                latest_version_id, status, published_at, updated_at
            ) VALUES ('cursor-work', 'mod', 'admin', 'Admin', 'Cursor Work', '', NULL, 'published', ?, ?)
        `).run(new Date().toISOString(), new Date().toISOString());
        // 把游标拨回 0，模拟 user_version 机制引入之前的存量库。
        db.pragma('user_version = 0');
    } finally {
        db.close();
    }

    db = createCommunityDatabase(databasePath);
    try {
        // 迁移重放必须幂等：游标回到 5，数据一行不丢、状态不变。
        assert.equal(Number(db.pragma('user_version', { simple: true })), 5);
        assert.equal(
            db.prepare('SELECT status FROM registration_requests WHERE id = ?').get('cursor-registration').status,
            'pending',
        );
        assert.equal(db.prepare('SELECT title FROM works WHERE id = ?').get('cursor-work').title, 'Cursor Work');
        assert.equal(
            db.prepare('SELECT COUNT(*) AS count FROM registration_requests WHERE handle = ?').get('cursor-registration').count,
            1,
        );
    } finally {
        db.close();
    }
});

test('Discord attachment fetching supports proxy-aware Node response streams and validates redirects', async () => {
    const url = 'https://cdn.discordapp.com/attachments/1380075940285124724/1509963665225285652/card.png';
    const redirectBody = Readable.from(['redirect']);
    const cardBody = Readable.from([Buffer.from('test'), Buffer.from('-card')]);
    const responses = [
        { status: 302, headers: new Headers({ location: url }), body: redirectBody },
        { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png' }), body: cardBody },
    ];
    const fetched = await fetchDiscordAttachment(url, async () => responses.shift());
    assert.equal(fetched.buffer.toString(), 'test-card');
    assert.equal(fetched.contentType, 'image/png');
    assert.equal(redirectBody.destroyed, true);
    assert.equal(cardBody.destroyed, true);

    const externalBody = Readable.from(['redirect']);
    let requests = 0;
    await assert.rejects(fetchDiscordAttachment(url, async () => {
        requests += 1;
        return { status: 302, headers: new Headers({ location: 'http://127.0.0.1/private' }), body: externalBody };
    }), /Only supported Discord/);
    assert.equal(requests, 1);
    assert.equal(externalBody.destroyed, true);
});

test('oversized or failed Discord downloads close Node streams', async () => {
    const url = 'https://cdn.discordapp.com/attachments/1380075940285124724/1509963665225285652/card.png';
    const oversized = Readable.from(['unused']);
    await assert.rejects(fetchDiscordAttachment(url, async () => ({
        status: 200, ok: true, headers: new Headers({ 'content-length': String(64 * 1024 * 1024 + 1) }), body: oversized,
    })), /64 MB limit/);
    assert.equal(oversized.destroyed, true);
    const failed = Readable.from(['error']);
    await assert.rejects(fetchDiscordAttachment(url, async () => ({
        status: 403, ok: false, headers: new Headers(), body: failed,
    })), /HTTP 403/);
    assert.equal(failed.destroyed, true);
});

test('AIBAR character summaries stay small, preserve full runtime reads and invalidate cached edits', async () => {
    const { write } = await import('../src/character-card-parser.js');
    const root = fs.mkdtempSync(path.join(testRoot, 'summaries-'));
    const userDirectories = { ...directories, characters: path.join(root, 'characters'), chats: path.join(root, 'chats') };
    fs.mkdirSync(userDirectories.characters);
    fs.mkdirSync(userDirectories.chats);
    const png = fs.readFileSync(path.resolve('default/content/default_Seraphina.png'));
    const card = {
        spec: 'chara_card_v2', spec_version: '2.0',
        data: {
            name: 'Summary fixture', description: '简介'.repeat(10000), personality: '', scenario: '',
            first_mes: '完整开场白', mes_example: '', tags: ['冒险'],
            extensions: { fav: false, tavern_helper: { scripts: ['<script>fixture</script>'.repeat(10000)] } },
        },
    };
    const filename = path.join(userDirectories.characters, 'summary.png');
    fs.writeFileSync(filename, write(png, JSON.stringify(card)));
    const list = () => invokeRoute(getRouteHandler(charactersRouter, '/all'), { format: 'aibar-summary' }, undefined, { userDirectories });
    const first = await list();
    assert.equal(first.status, 200);
    assert.equal(first.body.length, 1);
    assert.ok(JSON.stringify(first.body).length < 2000);
    assert.equal(first.body[0].description.length, 600);
    assert.equal(first.body[0].shallow, true);
    assert.equal(first.body[0].json_data, undefined);
    assert.equal(first.body[0].data, undefined);
    assert.deepEqual(first.body[0].tags, ['冒险']);

    const full = await invokeRoute(getRouteHandler(charactersRouter, '/get'), { avatar_url: 'summary.png', format: 'aibar' }, undefined, { userDirectories });
    assert.equal(full.body.data.first_mes, card.data.first_mes);
    assert.deepEqual(full.body.data.extensions.tavern_helper, card.data.extensions.tavern_helper);
    assert.equal(full.body.content_hash, first.body[0].content_hash);
    assert.equal(first.body[0].browse_summary, '');
    assert.equal(full.body.browse_summary, '');
    // A completed introduction must appear even on an existing list-cache hit,
    // and survive the list -> full-card transition without touching runtime data.
    const introDirectory = path.join(getCommunityRoot(), 'character-intros-v1');
    fs.mkdirSync(introDirectory, { recursive: true });
    const introduction = '在雾海港口寻找失踪的船长，与同伴追查古老航线背后的秘密。';
    fs.writeFileSync(path.join(introDirectory, `${first.body[0].content_hash}.json`), JSON.stringify({ hash: first.body[0].content_hash, summary: introduction }));
    assert.equal((await list()).body[0].browse_summary, introduction);
    const withIntro = await invokeRoute(getRouteHandler(charactersRouter, '/get'), { avatar_url: 'summary.png', format: 'aibar' }, undefined, { userDirectories });
    assert.equal(withIntro.body.browse_summary, introduction);
    assert.equal(withIntro.body.data.description, card.data.description);
    const legacy = await invokeRoute(getRouteHandler(charactersRouter, '/all'), {}, undefined, { userDirectories });
    assert.equal(legacy.body[0].data.description, card.data.description);

    // Chat activity must remain fresh even while the card summary is cached.
    fs.mkdirSync(path.join(userDirectories.chats, 'summary'));
    fs.writeFileSync(path.join(userDirectories.chats, 'summary', 'chat.jsonl'), '{}\n');
    const cached = await list();
    assert.equal(cached.body[0].chat_size, 3);
    assert.ok(cached.body[0].date_last_chat > 0);
    assert.equal(cached.body[0].content_hash, first.body[0].content_hash);

    card.data.description = '更新后的简介';
    fs.writeFileSync(filename, write(png, JSON.stringify(card)));
    const edited = await list();
    assert.equal(edited.body[0].description, '更新后的简介');
    assert.notEqual(edited.body[0].content_hash, first.body[0].content_hash);
    assert.equal(edited.body[0].browse_summary, '');

    // Same filenames in a different account cannot share cached data.
    const other = { ...userDirectories, characters: path.join(root, 'other') };
    fs.mkdirSync(other.characters);
    card.data.description = '另一个账号';
    fs.writeFileSync(path.join(other.characters, 'summary.png'), write(png, JSON.stringify(card)));
    const isolated = await invokeRoute(getRouteHandler(charactersRouter, '/all'), { format: 'aibar-summary' }, undefined, { userDirectories: other });
    assert.equal(isolated.body[0].description, '另一个账号');
    assert.equal(isolated.body[0].browse_summary, '');
});

test('character introductions use bounded story material and require verifiable evidence', async () => {
    const { characterIntroMaterial, validateCharacterIntro } = await import('../src/aibar-character-intros.js');
    const background = '雾海港口的船长突然失踪，年轻的领航员决定追查古老航线。';
    const card = { data: {
        name: '雾海', first_mes: '<style>secret-style</style><script>secret-script</script><p>欢迎来到雾海港口</p>',
        extensions: { secretScript: 'must-not-send' },
        character_book: { entries: [
            ...Array.from({ length: 20 }, () => ({ comment: '变量', content: '模型规则'.repeat(10000) })),
            { comment: '世界背景', content: background },
            { comment: '废弃背景', content: 'disabled-secret', enabled: false },
        ] },
    } };
    const material = characterIntroMaterial(card);
    assert.equal(material.opening, '欢迎来到雾海港口');
    assert.equal(material.world[0].text, background);
    const source = JSON.stringify(material);
    assert.ok(source.length < 27000);
    for (const forbidden of ['secret-script', 'secret-style', 'must-not-send', 'disabled-secret']) assert.equal(source.includes(forbidden), false);
    const summary = '雾海港口的船长突然失踪，你将跟随年轻的领航员追查古老航线，寻找事件的真相。';
    assert.equal(validateCharacterIntro(JSON.stringify({ summary, evidence: [background] }), material).summary, summary);
    assert.throws(() => validateCharacterIntro(JSON.stringify({ summary, evidence: ['另一张卡片才有的背景故事'] }), material));
    assert.throws(() => validateCharacterIntro(JSON.stringify({ summary, evidence: [] }), material));
    assert.throws(() => validateCharacterIntro(JSON.stringify({ summary: '<script>display</script>', evidence: [background] }), material));
    assert.throws(() => validateCharacterIntro('{}', material));
    assert.equal(characterIntroMaterial({ data: { first_mes: '<p>故事开场</p><script>truncated-script' } }).opening, '故事开场');
    assert.equal(validateCharacterIntro('{"summary":"","evidence":[]}', material).summary, '');
});

test('character introduction queue coalesces copies, bounds concurrency, persists and backs off failures', async () => {
    const { CharacterIntroCache } = await import('../src/aibar-character-intros.js');
    const { characterContentHash } = await import('../src/aibar-character-summary.js');
    const directory = fs.mkdtempSync(path.join(testRoot, 'intro-queue-'));
    const background = '雾海港口的船长突然失踪，年轻的领航员决定追查古老航线。';
    const card = { data: { name: '同名故事', scenario: background } };
    const other = { data: { ...card.data, first_mes: '另一版本的开场' } };
    const stale = { data: { ...card.data, first_mes: '排队时的旧版本' } };
    let calls = 0;
    let active = 0;
    let maximum = 0;
    const generate = async () => {
        calls++;
        maximum = Math.max(maximum, ++active);
        await new Promise(resolve => setTimeout(resolve, 10));
        active--;
        return JSON.stringify({ summary: background, evidence: [background] });
    };
    const cache = new CharacterIntroCache({ directory: () => directory, generate, concurrency: 1 });
    const hash = characterContentHash(card);
    assert.equal(cache.get(hash, async () => card), '');
    cache.get(hash, async () => card);
    cache.get(characterContentHash(other), async () => other);
    cache.get(characterContentHash(stale), async () => other);
    await cache.idle();
    assert.equal(calls, 2);
    assert.equal(maximum, 1);
    assert.equal(cache.get(hash), background);
    assert.equal(cache.read(characterContentHash(stale)), null);
    const restarted = new CharacterIntroCache({ directory: () => directory, generate });
    assert.equal(restarted.get(hash), background);
    const bad = { data: { name: '失败的故事' } };
    const failing = new CharacterIntroCache({ directory: () => directory, generate: async () => { calls++; throw new Error('provider unavailable'); } });
    const failedHash = characterContentHash(bad);
    failing.get(failedHash, async () => bad);
    await failing.idle();
    failing.get(failedHash, async () => bad);
    await failing.idle();
    assert.equal(calls, 3);
    assert.ok(failing.read(failedHash).retryAt > Date.now());
    assert.equal(failing.get('../invalid', () => bad), '');
});

test('character identity ignores filename, chat and favorite but preserves different scripts, versions and tags', async () => {
    const { characterContentHash } = await import('../src/aibar-character-summary.js');
    const card = { spec: 'chara_card_v2', spec_version: '2.0', avatar: 'a.png', data: { name: '同名角色', tags: ['冒险'], extensions: { fav: false, script: 'v1' } } };
    const copy = { ...card, avatar: 'b.png', chat: 'new chat', data: { extensions: { script: 'v1', fav: true }, tags: ['冒险'], name: '同名角色' } };
    assert.equal(characterContentHash(card), characterContentHash(copy));
    for (const data of [
        { ...card.data, extensions: { ...card.data.extensions, script: 'v2' } },
        { ...card.data, character_version: '2' },
        { ...card.data, tags: ['修改标签'] },
        { ...card.data, first_mes: '修改开场白' },
    ]) {
        assert.notEqual(characterContentHash(card), characterContentHash({ ...card, data }));
    }
    assert.equal(characterContentHash({ name: 'Invalid' }), undefined);
});

test('AIBAR covers are sharp, metadata-free, cached, and isolated per account', async () => {
    const { ensureCharacterCover } = await import('../src/aibar-character-covers.js');
    const { publicRouter } = await import('../src/endpoints/thumbnails.js');
    const { write } = await import('../src/character-card-parser.js');
    const root = fs.mkdtempSync(path.join(testRoot, 'cover-fixture-'));
    const userDirectories = { ...directories, characters: path.join(root, 'characters'), thumbnailsAvatar: path.join(root, 'thumbnails') };
    fs.mkdirSync(userDirectories.characters);
    const source = path.join(userDirectories.characters, 'cover.png');
    const png = fs.readFileSync(path.resolve('default/content/default_Seraphina.png'));
    const card = { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Cover fixture', description: 'card-only-data'.repeat(100000) } };
    fs.writeFileSync(source, write(png, JSON.stringify(card)));
    const [first, same] = await Promise.all([
        ensureCharacterCover(userDirectories, 'cover.png'),
        ensureCharacterCover(userDirectories, 'cover.png'),
    ]);
    assert.equal(first, same);
    const buffer = fs.readFileSync(first);
    const dimensions = sizeOf(buffer);
    assert.deepEqual({ width: dimensions.width, height: dimensions.height }, { width: 512, height: 512 });
    assert.equal(dimensions.type, 'webp');
    assert.ok(buffer.length < 200000);
    assert.equal(buffer.includes(Buffer.from('card-only-data')), false);
    assert.equal(buffer.includes(Buffer.from('chara')), false);
    assert.deepEqual(fs.readFileSync(source), write(png, JSON.stringify(card)));
    const cachedTime = fs.statSync(first).mtimeMs;
    assert.equal(await ensureCharacterCover(userDirectories, 'cover.png'), first);
    assert.equal(fs.statSync(first).mtimeMs, cachedTime);

    const handler = getGetRouteHandler(publicRouter, '/');
    const query = { type: 'avatar', file: 'cover.png', size: 'cover' };
    const served = await invokeRoute(handler, {}, undefined, { userDirectories, query });
    assert.equal(served.body, first);
    assert.equal(served.headers['content-type'], 'image/webp');
    assert.equal(served.headers['cache-control'], 'private, no-cache');
    assert.equal(served.headers.vary, 'Cookie');
    const traversal = await invokeRoute(handler, {}, undefined, { userDirectories, query: { ...query, file: '../cover.png' } });
    assert.equal(traversal.status, 403);

    // A replaced image cannot reuse the old cached pixels.
    fs.writeFileSync(source, png);
    const edited = await ensureCharacterCover(userDirectories, 'cover.png');
    assert.notEqual(edited, first);
    const other = { ...userDirectories, characters: path.join(root, 'other-characters'), thumbnailsAvatar: path.join(root, 'other-thumbnails') };
    fs.mkdirSync(other.characters);
    const absent = await invokeRoute(handler, {}, undefined, { userDirectories: other, query });
    assert.equal(absent.status, 404);
    fs.writeFileSync(path.join(other.characters, 'cover.png'), png);
    assert.notEqual(await ensureCharacterCover(other, 'cover.png'), edited);
    fs.unlinkSync(source);
    const deleted = await invokeRoute(handler, {}, undefined, { userDirectories, query });
    assert.equal(deleted.status, 404);
    fs.writeFileSync(source, 'invalid image');
    const corrupt = await invokeRoute(handler, {}, undefined, { userDirectories, query });
    assert.equal(corrupt.status, 500);
    assert.equal(corrupt.body, null);

    // Versioned cover requests enable private long-lived browser caching while unversioned stays no-cache.
    fs.writeFileSync(source, png);
    await ensureCharacterCover(userDirectories, 'cover.png');
    const versioned = await invokeRoute(handler, {}, undefined, {
        userDirectories,
        query: { ...query, v: '2026-12-08' },
    });
    assert.equal(versioned.headers['cache-control'], 'private, max-age=86400, stale-while-revalidate=604800');
});

test('public bootstrap combines CSRF token, registration policy, and active user in one GET roundtrip', async () => {
    const bootstrapHandler = getGetRouteHandler(publicModule.router, '/bootstrap');
    const makeRes = () => {
        const headers = {};
        let body = null;
        let status = 200;
        return {
            get headers() { return headers; },
            get body() { return body; },
            get statusCode() { return status; },
            setHeader(name, value) { headers[name.toLowerCase()] = value; },
            status(code) { status = code; return this; },
            sendStatus(code) { status = code; return this; },
            json(payload) { body = payload; return this; },
        };
    };

    const anonRes = makeRes();
    await bootstrapHandler({ generateCsrfToken: () => 'csrf-anon' }, anonRes);
    assert.equal(anonRes.headers['cache-control'], 'no-store');
    assert.deepEqual(anonRes.body, {
        token: 'csrf-anon',
        registrationEnabled: true,
        user: null,
    });

    const authRes = makeRes();
    await bootstrapHandler(
        {
            generateCsrfToken: () => 'csrf-auth',
            user: {
                profile: {
                    handle: 'player-one',
                    name: 'Player One',
                    admin: false,
                    created: 123456,
                    password: 'secret-hash-must-not-leak',
                },
            },
        },
        authRes,
    );
    assert.equal(authRes.body.token, 'csrf-auth');
    assert.equal(authRes.body.registrationEnabled, true);
    assert.equal(authRes.body.user.handle, 'player-one');
    assert.equal(authRes.body.user.name, 'Player One');
    assert.equal(authRes.body.user.admin, false);
    assert.equal(authRes.body.user.password, true);
    assert.equal(typeof authRes.body.user.avatar, 'string');
    assert.equal(authRes.body.user.created, 123456);
});

test('passwordChangeGuard blocks cross-account password modification and empty/oversized passwords for non-admins', async () => {
    const { passwordChangeGuard } = await import('../src/aibar-guards.js');
    const runGuard = (profile, body, method = 'POST') => {
        let nextCalls = 0;
        let status = 200;
        let payload = null;
        passwordChangeGuard(
            { method, user: { profile }, body },
            {
                status(code) { status = code; return this; },
                json(value) { payload = value; return this; },
            },
            () => { nextCalls += 1; },
        );
        return { nextCalls, status, payload };
    };

    const blocked = runGuard({ handle: 'alice', admin: false }, { handle: 'bob', newPassword: 'valid-password-123' });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.nextCalls, 0);

    const emptyBlocked = runGuard({ handle: 'alice', admin: false }, { handle: 'alice', newPassword: '' });
    assert.equal(emptyBlocked.status, 400);
    assert.equal(emptyBlocked.nextCalls, 0);

    const selfChange = runGuard({ handle: 'alice', admin: false }, { handle: 'alice', newPassword: 'valid-password-123' });
    assert.equal(selfChange.nextCalls, 1);

    const adminChange = runGuard({ handle: 'root-admin', admin: true }, { handle: 'bob', newPassword: '' });
    assert.equal(adminChange.nextCalls, 1);
});

test('summarizeCapture accounts for reasoning text, Claude cache tokens, and Gemini thought tokens', () => {
    const reasoningFallback = summarizeCapture({
        body: {
            choices: [{
                message: {
                    content: 'abcd',
                    reasoning_content: '0123456789abcdef',
                },
            }],
        },
        chunks: [],
        statusCode: 200,
    }, 10);
    assert.equal(reasoningFallback.hasContent, true);
    assert.equal(reasoningFallback.outputTokens, 5);

    const claudeStreamUsage = summarizeCapture({
        body: null,
        chunks: [
            Buffer.from([
                'data: {"type":"message_start","message":{"usage":{"input_tokens":20,"cache_creation_input_tokens":30,"cache_read_input_tokens":50,"output_tokens":1}}}',
                '',
                'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hmm"}}',
                '',
                'data: {"type":"message_delta","usage":{"output_tokens":42}}',
                '',
            ].join('\n')),
        ],
        statusCode: 200,
    }, 5);
    assert.equal(claudeStreamUsage.usageReported, true);
    assert.equal(claudeStreamUsage.inputTokens, 100);
    assert.equal(claudeStreamUsage.outputTokens, 42);
    assert.equal(claudeStreamUsage.hasContent, true);

    const geminiThoughts = summarizeCapture({
        body: {
            choices: [{ message: { content: 'answer' } }],
            usageMetadata: {
                promptTokenCount: 12,
                candidatesTokenCount: 8,
                thoughtsTokenCount: 25,
            },
        },
        chunks: [],
        statusCode: 200,
    }, 5);
    assert.equal(geminiThoughts.inputTokens, 12);
    assert.equal(geminiThoughts.outputTokens, 33);
});

test('characterContentHash ignores AIBAR import provenance timestamps while keeping card content strict', async () => {
    const { characterContentHash } = await import('../src/aibar-character-summary.js');
    const first = {
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: {
            name: '导入角色',
            first_mes: '你好',
            extensions: {
                fav: false,
                aibar: { discord: { cardId: '1', importedAt: '2026-08-01T00:00:00.000Z' } },
                tavern_helper: { scripts: [{ name: 's1' }] },
            },
        },
    };
    const second = {
        ...first,
        data: {
            ...first.data,
            extensions: {
                fav: true,
                aibar: { discord: { cardId: '1', importedAt: '2026-12-08T08:00:00.000Z' } },
                tavern_helper: { scripts: [{ name: 's1' }] },
            },
        },
    };
    assert.equal(characterContentHash(first), characterContentHash(second));
});

test('community launches reuse an existing private copy for the same work version and recopy when deleted or upgraded', async () => {
    const profile = { handle: 'reuse-tester', name: 'Reuse Tester', admin: false };
    const testerRoot = path.join(testRoot, 'reuse-tester');
    const testerDirs = {
        root: testerRoot,
        characters: path.join(testerRoot, 'characters'),
        chats: path.join(testerRoot, 'chats'),
        thumbnailsAvatar: path.join(testerRoot, 'thumbnails', 'avatar'),
        worlds: path.join(testerRoot, 'worlds'),
    };
    for (const dir of [
        testerDirs.root,
        testerDirs.characters,
        testerDirs.chats,
        testerDirs.thumbnailsAvatar,
        testerDirs.worlds,
        path.join(testerRoot, 'aibar', 'stories'),
    ]) {
        fs.mkdirSync(dir, { recursive: true });
    }

    // 1. Character work reuse + deletion recovery + new version copy
    const publishedChar = await invokeRoute(publishWork, {
        sourceType: 'character',
        sourceId: characterAvatar,
        title: 'Reusable Community Character',
    });
    assert.equal(publishedChar.status, 201);

    const firstChar = await invokeRoute(launchWork, { id: publishedChar.body.id }, profile, { userDirectories: testerDirs });
    assert.equal(firstChar.status, 201);
    assert.equal(firstChar.body.reused, false);
    const pngsAfterFirst = fs.readdirSync(testerDirs.characters).filter(name => name.endsWith('.png'));

    const secondChar = await invokeRoute(launchWork, { id: publishedChar.body.id }, profile, { userDirectories: testerDirs });
    assert.equal(secondChar.status, 201);
    assert.equal(secondChar.body.reused, true);
    assert.equal(secondChar.body.avatar, firstChar.body.avatar);
    assert.notEqual(secondChar.body.launchId, firstChar.body.launchId);
    assert.deepEqual(
        fs.readdirSync(testerDirs.characters).filter(name => name.endsWith('.png')),
        pngsAfterFirst,
    );

    // Deleting the private copy triggers a clean fresh copy on the next launch.
    fs.unlinkSync(path.join(testerDirs.characters, firstChar.body.avatar));
    const recoveredChar = await invokeRoute(launchWork, { id: publishedChar.body.id }, profile, { userDirectories: testerDirs });
    assert.equal(recoveredChar.status, 201);
    assert.equal(recoveredChar.body.reused, false);
    assert.equal(fs.existsSync(path.join(testerDirs.characters, recoveredChar.body.avatar)), true);

    // Publishing an upgraded v2 card produces a new private copy instead of reusing v1.
    const { read: readPngCard, write: writePngCard } = await import('../src/character-card-parser.js');
    const rawV1Png = fs.readFileSync(path.join(directories.characters, characterAvatar));
    const upgradedCardObj = JSON.parse(readPngCard(rawV1Png));
    upgradedCardObj.data = { ...upgradedCardObj.data, character_version: '2.0-upgraded' };
    const upgradedSourceAvatar = 'story-character-v2-upgraded.png';
    fs.writeFileSync(
        path.join(directories.characters, upgradedSourceAvatar),
        writePngCard(rawV1Png, JSON.stringify(upgradedCardObj)),
    );
    const publishedCharV2 = await invokeRoute(publishWork, {
        sourceType: 'character',
        sourceId: upgradedSourceAvatar,
        workId: publishedChar.body.id,
        title: 'Reusable Community Character',
        versionNote: 'v2 update',
    });
    assert.equal(publishedCharV2.status, 200);
    const v2Char = await invokeRoute(launchWork, { id: publishedChar.body.id }, profile, { userDirectories: testerDirs });
    assert.equal(v2Char.status, 201);
    assert.equal(v2Char.body.reused, false);
    assert.notEqual(v2Char.body.avatar, recoveredChar.body.avatar);

    // 2. Story work reuse avoids duplicating both the story JSON and its bound character PNG.
    const publishedStory = await invokeRoute(publishWork, {
        sourceType: 'story',
        sourceId: 'valid-mod-story',
        title: 'Reusable Community Story',
    });
    assert.equal(publishedStory.status, 201);

    const firstStory = await invokeRoute(launchWork, { id: publishedStory.body.id }, profile, { userDirectories: testerDirs });
    assert.equal(firstStory.status, 201);
    assert.equal(firstStory.body.reused, false);
    const storiesDir = path.join(testerRoot, 'aibar', 'stories');
    const storyFilesAfterFirst = fs.readdirSync(storiesDir).sort();
    const charFilesAfterFirst = fs.readdirSync(testerDirs.characters).sort();

    const secondStory = await invokeRoute(launchWork, { id: publishedStory.body.id }, profile, { userDirectories: testerDirs });
    assert.equal(secondStory.status, 201);
    assert.equal(secondStory.body.reused, true);
    assert.equal(secondStory.body.avatar, firstStory.body.avatar);
    assert.equal(secondStory.body.story.id, firstStory.body.story.id);
    assert.deepEqual(fs.readdirSync(storiesDir).sort(), storyFilesAfterFirst);
    assert.deepEqual(fs.readdirSync(testerDirs.characters).sort(), charFilesAfterFirst);
});

test('aibar character summary list persists tiny summaries into SQLite and coalesces concurrent scans', async () => {
    const allCharacters = getRouteHandler(charactersRouter, '/all');
    const summaryRoot = path.join(testRoot, 'summary-persist');
    const summaryDirs = {
        root: summaryRoot,
        characters: path.join(summaryRoot, 'characters'),
        chats: path.join(summaryRoot, 'chats'),
    };
    fs.mkdirSync(summaryDirs.characters, { recursive: true });
    fs.mkdirSync(summaryDirs.chats, { recursive: true });
    fs.copyFileSync(
        path.resolve('default/content/default_Seraphina.png'),
        path.join(summaryDirs.characters, 'persist-test.png'),
    );

    const [first, second] = await Promise.all([
        invokeRoute(allCharacters, { format: 'aibar-summary' }, undefined, { userDirectories: summaryDirs }),
        invokeRoute(allCharacters, { format: 'aibar-summary' }, undefined, { userDirectories: summaryDirs }),
    ]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(first.body.length, 1);
    assert.equal(second.body.length, 1);
    assert.equal(first.body[0].avatar, 'persist-test.png');

    const cachedRows = getCommunityDb()
        .prepare('SELECT cache_key, summary_json FROM character_summary_cache WHERE cache_key LIKE ?')
        .all(`%${path.join(summaryDirs.characters, 'persist-test.png')}%`);
    assert.equal(cachedRows.length, 1);
    const persisted = JSON.parse(cachedRows[0].summary_json);
    assert.equal(persisted.avatar, 'persist-test.png');
    assert.equal(persisted.shallow, true);
    assert.match(persisted.content_hash, /^[a-f0-9]{64}$/);
});

test('aibar PNG chunk stripper and cover generator handle >1.5 MiB ComfyUI tEXt chunks without WASM panic', async () => {
    const zlib = await import('node:zlib');
    const { readPixelOnlyPngFromFile } = await import('../src/aibar-png-chunks.js');
    const { parse: parseCharacterCard } = await import('../src/character-card-parser.js');
    const { ensureCharacterCover } = await import('../src/aibar-character-covers.js');

    function makePngTextChunk(keyword, text) {
        const typeBuf = Buffer.from('tEXt', 'ascii');
        const dataBuf = Buffer.concat([
            Buffer.from(keyword, 'latin1'),
            Buffer.from([0]),
            Buffer.from(text, 'latin1'),
        ]);
        const lenBuf = Buffer.allocUnsafe(4);
        lenBuf.writeUInt32BE(dataBuf.length, 0);
        const crcBuf = Buffer.allocUnsafe(4);
        crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, dataBuf])) >>> 0, 0);
        return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
    }

    // Strip any existing tEXt chunks from default_Seraphina.png and splice a 1.6 MB ComfyUI workflow + chara chunk before IDAT.
    const baseBuffer = fs.readFileSync(path.resolve('default/content/default_Seraphina.png'));
    const keptParts = [baseBuffer.subarray(0, 8)];
    let inserted = false;
    let offset = 8;
    while (offset + 8 <= baseBuffer.length) {
        const len = baseBuffer.readUInt32BE(offset);
        const type = baseBuffer.toString('ascii', offset + 4, offset + 8);
        const end = offset + 12 + len;
        if (type === 'IDAT' && !inserted) {
            inserted = true;
            keptParts.push(makePngTextChunk('workflow', JSON.stringify({ nodes: 'x'.repeat(1_600_000) })));
            const charaPayload = Buffer.from(JSON.stringify({
                spec: 'chara_card_v2',
                spec_version: '2.0',
                data: {
                    name: 'ComfyUI Heavy Card',
                    description: 'Survived giant tEXt metadata',
                    first_mes: '欢迎来到仙途。',
                },
            }), 'utf8').toString('base64');
            keptParts.push(makePngTextChunk('chara', charaPayload));
        }
        if (type !== 'tEXt') {
            keptParts.push(baseBuffer.subarray(offset, end));
        }
        offset = end;
    }

    const poisonedPath = path.join(testRoot, 'comfy-heavy-card.png');
    fs.writeFileSync(poisonedPath, Buffer.concat(keptParts));

    const pixelOnly = await readPixelOnlyPngFromFile(poisonedPath);
    assert.ok(pixelOnly);
    assert.ok(pixelOnly.length < fs.statSync(poisonedPath).size - 1_500_000);

    const parsedJson = await parseCharacterCard(poisonedPath, 'png');
    assert.ok(parsedJson);
    assert.equal(JSON.parse(parsedJson).data.name, 'ComfyUI Heavy Card');

    const coverResult = await ensureCharacterCover(
        { root: testRoot, characters: testRoot, thumbnailsAvatar: path.join(testRoot, 'comfy-thumbs') },
        'comfy-heavy-card.png',
        'cover',
    );
    const coverPath = coverResult?.path || coverResult;
    assert.ok(coverPath && fs.existsSync(coverPath));
    assert.equal(sizeOf(fs.readFileSync(coverPath)).type, 'webp');
});

test('recent chats endpoint does not hang on trailing blank lines and caches summaries by stat', async () => {
    const { router: chatsRouter } = await import('../src/endpoints/chats.js');
    const recentHandler = getRouteHandler(chatsRouter, '/recent');
    const chatTestRoot = path.join(testRoot, 'recent-chats-trailing-newline');
    const chatDirs = {
        root: chatTestRoot,
        characters: path.join(chatTestRoot, 'characters'),
        chats: path.join(chatTestRoot, 'chats'),
    };
    fs.mkdirSync(chatDirs.characters, { recursive: true });
    fs.mkdirSync(path.join(chatDirs.chats, 'Seraphina'), { recursive: true });
    fs.copyFileSync(
        path.resolve('default/content/default_Seraphina.png'),
        path.join(chatDirs.characters, 'Seraphina.png'),
    );

    const chatFile = path.join(chatDirs.chats, 'Seraphina', '2026-12-08@10h00m00s.jsonl');
    const longReply = '星辰大海'.repeat(200);
    fs.writeFileSync(chatFile, [
        JSON.stringify({ user_name: '旅人', character_name: 'Seraphina', chat_metadata: { aibar: { storyId: 's1' }, giant_unused: 'z'.repeat(5000) } }),
        JSON.stringify({ name: 'Seraphina', is_user: false, mes: '你好，旅人。', send_date: '2026-12-08T10:00:00Z' }),
        JSON.stringify({ name: '旅人', is_user: true, mes: '今晚风很大。', send_date: '2026-12-08T10:01:00Z' }),
        JSON.stringify({ name: 'Seraphina', is_user: false, mes: longReply, send_date: '2026-12-08T10:02:00Z' }),
        '',
        '',
    ].join('\n'), 'utf8');

    const res = await invokeRoute(recentHandler, { max: 5, metadata: true }, undefined, { userDirectories: chatDirs });
    assert.equal(res.status, 200);
    assert.equal(Array.isArray(res.body), true);
    assert.equal(res.body.length, 1);
    assert.equal(res.body[0].chat_items, 3);
    assert.equal(res.body[0].chat_metadata.aibar.storyId, 's1');
    assert.equal(res.body[0].chat_metadata.giant_unused, undefined);
    assert.ok(res.body[0].mes.length <= 401);
});

test('createCommunityDatabase recovers orphaned reserved holds on boot', () => {
    const bootDbPath = path.join(testRoot, 'boot-recovery.sqlite');
    const firstBoot = createCommunityDatabase(bootDbPath);
    const now = new Date().toISOString();
    firstBoot.prepare(`
        INSERT INTO point_accounts (user_handle, balance_micros, held_micros, updated_at)
        VALUES ('crash-user', 1000000, 400000, ?)
    `).run(now);
    firstBoot.prepare(`
        INSERT INTO model_usage (id, user_handle, model_id, reserved_micros, charged_micros, status, detail_json, created_at)
        VALUES ('orphan-res-1', 'crash-user', 'm1', 400000, 0, 'reserved', '{}', ?)
    `).run(now);
    firstBoot.close();

    const restartedDb = createCommunityDatabase(bootDbPath);
    const account = restartedDb.prepare('SELECT balance_micros, held_micros FROM point_accounts WHERE user_handle = ?').get('crash-user');
    const usage = restartedDb.prepare('SELECT status, detail_json FROM model_usage WHERE id = ?').get('orphan-res-1');
    restartedDb.close();

    assert.equal(account.balance_micros, 1000000);
    assert.equal(account.held_micros, 0);
    assert.equal(usage.status, 'failed');
    assert.equal(JSON.parse(usage.detail_json).reason, 'server_restart_recovery');
});

test('community works/get includes character preview fields and myLaunchedCopy tracking, and withUserLock serializes per user', async () => {
    const { withUserLock } = await import('../src/aibar-user-locks.js');
    const order = [];
    await Promise.all([
        withUserLock('alice', async () => {
            order.push('alice-1-start');
            await new Promise(resolve => setTimeout(resolve, 20));
            order.push('alice-1-end');
        }),
        withUserLock('alice', async () => {
            order.push('alice-2-start');
            order.push('alice-2-end');
        }),
    ]);
    assert.deepEqual(order, ['alice-1-start', 'alice-1-end', 'alice-2-start', 'alice-2-end']);

    const publishWork = getRouteHandler(communityRouter, '/works/publish');
    const getWork = getRouteHandler(communityRouter, '/works/get');
    const launchWork = getRouteHandler(communityRouter, '/works/launch');

    fs.copyFileSync(
        path.resolve('default/content/default_Seraphina.png'),
        path.join(directories.characters, 'preview-check-card.png'),
    );
    const published = await invokeRoute(publishWork, {
        sourceType: 'character',
        sourceId: 'preview-check-card.png',
        title: 'Preview Check Character',
    });
    assert.equal(published.status, 201);

    const playerRoot = path.join(testRoot, 'preview-player');
    const playerDirs = {
        root: playerRoot,
        characters: path.join(playerRoot, 'characters'),
        chats: path.join(playerRoot, 'chats'),
        thumbnailsAvatar: path.join(playerRoot, 'thumbnails', 'avatar'),
        worlds: path.join(playerRoot, 'worlds'),
    };
    for (const dir of Object.values(playerDirs)) fs.mkdirSync(dir, { recursive: true });
    const playerProfile = { handle: 'preview-player', name: 'Preview Player', admin: false };

    const beforeLaunch = await invokeRoute(getWork, { id: published.body.id }, playerProfile, { userDirectories: playerDirs });
    assert.equal(beforeLaunch.status, 200);
    assert.ok(beforeLaunch.body.preview);
    assert.equal(typeof beforeLaunch.body.preview.openingGreeting, 'string');
    assert.ok(beforeLaunch.body.preview.openingGreeting.length > 0);
    assert.equal(beforeLaunch.body.myLaunchedCopy, undefined);

    const launched = await invokeRoute(launchWork, { id: published.body.id }, playerProfile, { userDirectories: playerDirs });
    assert.equal(launched.status, 201);

    const afterLaunch = await invokeRoute(getWork, { id: published.body.id }, playerProfile, { userDirectories: playerDirs });
    assert.equal(afterLaunch.status, 200);
    assert.ok(afterLaunch.body.myLaunchedCopy);
    assert.equal(afterLaunch.body.myLaunchedCopy.avatar, launched.body.avatar);
});

test('worker_threads cover pool cancels disconnected HTTP waiters without poisoning negative cache and v2 SQLite summaries serve instantaneously', async () => {
    const { ensureCharacterCover } = await import('../src/aibar-character-covers.js');
    const poolRoot = fs.mkdtempSync(path.join(testRoot, 'worker-pool-abort-'));
    const poolDirs = {
        root: poolRoot,
        characters: path.join(poolRoot, 'characters'),
        chats: path.join(poolRoot, 'chats'),
        thumbnailsAvatar: path.join(poolRoot, 'thumbnails'),
    };
    fs.mkdirSync(poolDirs.characters, { recursive: true });
    fs.mkdirSync(poolDirs.chats, { recursive: true });
    const basePng = fs.readFileSync(path.resolve('default/content/default_Seraphina.png'));
    for (let i = 0; i < 6; i++) {
        fs.writeFileSync(path.join(poolDirs.characters, `card-${i}.png`), basePng);
    }

    const abortedController = new AbortController();
    const jobs = Array.from({ length: 5 }, (_, i) => ensureCharacterCover(poolDirs, `card-${i}.png`));
    const tailAbortJob = ensureCharacterCover(poolDirs, 'card-5.png', abortedController.signal);
    abortedController.abort();

    await assert.rejects(tailAbortJob, (err) => err?.name === 'AbortError' && err?.status === 499);
    const completed = await Promise.all(jobs);
    for (const coverFile of completed) {
        assert.ok(fs.existsSync(coverFile));
        assert.equal(sizeOf(fs.readFileSync(coverFile)).type, 'webp');
    }

    // Subsequent fresh request for the previously aborted card-5.png must succeed (not poisoned in negative cache).
    const recovered = await ensureCharacterCover(poolDirs, 'card-5.png');
    assert.ok(fs.existsSync(recovered));
    assert.equal(sizeOf(fs.readFileSync(recovered)).type, 'webp');

    // Verify v2 -> v3 instant compatibility fallback in /api/characters/all
    const allCharacters = getRouteHandler(charactersRouter, '/all');
    const compatCard = path.join(poolDirs.characters, 'v2-cached.png');
    fs.writeFileSync(compatCard, basePng);
    const st = fs.statSync(compatCard);
    const v2Key = JSON.stringify([compatCard, st.size, st.mtimeMs, st.ctimeMs, 2]);
    getCommunityDb()
        .prepare('INSERT OR REPLACE INTO character_summary_cache (cache_key, summary_json, updated_at) VALUES (?, ?, ?)')
        .run(v2Key, JSON.stringify({
            shallow: true,
            content_hash: 'a'.repeat(64),
            name: 'Instant V2 Compat Hero',
            avatar: 'v2-cached.png',
            fav: false,
            tags: ['fast'],
        }), Date.now());

    const listRes = await invokeRoute(allCharacters, { format: 'aibar-summary' }, undefined, { userDirectories: poolDirs });
    assert.equal(listRes.status, 200);
    const hit = listRes.body.find(item => item.avatar === 'v2-cached.png');
    assert.ok(hit);
    assert.equal(hit.name, 'Instant V2 Compat Hero');
});

test('script-bundles/install atomically installs 4-in-1 interactive script bundle for regular users, deduplicates/versions fengyue works while preserving playable private copies, and isolates batch errors', async () => {
    const installBundle = getRouteHandler(communityRouter, '/script-bundles/install');
    const installBatch = getRouteHandler(communityRouter, '/script-bundles/install-batch');
    const launchWork = getRouteHandler(communityRouter, '/works/launch');

    const authorRoot = fs.mkdtempSync(path.join(testRoot, 'script-bundle-author-'));
    const authorDirs = {
        root: authorRoot,
        characters: path.join(authorRoot, 'characters'),
        chats: path.join(authorRoot, 'chats'),
        thumbnailsAvatar: path.join(authorRoot, 'thumbnails', 'avatar'),
        worlds: path.join(authorRoot, 'worlds'),
    };
    for (const dir of Object.values(authorDirs)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(authorRoot, 'settings.json'), JSON.stringify({ aibar: { simple_ui_mods: [] } }), 'utf8');

    const normalUser = { handle: 'bundle-member', name: 'Bundle Member', admin: false };
    const secondUser = { handle: 'bundle-member-2', name: 'Bundle Member 2', admin: false };

    const sampleBundle = {
        hostCharacter: {
            mode: 'create',
            name: '亚朵小故事-剧情主持人',
            description: '担任主持人和共同编剧，区分普通行动、【导演】与【修订】。',
            tags: ['互动剧本', '主持人'],
        },
        world: {
            name: '亚朵｜大厅与人物',
            entries: [
                {
                    comment: '全局｜亚朵大厅',
                    content: '大厅公开浏览，两个初始联系人为林绵绵、李梦琪。',
                    constant: true,
                    disable: false,
                    key: [],
                },
                {
                    comment: '人物｜林绵绵',
                    content: '19岁，大一汉语言文学专业。资料加载不代表已经登场。',
                    constant: false,
                    disable: false,
                    key: ['林绵绵', '绵绵'],
                },
            ],
        },
        mods: [
            {
                name: '亚朵｜场景摘要',
                description: '每轮正文后输出四栏摘要',
                position: 'system_append',
                content: '每次回复末尾输出【场景摘要】：时间／地点、在场、已确认、待办。',
            },
            {
                name: '亚朵｜人物与文风',
                description: '区分多角色说话口吻',
                position: 'system_append',
                content: '林绵绵慢热，李梦琪直接，避免套用同一种腔调。',
            },
        ],
        story: {
            title: '亚朵｜双人互动大厅',
            summary: '从两张联系人卡开始的互动剧本。',
            tags: ['校园日常', '多角色', '导演模式'],
            scenario: '初始位置是亚朵大厅，两位联系人均未联系。',
            openingUserMessage: '',
            openingAssistantMessage: '## 亚朵 · 双人互动大厅\n\n<details open><summary>大厅 · 两位联系人</summary><p>林绵绵 / 李梦琪</p></details>',
            systemAppend: '普通输入推进动作；【导演】【修订】作为创作指令处理。',
        },
    };

    // 1. 普通用户存入私人库：四件套完整落盘，MOD 默认全局关闭 (enabled: false)
    const privateInstall = await invokeRoute(
        installBundle,
        { ...sampleBundle, publishToCommunity: false },
        normalUser,
        { userDirectories: authorDirs },
    );
    assert.equal(privateInstall.status, 201);
    assert.equal(privateInstall.body.status, 'installed');
    assert.equal(privateInstall.body.characterAvatar, '亚朵小故事-剧情主持人.png');
    assert.equal(privateInstall.body.worldName, '亚朵｜大厅与人物');
    assert.equal(privateInstall.body.modIds.length, 2);
    assert.ok(fs.existsSync(path.join(authorDirs.characters, '亚朵小故事-剧情主持人.png')));
    assert.ok(fs.existsSync(path.join(authorDirs.worlds, '亚朵｜大厅与人物.json')));
    assert.ok(fs.existsSync(path.join(authorRoot, 'aibar', 'stories', `${privateInstall.body.storyId}.json`)));
    const savedSettings = JSON.parse(fs.readFileSync(path.join(authorRoot, 'settings.json'), 'utf8'));
    assert.equal(savedSettings.aibar.simple_ui_mods.length, 2);
    assert.equal(savedSettings.aibar.simple_ui_mods.every(mod => mod.enabled === false), true);

    // 2. 普通用户直接打包发布到公共社区：剥离外部 URL 敏感查询参数，另一名普通用户搬运同指纹卡片时既命中公共去重又获得私人可玩副本
    const externalSource = {
        provider: 'fengyue',
        appId: '1ad4e5fd-7d79-4dd4-a3f3-d9581110c81a',
        sourceUrl: 'https://aifuck.cc/zh/explore/apps?ranking=daily_rank&display=simple&token=should_not_persist#frag',
        title: '亚朵｜双人互动大厅',
        ranking: 'daily_rank',
    };
    const publicV1 = await invokeRoute(
        installBundle,
        { ...sampleBundle, publishToCommunity: true, externalSource },
        normalUser,
        { userDirectories: authorDirs },
    );
    assert.equal(publicV1.status, 201);
    assert.equal(publicV1.body.status, 'published');
    assert.ok(publicV1.body.workId);
    assert.equal(publicV1.body.work.versionNumber, 1);
    assert.equal(publicV1.body.work.authorHandle, 'bundle-member');

    const v1SnapshotRow = getCommunityDb()
        .prepare('SELECT payload_json FROM work_versions WHERE work_id = ? AND version_number = 1')
        .get(publicV1.body.workId);
    const v1Snapshot = JSON.parse(v1SnapshotRow.payload_json);
    assert.equal(v1Snapshot.externalSource.sourceUrl, 'https://aifuck.cc/zh/explore/apps?ranking=daily_rank&display=simple');

    // 第二位普通用户搬运相同内容并勾选自动上架：公共社区命中指纹去重，同时该用户私人库仍生成可试玩的四件套副本
    const secondRoot = fs.mkdtempSync(path.join(testRoot, 'script-bundle-second-'));
    const secondDirs = {
        root: secondRoot,
        characters: path.join(secondRoot, 'characters'),
        chats: path.join(secondRoot, 'chats'),
        thumbnailsAvatar: path.join(secondRoot, 'thumbnails', 'avatar'),
        worlds: path.join(secondRoot, 'worlds'),
    };
    for (const dir of Object.values(secondDirs)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(secondRoot, 'settings.json'), JSON.stringify({ aibar: { simple_ui_mods: [] } }), 'utf8');

    const duplicateRes = await invokeRoute(
        installBundle,
        { ...sampleBundle, publishToCommunity: true, externalSource },
        secondUser,
        { userDirectories: secondDirs },
    );
    assert.equal(duplicateRes.status, 200);
    assert.equal(duplicateRes.body.status, 'duplicate');
    assert.equal(duplicateRes.body.workId, publicV1.body.workId);
    assert.ok(duplicateRes.body.storyId);
    assert.ok(fs.existsSync(path.join(secondRoot, 'aibar', 'stories', `${duplicateRes.body.storyId}.json`)));
    assert.ok(fs.existsSync(path.join(secondDirs.characters, '亚朵小故事-剧情主持人.png')));

    // 同一位普通用户对同一 appId 更新开场后再次提交：在原作品上演进为 v2
    const publicV2 = await invokeRoute(
        installBundle,
        {
            ...sampleBundle,
            publishToCommunity: true,
            externalSource,
            story: {
                ...sampleBundle.story,
                openingAssistantMessage: `${sampleBundle.story.openingAssistantMessage}\n\n<details><summary>新增活动</summary><p>周末读书会</p></details>`,
            },
        },
        normalUser,
        { userDirectories: authorDirs },
    );
    assert.equal(publicV2.status, 201);
    assert.equal(publicV2.body.workId, publicV1.body.workId);
    assert.equal(publicV2.body.work.versionNumber, 2);

    // 其他玩家从公共社区一键开局：完整还原主持卡 + 世界书 + 2 个 MOD + 故事卡
    const playerRoot = fs.mkdtempSync(path.join(testRoot, 'script-bundle-player-'));
    const playerDirs = {
        root: playerRoot,
        characters: path.join(playerRoot, 'characters'),
        chats: path.join(playerRoot, 'chats'),
        thumbnailsAvatar: path.join(playerRoot, 'thumbnails', 'avatar'),
        worlds: path.join(playerRoot, 'worlds'),
    };
    for (const dir of Object.values(playerDirs)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(playerRoot, 'settings.json'), JSON.stringify({}), 'utf8');
    const launched = await invokeRoute(
        launchWork,
        { id: publicV1.body.workId },
        { handle: 'bundle-player', name: 'Bundle Player', admin: false },
        { userDirectories: playerDirs },
    );
    assert.equal(launched.status, 201);
    assert.ok(launched.body.story.world);
    assert.equal(launched.body.story.modIds.length, 2);

    // 4. 普通用户批量安装：单项失败隔离
    const batchRes = await invokeRoute(
        installBatch,
        {
            items: [
                { story: { title: '' } },
                {
                    ...sampleBundle,
                    publishToCommunity: false,
                    world: null,
                    story: { ...sampleBundle.story, title: '轻量单故事卡版剧本' },
                },
            ],
        },
        normalUser,
        { userDirectories: authorDirs },
    );
    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.body.results.length, 2);
    assert.equal(batchRes.body.results[0].status, 'failed');
    assert.equal(batchRes.body.results[1].status, 'installed');
    assert.equal(batchRes.body.results[1].worldName, '');
});

test('fetchAndParseFengyueSource extracts single card SSR + cover, parses daily_rank list cards, honors anti-bot/login gates without bypass, and rejects non-allowlisted hosts', async () => {
    const { fetchAndParseFengyueSource } = await import('../src/endpoints/aibar-script-bundles.js');
    const tinyPng = fs.readFileSync(path.resolve('default/content/default_Seraphina.png'));

    const mockFetch = async (url) => {
        const u = String(url);
        if (u.includes('/cover.png')) {
            return {
                status: 200,
                headers: new Map([['content-type', 'image/png']]),
                body: Readable.from([tinyPng]),
            };
        }
        if (u.includes('explore/apps?ranking=daily_rank')) {
            const listHtml = `<!doctype html><html><head><title>日榜 - AI 风月</title></head><body>
                <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
                    props: {
                        pageProps: {
                            apps: [
                                {
                                    id: '1ad4e5fd-7d79-4dd4-a3f3-d9581110c81a',
                                    title: '亚朵｜双人互动大厅',
                                    description: '两位常驻联系人的都市互动大厅',
                                    tags: ['现代都市', '多角色'],
                                    authorName: '亚朵作者',
                                    cover: 'https://cdn.example.com/cover.png',
                                },
                                {
                                    id: '2bd4e5fd-7d79-4dd4-a3f3-d9581110c81b',
                                    title: '夜港委托事务所',
                                    description: '多角色悬疑调查与邀约',
                                    tags: ['悬疑'],
                                },
                            ],
                        },
                    },
                })}</script>
            </body></html>`;
            return {
                status: 200,
                headers: new Map([['content-type', 'text/html']]),
                body: Readable.from([Buffer.from(listHtml, 'utf8')]),
            };
        }
        if (u.includes('1ad4e5fd-7d79-4dd4-a3f3-d9581110c81a')) {
            const singleHtml = `<!doctype html><html><head>
                <meta property="og:title" content="亚朵｜双人互动大厅 - AI 风月" />
                <meta property="og:description" content="与林绵绵和李梦琪自由私聊邀约的互动大厅" />
                <meta property="og:image" content="https://cdn.example.com/cover.png" />
            </head><body><main>
                <h1>亚朵｜双人互动大厅</h1>
                <p>林绵绵（19岁，汉语言文学）与李梦琪（20岁，舞蹈专业）。包含大厅、消息、定制、预约、更新、我的六个入口。</p>
            </main></body></html>`;
            return {
                status: 200,
                headers: new Map([['content-type', 'text/html']]),
                body: Readable.from([Buffer.from(singleHtml, 'utf8')]),
            };
        }
        if (u.includes('gated-card')) {
            return {
                status: 403,
                headers: new Map([['cf-mitigated', 'challenge']]),
                body: Readable.from([Buffer.from('<html><head><title>Just a moment...</title></head></html>', 'utf8')]),
            };
        }
        return { status: 404, headers: new Map(), body: Readable.from([]) };
    };

    // 1. 非白名单域名拒绝防 SSRF
    await assert.rejects(
        () => fetchAndParseFengyueSource('https://127.0.0.1/internal', { fetchImpl: mockFetch }),
        /仅支持 AI 风月/,
    );

    // 2. 日榜链接自动提取候选卡片列表
    const listRes = await fetchAndParseFengyueSource(
        'https://aifuck.cc/zh/explore/apps?ranking=daily_rank&display=simple&secret=dropme',
        { fetchImpl: mockFetch },
    );
    assert.equal(listRes.status, 'ok');
    assert.equal(listRes.kind, 'list');
    assert.equal(listRes.items.length, 2);
    assert.equal(listRes.items[0].appId, '1ad4e5fd-7d79-4dd4-a3f3-d9581110c81a');
    assert.equal(listRes.items[0].title, '亚朵｜双人互动大厅');

    // 3. 单卡链接自动提取标题、正文与封面 base64
    const singleRes = await fetchAndParseFengyueSource(
        'https://aifuck.cc/zh/explore/apps/1ad4e5fd-7d79-4dd4-a3f3-d9581110c81a',
        { fetchImpl: mockFetch },
    );
    assert.equal(singleRes.status, 'ok');
    assert.equal(singleRes.kind, 'single');
    assert.equal(singleRes.title, '亚朵｜双人互动大厅');
    assert.match(singleRes.coverDataUrl, /^data:image\/png;base64,/);
    assert.match(singleRes.rawNotes, /林绵绵/);

    // 4. 登录态或站点防护页面诚实返回 requires_paste，不尝试绕过
    const gatedRes = await fetchAndParseFengyueSource(
        'https://aigirlfriend.baby/zh/explore/installed/gated-card',
        { fetchImpl: mockFetch },
    );
    assert.equal(gatedRes.status, 'requires_paste');
});

test('/api/characters/all supports explicit shallow mode regardless of config.yaml, bounds oversized creator_notes, and degrades oversized full lists without 500 RangeError overflow', async () => {
    const { write } = await import('../src/character-card-parser.js');
    const allCharacters = getRouteHandler(charactersRouter, '/all');
    const getCharacter = getRouteHandler(charactersRouter, '/get');
    const root = fs.mkdtempSync(path.join(testRoot, 'shallow-overflow-'));
    const userDirs = {
        ...directories,
        characters: path.join(root, 'characters'),
        chats: path.join(root, 'chats'),
    };
    fs.mkdirSync(userDirs.characters, { recursive: true });
    fs.mkdirSync(userDirs.chats, { recursive: true });

    const png = fs.readFileSync(path.resolve('default/content/default_Seraphina.png'));
    const hugeNotes = '注'.repeat(40000);
    const makeCard = (name, extraText) => ({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name,
            description: `完整角色设定-${extraText}`,
            personality: '冷静',
            scenario: '测试场景',
            first_mes: '你好，欢迎进入兼容运行时。',
            mes_example: '',
            creator_notes: hugeNotes,
            tags: ['兼容运行时', 'MVU'],
            character_book: {
                name: `${name}-book`,
                entries: [{ keys: ['线索'], content: '隐藏世界书条目'.repeat(200), enabled: true, insertion_order: 100 }],
            },
            extensions: {
                fav: true,
                world: '',
                tavern_helper: { scripts: ['<script>console.log("heavy")</script>'.repeat(500)] },
            },
        },
    });

    fs.writeFileSync(
        path.join(userDirs.characters, 'alpha.png'),
        write(png, JSON.stringify(makeCard('Alpha Runtime', 'A'.repeat(8000)))),
    );
    fs.writeFileSync(
        path.join(userDirs.characters, 'beta.png'),
        write(png, JSON.stringify(makeCard('Beta Runtime', 'B'.repeat(8000)))),
    );

    // 1. Explicit { shallow: true } works even when performance.lazyLoadCharacters is false in config.yaml
    const shallowRes = await invokeRoute(allCharacters, { shallow: true }, undefined, { userDirectories: userDirs });
    assert.equal(shallowRes.status, 200);
    assert.equal(shallowRes.body.length, 2);
    for (const item of shallowRes.body) {
        assert.equal(item.shallow, true);
        assert.equal(item.json_data, undefined);
        assert.equal(item.description, undefined);
        assert.equal(item.data.description, undefined);
        assert.equal(item.data.extensions.tavern_helper, undefined);
        assert.equal(item.data.creator_notes.length, 32768);
    }

    // Full single-card read via /api/characters/get preserves untruncated creator_notes, character_book, and extensions
    const fullAlpha = await invokeRoute(getCharacter, { avatar_url: 'alpha.png' }, undefined, { userDirectories: userDirs });
    assert.equal(fullAlpha.status, 200);
    assert.equal(fullAlpha.body.shallow, undefined);
    assert.equal(fullAlpha.body.data.creator_notes.length, 40000);
    assert.equal(fullAlpha.body.data.character_book.entries.length, 1);
    assert.ok(fullAlpha.body.data.extensions.tavern_helper);

    // Chat activity updates remain fresh on shallowCharacterCache hits
    fs.mkdirSync(path.join(userDirs.chats, 'alpha'), { recursive: true });
    fs.writeFileSync(path.join(userDirs.chats, 'alpha', 'main.jsonl'), '{"mes":"hi"}\n');
    const cachedShallow = await invokeRoute(allCharacters, { shallow: true }, undefined, { userDirectories: userDirs });
    const alphaCached = cachedShallow.body.find(item => item.avatar === 'alpha.png');
    assert.ok(alphaCached.chat_size > 0);
    assert.ok(alphaCached.date_last_chat > 0);

    // 2. Legacy {} call exceeding full-list character budget automatically degrades to shallow: true instead of crashing V8
    const autoDegraded = await invokeRoute(
        allCharacters,
        {},
        undefined,
        { userDirectories: userDirs, requestExtras: { aibarMaxFullListChars: 5000 } },
    );
    assert.equal(autoDegraded.status, 200);
    assert.equal(autoDegraded.body.length, 2);
    assert.equal(autoDegraded.body.every(item => item.shallow === true && item.json_data === undefined), true);

    // 3. Even if Express JSON.stringify throws RangeError('Invalid string length') during send(), route recovers with shallow fallback
    let sendCalls = 0;
    let recoveredPayload = null;
    let statusCode = 200;
    await allCharacters(
        {
            body: {},
            user: { profile: { handle: 'admin', name: 'Admin', admin: true }, directories: userDirs },
        },
        {
            status(code) {
                statusCode = code;
                return this;
            },
            send(payload) {
                sendCalls += 1;
                if (sendCalls === 1) {
                    throw new RangeError('Invalid string length');
                }
                recoveredPayload = payload;
                return this;
            },
        },
    );
    assert.equal(statusCode, 200);
    assert.equal(sendCalls, 2);
    assert.equal(Array.isArray(recoveredPayload), true);
    assert.equal(recoveredPayload.length, 2);
    assert.equal(recoveredPayload.every(item => item.shallow === true), true);
});

test('extensionsGuard permits authenticated GET /api/extensions/discover for ordinary users and blocks mutation subroutes', async (context) => {
    const { default: express } = await import('express');
    const { extensionsGuard } = await import('../src/aibar-guards.js');

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        const role = req.headers['x-role'];
        if (role === 'user') {
            req.user = { profile: { handle: 'member', admin: false } };
        } else if (role === 'admin') {
            req.user = { profile: { handle: 'admin', admin: true } };
        }
        next();
    });
    app.use('/api/extensions', extensionsGuard);
    app.get('/api/extensions/discover', (_req, res) => res.status(200).json([{ type: 'system', name: 'regex' }]));
    app.post('/api/extensions/install', (_req, res) => res.status(200).json({ installed: true }));
    app.post('/api/extensions/delete', (_req, res) => res.status(200).json({ deleted: true }));
    app.post('/api/extensions/update', (_req, res) => res.status(200).json({ updated: true }));

    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    context.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const base = `http://127.0.0.1:${server.address().port}`;

    // Ordinary authenticated user: GET /discover (and trailing slash) -> 200
    for (const suffix of ['/discover', '/discover/']) {
        const res = await fetch(`${base}/api/extensions${suffix}`, { headers: { 'x-role': 'user' } });
        assert.equal(res.status, 200);
        const json = await res.json();
        assert.equal(json[0].name, 'regex');
    }

    // Unauthenticated GET /discover -> 403
    const anonDiscover = await fetch(`${base}/api/extensions/discover`);
    assert.equal(anonDiscover.status, 403);

    // Ordinary user POST /install, POST /delete, POST /update -> 403
    for (const sub of ['/install', '/delete', '/update']) {
        const blocked = await fetch(`${base}/api/extensions${sub}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-role': 'user' },
            body: '{}',
        });
        assert.equal(blocked.status, 403, sub);
        const body = await blocked.json();
        assert.equal(body.error, '当前页面请使用 AIBAR 管理员提供的模型服务');
    }

    // Administrator POST /install & POST /delete -> 200
    for (const sub of ['/install', '/delete']) {
        const allowed = await fetch(`${base}/api/extensions${sub}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-role': 'admin' },
            body: '{}',
        });
        assert.equal(allowed.status, 200, sub);
    }
});

test('single-card multi-session aggregation and zero-data-loss card deduplication merge chats, stories, and launch_events', async () => {
    const { write } = await import('../src/character-card-parser.js');
    const sessionsHandler = getRouteHandler(aibarRouter, '/characters/sessions');
    const dedupHandler = getRouteHandler(aibarRouter, '/characters/deduplicate');
    const listUserStories = getRouteHandler(aibarRouter, '/stories/list');
    const storageSummaryHandler = getGetRouteHandler(aibarRouter, '/storage/summary');

    const root = fs.mkdtempSync(path.join(testRoot, 'dedup-sessions-'));
    const userDirs = {
        root,
        characters: path.join(root, 'characters'),
        chats: path.join(root, 'chats'),
        thumbnailsAvatar: path.join(root, 'thumbnails', 'avatar'),
        worlds: path.join(root, 'worlds'),
    };
    for (const dir of [
        userDirs.root,
        userDirs.characters,
        userDirs.chats,
        userDirs.thumbnailsAvatar,
        userDirs.worlds,
        path.join(root, 'aibar', 'stories'),
        path.join(root, 'aibar', 'images'),
    ]) {
        fs.mkdirSync(dir, { recursive: true });
    }
    const profile = { handle: 'dedup-user', name: 'Dedup User', admin: false };
    const basePng = fs.readFileSync(path.resolve('default/content/default_Seraphina.png'));

    const makeHeroine = (fav = false) => ({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        fav,
        data: {
            name: 'Heroine',
            description: 'Unified multi-session heroine',
            personality: 'calm',
            scenario: 'harbor',
            first_mes: 'Welcome back!',
            mes_example: '',
            tags: ['adventure'],
            extensions: { fav },
        },
    });
    const otherCard = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name: 'Other',
            description: 'Different character',
            personality: '',
            scenario: '',
            first_mes: 'Hello',
            mes_example: '',
            tags: [],
            extensions: { fav: false },
        },
    };

    // Write 3 copies of Heroine (clean filename 'Heroine.png', suffixed 'Heroine-2.png', hash-tagged 'Heroine [1a2b3c4d].png') + 1 unrelated card
    fs.writeFileSync(path.join(userDirs.characters, 'Heroine-2.png'), write(basePng, JSON.stringify(makeHeroine(false))));
    fs.writeFileSync(path.join(userDirs.characters, 'Heroine [1a2b3c4d].png'), write(basePng, JSON.stringify(makeHeroine(false))));
    fs.writeFileSync(path.join(userDirs.characters, 'Heroine.png'), write(basePng, JSON.stringify(makeHeroine(false))));
    fs.writeFileSync(path.join(userDirs.characters, 'Other.png'), write(basePng, JSON.stringify(otherCard)));

    // Populate chats across all 3 copies, including an identical collision and a non-identical collision
    fs.mkdirSync(path.join(userDirs.chats, 'Heroine'), { recursive: true });
    fs.mkdirSync(path.join(userDirs.chats, 'Heroine-2'), { recursive: true });
    fs.mkdirSync(path.join(userDirs.chats, 'Heroine [1a2b3c4d]'), { recursive: true });
    fs.mkdirSync(path.join(userDirs.chats, 'Other'), { recursive: true });

    const identicalJsonl = '{"chat_metadata":{}}\n{"name":"Heroine","is_user":false,"send_date":"2026-05-01T10:00:00.000Z","mes":"Identical message"}\n';
    fs.writeFileSync(path.join(userDirs.chats, 'Heroine', 'same.jsonl'), identicalJsonl);
    fs.writeFileSync(path.join(userDirs.chats, 'Heroine-2', 'same.jsonl'), identicalJsonl);

    fs.writeFileSync(
        path.join(userDirs.chats, 'Heroine', 'main.jsonl'),
        '{"chat_metadata":{}}\n{"name":"Heroine","is_user":false,"send_date":"2026-05-02T10:00:00.000Z","mes":"Primary branch chat"}\n',
    );
    fs.writeFileSync(
        path.join(userDirs.chats, 'Heroine-2', 'main.jsonl'),
        `{"chat_metadata":{}}\n{"name":"Heroine","is_user":false,"send_date":"2026-05-04T10:00:00.000Z","mes":"${'Dup colliding branch '.repeat(12)}"}\n`,
    );
    fs.writeFileSync(
        path.join(userDirs.chats, 'Heroine [1a2b3c4d]', 'branch-b.jsonl'),
        '{"chat_metadata":{}}\n{"name":"Heroine","is_user":false,"send_date":"2026-05-03@09h30m00s000ms","mes":"Third copy branch"}\n',
    );
    fs.writeFileSync(
        path.join(userDirs.chats, 'Other', 'other-chat.jsonl'),
        '{"chat_metadata":{}}\n{"name":"Other","is_user":false,"send_date":"2026-05-05T10:00:00.000Z","mes":"Unrelated chat"}\n',
    );

    // 1. /characters/sessions aggregates all 5 sessions across the 3 identical copies, sorted by last_mes DESC, excluding Other.png
    const sessionsRes = await invokeRoute(sessionsHandler, { avatar: 'Heroine-2.png' }, profile, { userDirectories: userDirs });
    assert.equal(sessionsRes.status, 200);
    assert.equal(sessionsRes.body.sessions.length, 5);
    assert.equal(sessionsRes.body.sessions.some(s => s.avatar === 'Other.png'), false);
    assert.equal(sessionsRes.body.sessions[0].avatar, 'Heroine-2.png');
    assert.equal(sessionsRes.body.sessions[0].file_id, 'main');
    assert.ok(sessionsRes.body.sessions[0].mes.length <= 160);
    assert.equal(sessionsRes.body.sessions[1].avatar, 'Heroine [1a2b3c4d].png');
    assert.equal(sessionsRes.body.sessions[1].file_id, 'branch-b');

    // 2. Story and launch_event pointing to duplicate avatars
    const storyPath = path.join(root, 'aibar', 'stories', 'dup-bound-story.json');
    fs.writeFileSync(storyPath, JSON.stringify({
        id: 'dup-bound-story',
        title: 'Dup Story',
        characterAvatar: 'Heroine-2.png',
        updatedAt: '2026-05-04T00:00:00.000Z',
    }, null, 4));
    // Warm storySummaryCache before deduplicating to verify cache eviction
    const preStories = await invokeRoute(listUserStories, {}, profile, { userDirectories: userDirs });
    assert.equal(preStories.body[0].characterAvatar, 'Heroine-2.png');

    const db = getCommunityDb();
    const published = await invokeRoute(publishWork, {
        sourceType: 'character',
        sourceId: characterAvatar,
        title: 'Dedup Launch Event Fixture',
    });
    const launchId = crypto.randomUUID();
    db.prepare(`
        INSERT INTO launch_events (id, work_id, version_id, user_handle, private_source_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
    `).run(launchId, published.body.id, published.body.latestVersionId, profile.handle, 'Heroine [1a2b3c4d].png', new Date().toISOString());

    // 3. Storage summary accurately reports duplicateGroups, redundantCharacterFiles, and reclaimableBytes before dedup
    const preStorage = await invokeRoute(storageSummaryHandler, undefined, profile, { userDirectories: userDirs });
    assert.equal(preStorage.status, 200);
    assert.equal(preStorage.body.characters.count, 4);
    assert.equal(preStorage.body.chats.count, 6);
    assert.equal(preStorage.body.stories.count, 1);
    assert.equal(preStorage.body.duplicateGroups, 1);
    assert.equal(preStorage.body.redundantCharacterFiles, 2);
    assert.ok(preStorage.body.reclaimableBytes > 0);

    // 4. dryRun: true previews primary election ('Heroine.png' clean stem wins) without deleting or moving files
    const dryRes = await invokeRoute(dedupHandler, { dryRun: true }, profile, { userDirectories: userDirs });
    assert.equal(dryRes.status, 200);
    assert.equal(dryRes.body.dryRun, true);
    assert.equal(dryRes.body.duplicateGroups, 1);
    assert.equal(dryRes.body.redundantFiles, 2);
    assert.equal(dryRes.body.reclaimedBytes, preStorage.body.reclaimableBytes);
    assert.equal(dryRes.body.groups[0].primaryAvatar, 'Heroine.png');
    assert.equal(dryRes.body.groups[0].chatCountToMigrate, 3);
    assert.equal(fs.existsSync(path.join(userDirs.characters, 'Heroine-2.png')), true);

    // 5. Execute deduplication (dryRun: false)
    const execRes = await invokeRoute(dedupHandler, { dryRun: false }, profile, { userDirectories: userDirs });
    assert.equal(execRes.status, 200);
    assert.equal(execRes.body.dryRun, false);
    assert.equal(execRes.body.duplicateGroups, 1);
    assert.equal(execRes.body.redundantFiles, 2);
    assert.equal(execRes.body.migratedChats, 2); // branch-b moved + colliding main moved to main (合并-1).jsonl; identical same.jsonl deduplicated
    assert.equal(execRes.body.updatedStories, 1);

    assert.deepEqual(
        fs.readdirSync(userDirs.characters).filter(f => f.endsWith('.png')).sort(),
        ['Heroine.png', 'Other.png'],
    );
    assert.deepEqual(
        fs.readdirSync(path.join(userDirs.chats, 'Heroine')).sort(),
        ['branch-b.jsonl', 'main (合并-1).jsonl', 'main.jsonl', 'same.jsonl'],
    );
    assert.equal(fs.existsSync(path.join(userDirs.chats, 'Heroine-2')), false);
    assert.equal(fs.existsSync(path.join(userDirs.chats, 'Heroine [1a2b3c4d]')), false);

    // Story JSON + storySummaryCache + launch_events updated to primaryAvatar
    const postStories = await invokeRoute(listUserStories, {}, profile, { userDirectories: userDirs });
    assert.equal(postStories.body[0].characterAvatar, 'Heroine.png');
    const updatedLaunch = db.prepare('SELECT private_source_id FROM launch_events WHERE id = ?').get(launchId);
    assert.equal(updatedLaunch.private_source_id, 'Heroine.png');
});

test('/works/launch reuses existing private character by content_hash without parsing payload_json or creating -2.png, and /api/characters/import supports dedupe_by_hash', async () => {
    const { write } = await import('../src/character-card-parser.js');
    const importCharacter = getRouteHandler(charactersRouter, '/import');
    const basePng = fs.readFileSync(path.resolve('default/content/default_Seraphina.png'));

    const customCard = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name: 'ZeroDupHero',
            description: 'Zero duplicate launch and import test',
            personality: '',
            scenario: '',
            first_mes: 'Greetings!',
            mes_example: '',
            tags: ['dedup'],
            extensions: { fav: false },
        },
    };
    const authorCardName = 'zero-dup-source.png';
    const encodedCardPng = write(basePng, JSON.stringify(customCard));
    fs.writeFileSync(path.join(directories.characters, authorCardName), encodedCardPng);

    const published = await invokeRoute(publishWork, {
        sourceType: 'character',
        sourceId: authorCardName,
        title: 'ZeroDupHero',
    });
    assert.equal(published.status, 201);

    // Poison payload_json on this character work version to prove /works/launch never reads or JSON.parses payload_json for character works
    getCommunityDb()
        .prepare('UPDATE work_versions SET payload_json = ? WHERE id = ?')
        .run('{corrupted-unparseable-payload', published.body.latestVersionId);

    const playerRoot = fs.mkdtempSync(path.join(testRoot, 'hash-reuse-player-'));
    const playerDirs = {
        root: playerRoot,
        characters: path.join(playerRoot, 'characters'),
        chats: path.join(playerRoot, 'chats'),
        thumbnailsAvatar: path.join(playerRoot, 'thumbnails', 'avatar'),
        worlds: path.join(playerRoot, 'worlds'),
    };
    for (const dir of Object.values(playerDirs)) fs.mkdirSync(dir, { recursive: true });
    const player = { handle: 'hash-reuse-player', name: 'Hash Reuse Player', admin: false };

    // Pre-existing private copy under a custom filename with no prior launch_events row
    fs.writeFileSync(path.join(playerDirs.characters, 'MyExistingZeroDup.png'), encodedCardPng);

    const [launchA, launchB] = await Promise.all([
        invokeRoute(launchWork, { id: published.body.id }, player, { userDirectories: playerDirs }),
        invokeRoute(launchWork, { id: published.body.id }, player, { userDirectories: playerDirs }),
    ]);
    assert.equal(launchA.status, 201);
    assert.equal(launchB.status, 201);
    assert.equal(launchA.body.reused, true);
    assert.equal(launchB.body.reused, true);
    assert.equal(launchA.body.avatar, 'MyExistingZeroDup.png');
    assert.equal(launchB.body.avatar, 'MyExistingZeroDup.png');
    assert.deepEqual(fs.readdirSync(playerDirs.characters).filter(f => f.endsWith('.png')), ['MyExistingZeroDup.png']);

    // /api/characters/import with dedupe_by_hash: 'true' reuses MyExistingZeroDup without creating a duplicate PNG
    const uploadTmp = path.join(testRoot, `import-dedupe-${crypto.randomUUID()}.png`);
    fs.writeFileSync(uploadTmp, encodedCardPng);
    const importRes = await invokeRoute(
        importCharacter,
        { file_type: 'png', dedupe_by_hash: 'true' },
        player,
        {
            userDirectories: playerDirs,
            file: { destination: path.dirname(uploadTmp), filename: path.basename(uploadTmp) },
        },
    );
    assert.equal(importRes.status, 200);
    assert.deepEqual(importRes.body, { file_name: 'MyExistingZeroDup', reused: true });
    assert.equal(fs.existsSync(uploadTmp), false);
    assert.deepEqual(fs.readdirSync(playerDirs.characters).filter(f => f.endsWith('.png')), ['MyExistingZeroDup.png']);
});

test('Discord publish cleanupStagedSource removes staged PNGs and batch raw-byte SHA-256 deduplicates before re-encoding', async () => {
    const { write } = await import('../src/character-card-parser.js');
    const basePng = fs.readFileSync(path.resolve('default/content/default_Seraphina.png'));
    const stagedCard = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        create_date: '2026-01-01T00:00:00.000Z',
        data: {
            name: 'DiscordStagedCard',
            description: 'Discord staged cleanup and content-hash dedup fixture',
            personality: '',
            scenario: '',
            first_mes: 'Hello from Discord!',
            mes_example: '',
            tags: ['discord'],
            extensions: { fav: false },
        },
    };

    const stagedOne = 'discord-staged-1.png';
    fs.writeFileSync(path.join(directories.characters, stagedOne), write(basePng, JSON.stringify(stagedCard)));
    const sourceA = {
        guildId: DISCORD_TEST_GUILD_ID,
        channelId: '1478601254312874024',
        threadId: '1478612237869519801',
        cardId: '1478612237869519801',
        sourceUrl: `https://discord.com/channels/${DISCORD_TEST_GUILD_ID}/1478612237869519801`,
        title: 'Discord Staged Cleanup Card',
        authorName: 'Author',
        tags: ['中文'],
    };
    const pub1 = await invokeRoute(publishDiscordWork, {
        sourceId: stagedOne,
        source: sourceA,
        cleanupStagedSource: true,
    });
    assert.equal(pub1.status, 201);
    assert.equal(pub1.body.status, 'published');
    assert.equal(fs.existsSync(path.join(directories.characters, stagedOne)), false);

    // Re-imported copy with mutated create_date/chat produces different file bytes but identical content_hash -> duplicate + cleaned up
    const reencodedCard = { ...stagedCard, create_date: '2026-09-09T12:34:56.789Z', chat: 'DiscordStagedCard - new chat' };
    const stagedTwo = 'discord-staged-2.png';
    fs.writeFileSync(path.join(directories.characters, stagedTwo), write(basePng, JSON.stringify(reencodedCard)));
    const pub2 = await invokeRoute(publishDiscordWork, {
        sourceId: stagedTwo,
        source: {
            ...sourceA,
            threadId: '1478612237869519802',
            cardId: '1478612237869519802',
            sourceUrl: `https://discord.com/channels/${DISCORD_TEST_GUILD_ID}/1478612237869519802`,
        },
        cleanupStagedSource: true,
    });
    assert.equal(pub2.status, 200);
    assert.equal(pub2.body.status, 'duplicate');
    assert.equal(pub2.body.work.id, pub1.body.work.id);
    assert.equal(fs.existsSync(path.join(directories.characters, stagedTwo)), false);

    // Batch raw-byte SHA-256 pre-check deduplicates before importCharacterBuffer re-encodes
    const batchCard = {
        ...stagedCard,
        data: { ...stagedCard.data, name: 'DiscordBatchRawShaCard', description: 'Unique batch raw sha card' },
    };
    const rawAttachmentBytes = write(basePng, JSON.stringify(batchCard));
    const rawSha = crypto.createHash('sha256').update(rawAttachmentBytes).digest('hex');

    const { importCharacterBuffer } = await import('../src/endpoints/characters.js');
    const stagedBatchName = await importCharacterBuffer(rawAttachmentBytes, 'png', { user: { profile: { handle: 'admin', admin: true }, directories } });
    // Simulate first batch publish persisting rawFileSha256 via publish-discord-batch logic
    const db = getCommunityDb();
    const batchSource = {
        guildId: DISCORD_TEST_GUILD_ID,
        channelId: '1478601254312874024',
        threadId: '1478612237869519803',
        cardId: '1478612237869519803',
        sourceUrl: `https://discord.com/channels/${DISCORD_TEST_GUILD_ID}/1478612237869519803`,
        title: 'Discord Batch Raw SHA Card',
        authorName: 'Batch Author',
        tags: ['批量'],
    };
    const batchPub = await invokeRoute(publishDiscordWork, {
        sourceId: `${stagedBatchName}.png`,
        source: batchSource,
        cleanupStagedSource: true,
    });
    assert.equal(batchPub.status, 201);
    db.prepare('UPDATE work_versions SET external_sha256 = ? WHERE id = ?').run(rawSha, batchPub.body.versionId);
    const preHit = db.prepare(`
        SELECT w.id AS work_id, v.id AS version_id
        FROM work_versions v
        JOIN works w ON w.id = v.work_id
        WHERE w.type = 'character' AND w.status = 'published' AND v.external_sha256 = ?
        LIMIT 1
    `).get(rawSha);
    assert.equal(preHit.work_id, batchPub.body.work.id);
    assert.equal(fs.existsSync(path.join(directories.characters, `${stagedBatchName}.png`)), false);
});

test('migration v5 backfills bounded preview_json, /works/get avoids payload_json, and /works/list + /works/tags support tag search and deterministic pagination', async () => {
    const listTags = getRouteHandler(communityRouter, '/works/tags');
    const dbPath = path.join(testRoot, 'migration-v5-preview.sqlite');
    const rawDb = new Database(dbPath);
    try {
        // Seed a v4 schema without preview_json
        rawDb.exec(`
            CREATE TABLE works (
                id TEXT PRIMARY KEY,
                type TEXT NOT NULL,
                author_handle TEXT NOT NULL,
                author_name TEXT NOT NULL,
                title TEXT NOT NULL,
                summary TEXT NOT NULL DEFAULT '',
                latest_version_id TEXT,
                status TEXT NOT NULL DEFAULT 'published',
                published_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE work_versions (
                id TEXT PRIMARY KEY,
                work_id TEXT NOT NULL,
                version_number INTEGER NOT NULL,
                version_note TEXT NOT NULL DEFAULT '',
                title TEXT NOT NULL,
                summary TEXT NOT NULL DEFAULT '',
                payload_json TEXT NOT NULL,
                asset_path TEXT NOT NULL,
                cover_path TEXT NOT NULL,
                external_sha256 TEXT,
                external_thread_key TEXT,
                created_at TEXT NOT NULL
            );
        `);
        const now = new Date().toISOString();
        rawDb.prepare('INSERT INTO works VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
            'legacy-w1', 'character', 'admin', 'Admin', 'Legacy Card', '', 'legacy-v1', 'published', now, now,
        );
        rawDb.prepare('INSERT INTO work_versions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
            'legacy-v1',
            'legacy-w1',
            1,
            '',
            'Legacy Card',
            '',
            JSON.stringify({
                sourceType: 'character',
                character: {
                    data: {
                        name: 'Legacy Hero',
                        first_mes: '开场'.repeat(1200),
                        scenario: '场景'.repeat(1200),
                        description: '描述'.repeat(1200),
                        alternate_greetings: ['A', 'B'],
                    },
                },
            }),
            'works/legacy-w1/legacy-v1/character.png',
            'works/legacy-w1/legacy-v1/character.png',
            null,
            null,
            now,
        );
        rawDb.pragma('user_version = 4');
    } finally {
        rawDb.close();
    }

    const migratedDb = createCommunityDatabase(dbPath);
    try {
        assert.equal(Number(migratedDb.pragma('user_version', { simple: true })), 5);
        const row = migratedDb.prepare('SELECT preview_json FROM work_versions WHERE id = ?').get('legacy-v1');
        assert.ok(row.preview_json);
        assert.ok(Buffer.byteLength(row.preview_json, 'utf8') <= 4096);
        const parsedPreview = JSON.parse(row.preview_json);
        assert.equal(parsedPreview.characterName, 'Legacy Hero');
        assert.equal(parsedPreview.alternateGreetingCount, 2);
    } finally {
        migratedDb.close();
    }

    // Newly published work writes preview_json and /works/get reads preview_json without touching payload_json
    const uniqueTag = '赛博朋克专属检索标签';
    const pubA = await invokeRoute(publishWork, {
        sourceType: 'character',
        sourceId: characterAvatar,
        title: 'Deterministic Tie Work A',
        tags: [uniqueTag, '共用排序标签'],
    });
    const pubB = await invokeRoute(publishWork, {
        sourceType: 'character',
        sourceId: characterAvatar,
        title: 'Deterministic Tie Work B',
        tags: ['共用排序标签'],
    });
    const pubC = await invokeRoute(publishWork, {
        sourceType: 'character',
        sourceId: characterAvatar,
        title: 'Deterministic Tie Work C',
        tags: ['共用排序标签'],
    });
    assert.equal(pubA.status, 201);
    assert.equal(pubB.status, 201);
    assert.equal(pubC.status, 201);

    // Force identical timestamps so ORDER BY tie-breaker (ranked.id DESC) decides pagination deterministically
    const tiedTs = '2026-10-10T10:10:10.000Z';
    const db = getCommunityDb();
    for (const id of [pubA.body.id, pubB.body.id, pubC.body.id]) {
        db.prepare('UPDATE works SET published_at = ?, updated_at = ? WHERE id = ?').run(tiedTs, tiedTs, id);
    }

    // Corrupt payload_json on pubA: /works/get must still succeed from preview_json!
    db.prepare('UPDATE work_versions SET payload_json = ? WHERE id = ?').run('{broken', pubA.body.latestVersionId);
    const detail = await invokeRoute(getWork, { id: pubA.body.id });
    assert.equal(detail.status, 200);
    assert.ok(detail.body.preview.characterName);

    // Tag search in /works/list matches work via work_tags even when title/summary do not contain the tag text
    const searchByTag = await invokeRoute(listWorks, { search: '赛博朋克专属' });
    assert.equal(searchByTag.status, 200);
    assert.deepEqual(searchByTag.body.works.map(w => w.id), [pubA.body.id]);

    // Deterministic pagination across tied timestamps
    for (const ranking of ['recommended', 'recent', 'all', 'daily']) {
        const p1 = await invokeRoute(listWorks, { tag: '共用排序标签', ranking, page: 1, pageSize: 2 });
        const p2 = await invokeRoute(listWorks, { tag: '共用排序标签', ranking, page: 2, pageSize: 2 });
        const combined = [...p1.body.works.map(w => w.id), ...p2.body.works.map(w => w.id)];
        assert.equal(combined.length, 3, ranking);
        assert.equal(new Set(combined).size, 3, `no duplicate or skipped rows for ${ranking}`);
    }

    // /works/tags search + limit clamping
    const filteredTags = await invokeRoute(listTags, { search: '赛博朋克专属', limit: 0 });
    assert.equal(filteredTags.status, 200);
    assert.equal(filteredTags.body.tags.length, 1);
    assert.equal(filteredTags.body.tags[0].tag, uniqueTag);
});

test('character-card-parser write strips stale zTXt/iTXt chunks, readPixelOnlyPngFromFile repairs missing IEND after IDAT, and installMods/worldinfo/DiskCache enforce safe bounds', async () => {
    const zlib = await import('node:zlib');
    const { read, write } = await import('../src/character-card-parser.js');
    const { PNG_SIGNATURE, readPixelOnlyPngFromFile } = await import('../src/aibar-png-chunks.js');
    const { diskCache } = await import('../src/endpoints/characters.js');
    const { router: worldInfoRouter } = await import('../src/endpoints/worldinfo.js');
    const { installMods } = await import('../src/aibar-community-shared.js');

    // 1. write() strips stale zTXt and iTXt ccv3/chara chunks
    const basePng = fs.readFileSync(path.resolve('default/content/default_Seraphina.png'));
    const makeChunk = (type, data) => {
        const len = Buffer.allocUnsafe(4);
        len.writeUInt32BE(data.length, 0);
        const typeBuf = Buffer.from(type, 'ascii');
        const crc = Buffer.allocUnsafe(4);
        crc.writeUInt32BE(zlib.crc32(data, zlib.crc32(typeBuf)) >>> 0, 0);
        return Buffer.concat([len, typeBuf, data, crc]);
    };
    const staleCard = { spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'StaleZtxtCard', description: 'old' } };
    const staleBase64 = Buffer.from(JSON.stringify(staleCard), 'utf8').toString('base64');
    const ztxtCcv3 = makeChunk('zTXt', Buffer.concat([
        Buffer.from('ccv3\0\0', 'latin1'),
        zlib.deflateSync(Buffer.from(staleBase64, 'latin1')),
    ]));
    const itxtChara = makeChunk('iTXt', Buffer.concat([
        Buffer.from('chara\0\0\0\0\0', 'latin1'),
        Buffer.from(staleBase64, 'utf8'),
    ]));
    // Splice zTXt and iTXt right before IEND (last 12 bytes of basePng)
    const iendOffset = basePng.length - 12;
    const pngWithZtxtItxt = Buffer.concat([basePng.subarray(0, iendOffset), ztxtCcv3, itxtChara, basePng.subarray(iendOffset)]);
    const freshCard = { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'FreshWrittenCard', description: 'updated' } };
    const rewritten = write(pngWithZtxtItxt, JSON.stringify(freshCard));
    assert.equal(JSON.parse(read(rewritten)).data.name, 'FreshWrittenCard');

    // 2. readPixelOnlyPngFromFile appends synthetic IEND when truncated after IDAT before IEND
    const truncatedAfterIdat = Buffer.concat([
        rewritten.subarray(0, rewritten.indexOf(Buffer.from('tEXt')) - 4),
        Buffer.from([0x00, 0x99, 0x99, 0x99, 0x74, 0x45, 0x58, 0x74, 0x63, 0x68]), // truncated huge tEXt header without IEND
    ]);
    const truncatedPath = path.join(testRoot, 'truncated-after-idat.png');
    fs.writeFileSync(truncatedPath, truncatedAfterIdat);
    const repairedPixels = await readPixelOnlyPngFromFile(truncatedPath);
    assert.equal(repairedPixels.subarray(0, 8).equals(PNG_SIGNATURE), true);
    assert.equal(repairedPixels.subarray(-8, -4).toString('latin1'), 'IEND');
    assert.ok(repairedPixels.length < rewritten.length);

    // 3. worldinfo /delete returns 404 for missing world instead of throwing 500, and /list serves stat-cached items
    const deleteWorld = getRouteHandler(worldInfoRouter, '/delete');
    const listWorld = getRouteHandler(worldInfoRouter, '/list');
    const missingDelete = await invokeRoute(deleteWorld, { name: 'non-existent-world-404' });
    assert.equal(missingDelete.status, 404);
    const listedWorlds = await invokeRoute(listWorld, {});
    assert.equal(listedWorlds.status, 200);
    assert.equal(listedWorlds.body.some(w => w.file_id === 'valid-world'), true);

    // 4. installMods enforces 300 custom MOD upper bound cleanly with 400 CommunityPublishError
    const modCapRoot = fs.mkdtempSync(path.join(testRoot, 'mod-cap-'));
    fs.writeFileSync(path.join(modCapRoot, 'settings.json'), JSON.stringify({
        aibar: {
            simple_ui_mods: Array.from({ length: 300 }, (_, idx) => ({
                id: `mod-${idx}`,
                name: `Mod ${idx}`,
                description: '',
                content: `rule ${idx}`,
                position: 'system_append',
                enabled: false,
                builtin: false,
            })),
        },
    }));
    assert.throws(
        () => installMods(
            { user: { profile: { handle: 'mod-cap-user' }, directories: { root: modCapRoot } } },
            [{ id: 'mod-301', name: 'Overflow', description: '', content: 'overflow rule', position: 'system_append' }],
        ),
        (err) => err?.status === 400 && /上限/.test(err.message),
    );

    // 5. DiskCache.verify unlinks stale 64-hex cache files
    const cacheInstance = await diskCache.instance();
    assert.ok(cacheInstance);
    fs.mkdirSync(diskCache.cachePath, { recursive: true });
    const staleHex = 'a'.repeat(64);
    const staleCacheFile = path.join(diskCache.cachePath, staleHex);
    fs.writeFileSync(staleCacheFile, '{}');
    await diskCache.verify([directories]);
    assert.equal(fs.existsSync(staleCacheFile), false);

    // 6. /st-compat/ single-card fast boot check in public/script.js
    const clientScript = fs.readFileSync(path.resolve('public/script.js'), 'utf8');
    assert.match(clientScript, /fetch\('\/api\/characters\/get'/);
    assert.match(clientScript, /characters\.splice\(0, characters\.length, sanitizedCard\)/);
});

test('AIBAR library sidecar supports character card local version snapshots (create/list/restore/delete with >10 auto-pruning) and embedded worldbook extraction', async () => {
    const { read, write } = await import('../src/character-card-parser.js');
    const { router: worldInfoRouter } = await import('../src/endpoints/worldinfo.js');
    const createSnapshot = getRouteHandler(aibarRouter, '/characters/snapshots/create');
    const listSnapshots = getRouteHandler(aibarRouter, '/characters/snapshots/list');
    const restoreSnapshot = getRouteHandler(aibarRouter, '/characters/snapshots/restore');
    const deleteSnapshot = getRouteHandler(aibarRouter, '/characters/snapshots/delete');
    const extractWorldbook = getRouteHandler(aibarRouter, '/characters/extract-worldbook');
    const listWorld = getRouteHandler(worldInfoRouter, '/list');
    const allCharacters = getRouteHandler(charactersRouter, '/all');

    const root = fs.mkdtempSync(path.join(testRoot, 'library-sidecar-'));
    const userDirs = {
        root,
        characters: path.join(root, 'characters'),
        chats: path.join(root, 'chats'),
        thumbnailsAvatar: path.join(root, 'thumbnails', 'avatar'),
        worlds: path.join(root, 'worlds'),
    };
    for (const dir of Object.values(userDirs)) fs.mkdirSync(dir, { recursive: true });
    const profile = { handle: 'studio-user', name: 'Studio User', admin: false };
    const basePng = fs.readFileSync(path.resolve('default/content/default_Seraphina.png'));

    const studioCard = (versionTag) => ({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name: 'StudioHero',
            description: `Description ${versionTag}`,
            personality: 'brave',
            scenario: 'academy',
            first_mes: `Opening ${versionTag}`,
            mes_example: '',
            tags: ['studio'],
            character_book: {
                name: 'StudioLorebook',
                entries: [
                    {
                        id: 0,
                        keys: ['学院', '秘境'],
                        secondary_keys: ['钥匙'],
                        comment: '核心设定',
                        content: '学院地下藏着古代星盘。',
                        constant: false,
                        selective: true,
                        insertion_order: 90,
                        enabled: true,
                        position: 'before_char',
                    },
                    {
                        id: 1,
                        keys: ['导师'],
                        comment: '人物档案',
                        content: '导师曾是初代探索者。',
                        constant: true,
                        insertion_order: 110,
                        enabled: false,
                        position: 'after_char',
                    },
                ],
            },
            extensions: { fav: true },
        },
    });

    const avatar = 'StudioHero.png';
    const cardPath = path.join(userDirs.characters, avatar);
    fs.writeFileSync(cardPath, write(basePng, JSON.stringify(studioCard('v1'))));

    // Create 12 snapshots; v2 is saved at index 1, v3..v12 follow -> oldest 2 (v1, v2) get auto-pruned so max 10 remain!
    const createdIds = [];
    for (let i = 1; i <= 12; i += 1) {
        fs.writeFileSync(cardPath, write(basePng, JSON.stringify(studioCard(`v${i}`))));
        const snapRes = await invokeRoute(createSnapshot, { avatar, label: `快照-${i}` }, profile, { userDirectories: userDirs });
        assert.equal(snapRes.status, 200);
        assert.equal(snapRes.body.snapshot.label, `快照-${i}`);
        createdIds.push(snapRes.body.snapshot.id);
    }

    const listed = await invokeRoute(listSnapshots, { avatar }, profile, { userDirectories: userDirs });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.snapshots.length, 10);
    // Newest first: 快照-12 down to 快照-3
    assert.equal(listed.body.snapshots[0].label, '快照-12');
    assert.equal(listed.body.snapshots[9].label, '快照-3');
    assert.equal(listed.body.snapshots[0].cardJson, undefined, 'list must omit raw cardJson payload');

    // Mutate card to broken/edited description, warm summary cache, then restore 快照-5
    fs.writeFileSync(cardPath, write(basePng, JSON.stringify(studioCard('corrupted-edit'))));
    await invokeRoute(allCharacters, { format: 'aibar-summary' }, profile, { userDirectories: userDirs });

    const targetSnapshotId = createdIds[4]; // 快照-5
    const restored = await invokeRoute(restoreSnapshot, { avatar, id: targetSnapshotId }, profile, { userDirectories: userDirs });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.restored, true);
    assert.equal(restored.body.snapshot.label, '快照-5');

    const diskCardAfterRestore = JSON.parse(read(fs.readFileSync(cardPath)));
    assert.equal(diskCardAfterRestore.data.description, 'Description v5');
    const summaryAfterRestore = await invokeRoute(allCharacters, { format: 'aibar-summary' }, profile, { userDirectories: userDirs });
    assert.equal(summaryAfterRestore.body[0].description, 'Description v5');

    // Delete snapshot
    const deleted = await invokeRoute(deleteSnapshot, { avatar, id: targetSnapshotId }, profile, { userDirectories: userDirs });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.ok, true);
    const deleteAgain = await invokeRoute(deleteSnapshot, { avatar, id: targetSnapshotId }, profile, { userDirectories: userDirs });
    assert.equal(deleteAgain.status, 404);

    // Extract embedded character_book to standalone global worldbook
    await invokeRoute(listWorld, {}, profile, { userDirectories: userDirs }); // warm worldinfo cache first
    const extracted1 = await invokeRoute(extractWorldbook, { avatar }, profile, { userDirectories: userDirs });
    assert.equal(extracted1.status, 200);
    assert.equal(extracted1.body.entryCount, 2);
    assert.equal(extracted1.body.worldName, 'StudioLorebook-世界书');

    const worldJson = JSON.parse(fs.readFileSync(path.join(userDirs.worlds, `${extracted1.body.worldName}.json`), 'utf8'));
    assert.deepEqual(worldJson.entries['0'].key, ['学院', '秘境']);
    assert.deepEqual(worldJson.entries['0'].keysecondary, ['钥匙']);
    assert.equal(worldJson.entries['0'].position, 0);
    assert.equal(worldJson.entries['0'].disable, false);
    assert.equal(worldJson.entries['1'].constant, true);
    assert.equal(worldJson.entries['1'].position, 1);
    assert.equal(worldJson.entries['1'].disable, true);

    // Second extraction with colliding name generates unique worldName-2 and invalidates worldinfo list cache
    const extracted2 = await invokeRoute(
        extractWorldbook,
        { avatar, worldName: extracted1.body.worldName },
        profile,
        { userDirectories: userDirs },
    );
    assert.equal(extracted2.status, 200);
    assert.equal(extracted2.body.worldName, 'StudioLorebook-世界书-2');

    const worldListAfter = await invokeRoute(listWorld, {}, profile, { userDirectories: userDirs });
    assert.deepEqual(
        worldListAfter.body.map(w => w.file_id).sort(),
        ['StudioLorebook-世界书', 'StudioLorebook-世界书-2'],
    );
});
