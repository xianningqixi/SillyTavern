import { requireAdminMiddleware } from './users.js';
import { legacyProviderGuard, sharedModelGuard } from './endpoints/aibar-models.js';

/**
 * AIBAR 对上游路由的权限收紧统一在这里预挂载。Express 对同一路径的中间件按注册
 * 顺序执行，所以只要本函数在上游 router 挂载之前调用，guard 一定先运行。
 *
 * 之前这些 guard 逐行写在 server-startup.js 的上游挂载行里，上游每次调整该区域
 * 都可能"自动合并成功但 guard 被静默丢掉"，造成权限回归。收敛到这里之后，
 * server-startup.js 的上游挂载行保持原样，合并冲突面只剩一行函数调用。
 * 上游新增 provider 路由时，在 AIBAR_LEGACY_PROVIDER_ROUTES 里补一条即可。
 */
export const AIBAR_LEGACY_PROVIDER_ROUTES = Object.freeze([
    '/api/openai',
    '/api/google',
    '/api/anthropic',
    '/api/novelai',
    '/api/sd',
    '/api/horde',
    '/api/vector',
    '/api/translate',
    '/api/extra/classify',
    '/api/extra/caption',
    '/api/search',
    '/api/assets',
    '/api/data-maid',
    '/api/backends/text-completions',
    '/api/openrouter',
    '/api/nanogpt',
    '/api/backends/kobold',
    '/api/speech',
    '/api/azure',
    '/api/volcengine',
    '/api/minimax',
]);

/**
 * Prevents non-admin users from clearing their account password or submitting
 * oversized passwords that stall synchronous scrypt hashing.
 * @type {import('express').RequestHandler}
 */
export function passwordChangeGuard(request, response, next) {
    if (request.method !== 'POST' || request.user?.profile?.admin) return next();
    const targetHandle = typeof request.body?.handle === 'string' ? request.body.handle.trim() : '';
    if (targetHandle && targetHandle !== request.user?.profile?.handle) {
        return response.status(403).json({ error: '不能修改其他账号的密码' });
    }
    const nextPassword = request.body?.newPassword;
    if (typeof nextPassword !== 'string' || nextPassword.length < 8 || nextPassword.length > 128) {
        return response.status(400).json({ error: '新密码长度需在 8 至 128 位之间' });
    }
    return next();
}

/**
 * Permits authenticated GET /api/extensions/discover for /st-compat/ client
 * extensions (TavernHelper, ST-Prompt-Template, built-in regex) while blocking
 * all mutation/git subroutes (/install, /update, /delete, /move, /branches, etc.)
 * for non-administrators.
 * @type {import('express').RequestHandler}
 */
export function extensionsGuard(request, response, next) {
    if (request.user?.profile?.admin) return next();
    if (request.method === 'GET' && String(request.path || '').replace(/\/+$/, '') === '/discover' && request.user) {
        return next();
    }
    return response.status(403).json({ error: '当前页面请使用 AIBAR 管理员提供的模型服务' });
}

/**
 * @param {import('express').Express} app The Express app to use
 */
export function applyAibarProviderGuards(app) {
    // 密钥管理只允许管理员使用：普通用户走共享模型，不需要接触任何 API Key。
    app.use('/api/secrets', requireAdminMiddleware);
    app.use('/api/users/change-password', passwordChangeGuard);
    // 普通用户在 /st-compat/ 仅允许只读发现已安装扩展，禁止安装/更新/删除/分支切换等 Git 写操作。
    app.use('/api/extensions', extensionsGuard);
    // 阻断普通用户经上游子路由发起任意外部/本地 SSRF 请求，同时保留 /st-compat 所需的本地分词与预设读取。
    app.use('/api/tokenizers/remote', legacyProviderGuard);
    app.use('/api/content/importURL', legacyProviderGuard);
    app.use('/api/content/importUUID', legacyProviderGuard);
    // 普通用户不允许直连各 provider 路由，避免绕过共享模型的凭据与计费。
    for (const route of AIBAR_LEGACY_PROVIDER_ROUTES) {
        app.use(route, legacyProviderGuard);
    }
    // 普通用户的 /generate、/status 等必须走 /api/aibar/models/*，仅保留 /process 提示词后处理。
    app.use('/api/backends/chat-completions', sharedModelGuard);
}
