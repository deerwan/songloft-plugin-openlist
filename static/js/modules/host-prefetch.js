// 宿主播放器下一首预热:插件页运行在 Songloft 宿主 webview/iframe 内时,
// 通过 window.SongloftPlugin.player.onStateChange 订阅宿主播放队列,
// 对下一首调用宿主原生 GET /api/v1/songs/{id}/play?prefetch=1(异步拉入宿主媒体缓存),
// 让主播放器点「下一首」时直接从本地缓存起播。独立浏览器标签打开时自动跳过。

let lastPrefetchId = 0;
let lastPrefetchAt = 0;

function computeNextIndex(state) {
    if (!state || !Array.isArray(state.queue) || !state.queue.length) return -1;
    const idx = Number(state.current_index);
    if (!Number.isFinite(idx) || idx < 0 || idx >= state.queue.length) return -1;
    const mode = state.play_mode || 'order';
    if (mode === 'random') return -1;
    if (mode === 'single' || mode === 'singlePlay') return idx;
    return (idx + 1) % state.queue.length;
}

export function initHostPrefetch() {
    const sp = typeof window !== 'undefined' ? window.SongloftPlugin : null;
    const player = sp && sp.player;
    if (!player || typeof player.onStateChange !== 'function') return;
    try {
        player.onStateChange(state => {
            try {
                const nextIdx = computeNextIndex(state);
                if (nextIdx < 0) return;
                const next = state.queue[nextIdx];
                const id = next && Number(next.id);
                if (!id) return;
                const now = Date.now();
                if (lastPrefetchId === id && now - lastPrefetchAt < 120000) return;
                const token = typeof sp.getAuthToken === 'function' ? sp.getAuthToken() : '';
                if (!token) return;
                lastPrefetchId = id;
                lastPrefetchAt = now;
                fetch(`${window.location.origin}/api/v1/songs/${id}/play?prefetch=1`, {
                    headers: { Authorization: 'Bearer ' + token },
                }).catch(() => {});
            } catch (_) { /* 宿主队列结构变化时忽略 */ }
        });
    } catch (_) { /* 宿主不支持播放器能力时忽略 */ }
}
