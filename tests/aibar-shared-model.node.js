/* eslint-disable playwright/expect-expect, playwright/no-conditional-in-test */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAibarSharedModelBridge, prepareAibarRuntimeSettings } from '../public/scripts/aibar-shared-model.js';

const selected = { id: 'chosen', name: '共享 Qwen', model: 'qwen', source: 'custom', enabled: true, maxTokens: 4096, endpoint: 'private', secretId: 'private' };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
const headers = { 'X-CSRF-Token': 'test', 'Content-Type': 'application/json' };

test('explicit per-card consent enables that runtime while preserving other extension choices and legacy handoffs', () => {
    const settings = { extension_settings: { character_allowed_regex: ['existing.png'], tavern_helper: { script: { enabled: { global: false, characters: ['Existing'] } } } } };
    const original = structuredClone(settings);
    prepareAibarRuntimeSettings(settings, { avatar: 'old.png', characterName: 'Old' });
    assert.deepEqual(settings, original);
    for (let i = 0; i < 2; i++) prepareAibarRuntimeSettings(settings, { modelId: 'chosen', avatar: 'new.png', characterName: 'New' });
    assert.deepEqual(settings.extension_settings.character_allowed_regex, ['existing.png', 'new.png']);
    assert.deepEqual(settings.extension_settings.tavern_helper.script.enabled, { global: false, characters: ['Existing', 'New'] });
    assert.deepEqual(settings.extension_settings.tavern_helper.script.popuped.characters, ['New']);
});

test('explicit shared selection excludes private fields and legacy initialization stays inactive', async () => {
    const bridge = createAibarSharedModelBridge();
    assert.equal(bridge.enabled, false);
    const model = await bridge.initialize('chosen', headers, async () => json({ models: [{ ...selected, id: 'other' }, selected] }));
    assert.equal(model.id, 'chosen');
    assert.equal(model.secretId, undefined);
    assert.equal(model.endpoint, undefined);
    assert.equal(bridge.enabled, true);
});

test('missing, disabled or malformed selection fails closed without a provider fallback', async () => {
    for (const id of ['', 'missing', 'chosen']) {
        const bridge = createAibarSharedModelBridge();
        await assert.rejects(bridge.initialize(id, headers, async () => json({ models: [{ ...selected, enabled: false }] })));
        assert.equal(bridge.enabled, true);
        assert.equal(bridge.model, null);
        await assert.rejects(bridge.generate({}, headers, undefined, () => assert.fail('must not fetch')));
    }
});

test('strict processing precedes shared generation, preserves stream response and drops private overrides', async () => {
    const bridge = createAibarSharedModelBridge();
    await bridge.initialize('chosen', headers, async () => json({ models: [selected] }));
    for (const stream of [true, false]) {
        const calls = [];
        const controller = new AbortController();
        const messages = [{ role: 'user', content: 'hello' }];
        const result = new Response(stream ? 'data: [DONE]\n\n' : '{"choices":[]}');
        const response = await bridge.generate({ messages, stream, max_tokens: 512, user_name: 'u', char_name: 'c', custom_url: 'bad', secret_id: 'bad', aibar_model_id: 'other' }, headers, controller.signal, async (url, options) => {
            calls.push({ url, body: JSON.parse(options.body) });
            assert.equal(options.signal, controller.signal);
            assert.equal(options.headers, headers);
            return url.endsWith('/process') ? json({ messages: [{ role: 'user', content: 'processed' }] }) : result;
        });
        assert.equal(response, result);
        assert.deepEqual(calls.map(call => call.url), ['/api/backends/chat-completions/process', '/api/aibar/models/generate']);
        assert.equal(calls[0].body.type, 'strict');
        assert.deepEqual(calls[1].body, { aibar_model_id: 'chosen', messages: [{ role: 'user', content: 'processed' }], stream, max_tokens: 512, user_name: 'u', char_name: 'c' });
    }
});

test('processing failure, cancellation and shared HTTP errors never trigger another channel', async () => {
    const bridge = createAibarSharedModelBridge();
    await bridge.initialize('chosen', headers, async () => json({ models: [selected] }));
    for (const response of [json({}, 500), json({ messages: 'invalid' })]) {
        let count = 0;
        await assert.rejects(bridge.generate({ messages: [] }, headers, undefined, async () => { count++; return response; }));
        assert.equal(count, 1);
    }
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(bridge.generate({ messages: [] }, headers, controller.signal, async (url, options) => {
        options.signal.throwIfAborted();
        assert.fail('already aborted');
    }), { name: 'AbortError' });
    await bridge.initialize('chosen', headers, async () => json({ models: [{ ...selected, source: 'claude' }] }));
    const failure = json({ error: '积分不足' }, 402);
    assert.equal(await bridge.generate({ messages: [] }, headers, undefined, async (url) => {
        assert.equal(url, '/api/aibar/models/generate');
        return failure;
    }), failure);
});
