import express from 'express';
import fetch from 'node-fetch';
import storage from 'node-persist';
import { imageSize } from 'image-size';

import { getConfigValue } from '../util.js';
import { getUserDirectories, toKey } from '../users.js';
import { createUserRateLimiter } from '../aibar-rate-limit.js';
import { readSecret, SECRET_KEYS } from './secrets.js';

const IMAGE_SIZES = ['1024x1024', '1024x1792', '1792x1024'];
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export function resolveSharedImageUrl(baseUrl) {
    const url = new URL(baseUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    url.pathname = url.pathname.replace(/\/+$/, '');
    if (!/\/(?:images\/generations|chat\/completions)$/.test(url.pathname)) {
        url.pathname += '/images/generations';
    }
    return url.toString();
}

function extractBase64Image(data) {
    if (typeof data?.data?.[0]?.b64_json === 'string') return data.data[0].b64_json;
    const content = data?.choices?.[0]?.message?.content;
    if (!Array.isArray(content)) return null;
    const url = content.find(part => part?.type === 'image_url')?.image_url?.url;
    // Chat 生图只接收内嵌图片，不跟随模型输出的任意远程 URL。
    if (typeof url !== 'string' || !/^data:image\/(?:png|jpeg|webp);base64,/.test(url)) return null;
    return url.slice(url.indexOf(',') + 1);
}

async function resolveSharedImageProvider() {
    const config = getConfigValue('aibar.imageGeneration', {});
    if (!config.enabled || !config.baseUrl || !config.model || !config.ownerHandle) return null;
    const owner = await storage.getItem(toKey(config.ownerHandle));
    if (!owner?.enabled || !owner.admin) return null;
    const key = readSecret(getUserDirectories(owner.handle), SECRET_KEYS.AIBAR_IMAGE);
    if (!key) return null;
    const url = resolveSharedImageUrl(config.baseUrl);
    if (!url) return null;
    return { url, key, model: String(config.model) };
}

/** 管理员统一配置端点与密钥；普通用户只能提交提示词和允许的尺寸。 */
export function createSharedImageRouter({ resolveProvider = resolveSharedImageProvider, fetchImpl = fetch, timeoutMs = 180_000, maxConcurrent = 4 } = {}) {
    const router = express.Router();
    const activeUsers = new Set();
    const limiter = createUserRateLimiter({ points: 6, duration: 60, message: '生图请求过于频繁，请稍后再试' });
    router.use((request, response, next) => {
        if (!request.user?.profile?.handle) return response.sendStatus(403);
        return next();
    });

    router.get('/images/config', async (_request, response) => {
        response.set('Cache-Control', 'no-store');
        try {
            const provider = await resolveProvider();
            return response.json({ enabled: Boolean(provider), model: provider?.model || '', sizes: IMAGE_SIZES, defaultSize: '1024x1024' });
        } catch {
            return response.json({ enabled: false, model: '', sizes: IMAGE_SIZES, defaultSize: '1024x1024' });
        }
    });

    router.post('/images/generate', limiter, async (request, response) => {
        const body = request.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)
            || Object.keys(body).some(key => !['prompt', 'size'].includes(key))
            || typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 20_000
            || (body.size !== undefined && !IMAGE_SIZES.includes(body.size))) {
            return response.status(400).json({ error: '请提供有效提示词和支持的图片尺寸' });
        }
        const handle = request.user.profile.handle;
        if (activeUsers.has(handle) || activeUsers.size >= maxConcurrent) {
            return response.set('Retry-After', '10').status(429).json({ error: '已有图片正在生成，请稍后再试' });
        }
        activeUsers.add(handle);
        const controller = new AbortController();
        const abort = () => { if (!response.writableEnded) controller.abort(); };
        response.once('close', abort);
        const timeout = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const provider = await resolveProvider();
            if (!provider) return response.status(503).json({ error: '管理员尚未配置可用的共享生图模型' });
            const size = body.size || '1024x1024';
            const [width, height] = size.split('x').map(Number);
            const chatEndpoint = /\/chat\/completions\/?$/.test(new URL(provider.url).pathname);
            const payload = chatEndpoint
                ? { model: provider.model, messages: [{ role: 'user', content: body.prompt.trim() }], stream: false, width, height }
                : { model: provider.model, prompt: body.prompt.trim(), size, n: 1, response_format: 'b64_json' };
            const upstream = await fetchImpl(provider.url, {
                method: 'POST',
                redirect: 'error',
                size: Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 65_536,
                signal: controller.signal,
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${provider.key}` },
                body: JSON.stringify(payload),
            });
            if (!upstream.ok) {
                upstream.body?.destroy();
                return response.status(502).json({ error: `生图服务返回 HTTP ${upstream.status}，请稍后再试或联系管理员` });
            }
            const data = await upstream.json();
            const image = extractBase64Image(data);
            if (typeof image !== 'string' || !image || image.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4
                || image.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(image)) {
                return response.status(502).json({ error: '生图服务未返回有效图片' });
            }
            const buffer = Buffer.from(image, 'base64');
            const dimensions = imageSize(buffer);
            if (buffer.length > MAX_IMAGE_BYTES || !['png', 'jpg', 'webp'].includes(dimensions.type)) {
                return response.status(502).json({ error: '生图服务返回的图片格式或大小不受支持' });
            }
            return response.json({ image, format: dimensions.type, model: provider.model, width: dimensions.width, height: dimensions.height });
        } catch (error) {
            // 上游响应与异常可能含请求头、端点或凭据，不回显、不打印原文。
            const timedOut = controller.signal.aborted || error?.name === 'AbortError';
            return response.status(timedOut ? 504 : 502).json({ error: timedOut ? '生图超时，请稍后再试' : '生图服务暂时不可用，请稍后再试' });
        } finally {
            clearTimeout(timeout);
            response.off('close', abort);
            activeUsers.delete(handle);
        }
    });
    return router;
}

export const router = createSharedImageRouter();
