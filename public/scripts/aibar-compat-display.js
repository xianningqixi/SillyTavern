/** 兼容页的显示控制。只改变现有节点的布局，不搬动或重建 iframe，避免重置卡片。 */
export function mountAibarCompatibilityDisplay(banner, { storage, cardKey = 'default' } = {}) {
    const chat = document.getElementById('chat');
    const shell = document.getElementById('sheld');
    if (!chat || !shell) return () => {};
    const storageKey = `AIBAR_compat_display:${cardKey}`;
    let saved;
    try { saved = JSON.parse(storage?.getItem(storageKey) || '{}'); } catch { /* 使用默认显示 */ }
    let width = ['standard', 'wide', 'full'].includes(saved?.width) ? saved.width : 'wide';
    let zoom = Number.isFinite(saved?.zoom) ? Math.min(2, Math.max(0.75, saved.zoom)) : 1;
    let focusedMessage = null;
    let previousScroll = 0;
    let scheduled = 0;
    const frames = new Map();
    const listeners = new AbortController();

    const controls = document.createElement('div');
    controls.className = 'aibar-display-controls';
    controls.setAttribute('role', 'group');
    controls.setAttribute('aria-label', '卡片显示设置');
    function button(label, title, callback) {
        const node = document.createElement('button');
        node.type = 'button';
        node.textContent = label;
        node.title = title;
        node.setAttribute('aria-label', title);
        node.addEventListener('click', callback, { signal: listeners.signal });
        controls.append(node);
        return node;
    }
    const widthLabel = document.createElement('label');
    widthLabel.textContent = '宽度 ';
    const widthSelect = document.createElement('select');
    widthSelect.setAttribute('aria-label', '聊天区域宽度');
    for (const [value, label] of [['standard', '标准'], ['wide', '宽屏'], ['full', '铺满']]) {
        widthSelect.add(new Option(label, value));
    }
    widthSelect.value = width;
    widthSelect.addEventListener('change', () => { width = widthSelect.value; apply(); persist(); }, { signal: listeners.signal });
    widthLabel.append(widthSelect);
    controls.append(widthLabel);
    const smaller = button('−', '缩小卡片画面', () => setZoom(zoom - 0.25));
    const percent = button('100%', '恢复卡片画面至 100%', () => setZoom(1));
    percent.className = 'aibar-display-percent';
    const larger = button('＋', '放大卡片画面', () => setZoom(zoom + 0.25));
    const expand = button('展开卡片', '展开卡片', () => setFocus(!focusedMessage));
    expand.setAttribute('aria-pressed', 'false');
    const fullscreen = button('全屏', '全屏显示兼容页', async () => {
        try {
            if (document.fullscreenElement) await document.exitFullscreen();
            else await shell.requestFullscreen();
        } catch {
            hint.textContent = '浏览器未允许全屏，可使用“展开卡片”。';
        }
    });
    fullscreen.hidden = !shell.requestFullscreen;
    const hint = document.createElement('span');
    hint.className = 'aibar-display-hint';
    hint.setAttribute('role', 'status');
    hint.textContent = '放大后可在画面内横向、纵向滚动';
    controls.append(hint);
    banner.append(controls);

    function persist() {
        try { storage?.setItem(storageKey, JSON.stringify({ width, zoom })); } catch { /* 本次显示仍然有效 */ }
    }
    function setZoom(value) {
        zoom = Math.min(2, Math.max(0.75, Math.round(value * 100) / 100));
        apply();
        persist();
    }
    function setFocus(enabled) {
        if (enabled) {
            const candidates = [...frames.keys()].filter(frame => frame.isConnected && frame.getClientRects().length);
            const bounds = chat.getBoundingClientRect();
            const visibleHeight = frame => {
                const rect = frame.getBoundingClientRect();
                return Math.max(0, Math.min(bounds.bottom, rect.bottom) - Math.max(bounds.top, rect.top));
            };
            candidates.sort((a, b) => visibleHeight(b) - visibleHeight(a));
            const frame = candidates[0];
            if (!frame) return;
            focusedMessage = frame.closest('.mes');
            if (!focusedMessage) return;
            previousScroll = chat.scrollTop;
            focusedMessage.classList.add('aibar-focused-message');
        } else {
            focusedMessage?.classList.remove('aibar-focused-message');
            focusedMessage = null;
        }
        document.body.classList.toggle('aibar-card-expanded', Boolean(focusedMessage));
        expand.textContent = focusedMessage ? '恢复聊天' : '展开卡片';
        expand.setAttribute('aria-label', expand.textContent);
        expand.setAttribute('aria-pressed', String(Boolean(focusedMessage)));
        apply();
        chat.scrollTop = focusedMessage ? 0 : previousScroll;
    }
    function onEscape(event) {
        if (event.key === 'Escape' && focusedMessage && !document.fullscreenElement) setFocus(false);
    }
    document.addEventListener('keydown', onEscape, { signal: listeners.signal });
    document.addEventListener('fullscreenchange', () => {
        fullscreen.textContent = document.fullscreenElement ? '退出全屏' : '全屏';
        fullscreen.setAttribute('aria-label', document.fullscreenElement ? '退出全屏' : '全屏显示兼容页');
        queueLayout();
    }, { signal: listeners.signal });

    function queueLayout() {
        if (!scheduled) scheduled = requestAnimationFrame(() => { scheduled = 0; refreshFrames(); });
    }
    function inspectDocument(frame, state) {
        let doc;
        try { doc = frame.contentDocument; } catch { return; }
        if (!doc?.body) return;
        if (state.doc !== doc) {
            state.observer?.disconnect();
            state.doc?.removeEventListener('keydown', onEscape);
            state.doc = doc;
            doc.addEventListener('keydown', onEscape);
            // 卡片可能在 load 之后异步加载 Vue 界面，只观察节点，不干预它的样式/变量。
            state.observer = new MutationObserver(queueLayout);
            state.observer.observe(doc.body, { childList: true, subtree: true });
        }
        // 地牢等固定设计画布会依据 iframe 的视口自动缩放；默认 150px 高度会令字极小。
        frame.classList.toggle('aibar-fixed-viewport', Boolean(doc.querySelector('.ui-viewport .ui-stage')));
    }
    function removeFrame(frame, state) {
        state.observer?.disconnect();
        state.doc?.removeEventListener('keydown', onEscape);
        frame.removeEventListener('load', state.onLoad);
        frame.classList.remove('aibar-card-frame', 'aibar-fixed-viewport');
        frame.style.removeProperty('--aibar-frame-width');
        frame.style.removeProperty('--aibar-frame-height');
        state.surface.classList.remove('aibar-card-surface');
        frames.delete(frame);
    }
    function refreshFrames() {
        if (focusedMessage && !focusedMessage.isConnected) setFocus(false);
        for (const [frame, state] of frames) if (!chat.contains(frame)) removeFrame(frame, state);
        for (const frame of chat.querySelectorAll('.mes_text iframe')) {
            if (!frames.has(frame)) {
                if (frame.id.startsWith('TH-script') || frame.hidden || getComputedStyle(frame).display === 'none') continue;
                const surface = frame.closest('.TH-render') || frame.parentElement;
                const state = { surface, doc: null, observer: null, onLoad: queueLayout };
                frames.set(frame, state);
                frame.addEventListener('load', state.onLoad);
                frame.classList.add('aibar-card-frame');
                surface.classList.add('aibar-card-surface');
            }
            const state = frames.get(frame);
            state.surface.classList.add('aibar-card-surface');
            inspectDocument(frame, state);
            // 固定 iframe 的布局宽度再缩放，避免卡片自身的“适应窗口”抵消用户的放大。
            const baseWidth = state.surface.clientWidth;
            if (baseWidth > 0) frame.style.setProperty('--aibar-frame-width', `${baseWidth}px`);
            frame.style.setProperty('--aibar-frame-height', `${Math.max(240, chat.clientHeight - 48)}px`);
        }
        expand.disabled = frames.size === 0;
    }
    function apply() {
        document.body.dataset.aibarCompatWidth = width;
        shell.style.setProperty('--aibar-card-zoom', String(zoom));
        percent.textContent = `${Math.round(zoom * 100)}%`;
        smaller.disabled = zoom <= 0.75;
        larger.disabled = zoom >= 2;
        queueLayout();
    }
    const resize = new ResizeObserver(queueLayout);
    resize.observe(shell);
    resize.observe(chat);
    const mutations = new MutationObserver(queueLayout);
    mutations.observe(chat, { childList: true, subtree: true });
    window.addEventListener('resize', queueLayout, { signal: listeners.signal });
    apply();
    return () => {
        setFocus(false);
        listeners.abort();
        resize.disconnect();
        mutations.disconnect();
        cancelAnimationFrame(scheduled);
        for (const [frame, state] of frames) removeFrame(frame, state);
        controls.remove();
        shell.style.removeProperty('--aibar-card-zoom');
        delete document.body.dataset.aibarCompatWidth;
    };
}
