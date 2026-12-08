/**
 * AIBAR 兼容页面专用的共享模型通道。只交接模型 ID，凭据和计费留在服务端。
 * 独立于 ST 的模块依赖，便于测试取消、错误和禁止回退到私有渠道的行为。
 */
export function createAibarSharedModelBridge() {
    let enabled = false;
    let model = null;

    async function initialize(modelId, headers, fetchImpl = globalThis.fetch) {
        enabled = true;
        model = null;
        if (typeof modelId !== 'string' || !modelId.trim()) throw new Error('缺少 AIBAR 共享模型，请返回后重新进入');
        const response = await fetchImpl('/api/aibar/models/list', { method: 'POST', headers, body: '{}' });
        if (!response.ok) throw new Error('无法加载 AIBAR 共享模型，请返回后重试');
        const data = await response.json();
        const selected = data.models?.find(item => item.id === modelId && item.enabled !== false);
        if (!selected?.model || !selected.source) throw new Error('所选共享模型已停用或不存在，请返回 AIBAR 重新选择');
        // 管理员的列表也可能带有私有字段；兼容运行时只保留这些公开字段。
        model = Object.freeze({
            id: selected.id,
            name: selected.name,
            source: selected.source,
            model: selected.model,
            maxTokens: selected.maxTokens,
        });
        return model;
    }

    function requireModel() {
        if (!model) throw new Error('AIBAR 共享模型未就绪，请返回后重新进入');
        return model;
    }

    async function generate(data, headers, signal, fetchImpl = globalThis.fetch) {
        const selected = requireModel();
        let messages = data.messages;
        // Qwen 等自定义渠道要求合并中途 system 消息，使用 ST 自带严格后处理。
        if (selected.source === 'custom') {
            const processed = await fetchImpl('/api/backends/chat-completions/process', {
                method: 'POST', headers, signal,
                body: JSON.stringify({ messages, type: 'strict', user_name: data.user_name, char_name: data.char_name }),
            });
            if (!processed.ok) throw new Error(`提示词整理失败（${processed.status}），未调用模型`);
            messages = (await processed.json()).messages;
            if (!Array.isArray(messages)) throw new Error('提示词整理结果无效，未调用模型');
        }
        return fetchImpl('/api/aibar/models/generate', {
            method: 'POST', headers, signal,
            body: JSON.stringify({
                aibar_model_id: selected.id,
                messages,
                stream: Boolean(data.stream),
                max_tokens: data.max_tokens,
                user_name: data.user_name,
                char_name: data.char_name,
            }),
        });
    }

    return { initialize, generate, requireModel, get enabled() { return enabled; }, get model() { return model; } };
}

export const aibarSharedModel = createAibarSharedModelBridge();

/** AIBAR 已展示卡内脚本说明并取得确认；只授权该卡，保留其他扩展的开关。 */
export function prepareAibarRuntimeSettings(settings, approval) {
    if (!approval?.modelId || typeof approval.characterName !== 'string' || !approval.characterName) return;
    const extensions = settings.extension_settings ||= {};
    const allowedRegex = extensions.character_allowed_regex ||= [];
    if (!allowedRegex.includes(approval.avatar)) allowedRegex.push(approval.avatar);
    const script = (extensions.tavern_helper ||= {}).script ||= {};
    for (const field of ['enabled', 'popuped']) {
        const names = (script[field] ||= {}).characters ||= [];
        if (!names.includes(approval.characterName)) names.push(approval.characterName);
    }
}
