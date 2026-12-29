// API 层 — 所有网络请求集中在此文件
// 分两类:
//   1. 插件自身路由(相对路径,由插件后端处理)
//   2. 主程序 Core API(window.location.origin + /api/v1/...,需 Bearer 认证)

// ---------- 认证 ----------
export function getAuthHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    try {
        const token = SongloftPlugin.getAuthToken();
        if (token) headers['Authorization'] = 'Bearer ' + token;
    } catch (_) { /* 非宿主环境调试时忽略 */ }
    return headers;
}

// ---------- 插件自身路由 ----------
// 主程序对 /api/v1/jsplugin/* 路由要求 Bearer 认证,必须携带认证头,否则 401
export async function pluginFetch(path, options) {
    const opts = options || {};
    opts.headers = Object.assign({}, getAuthHeaders(), opts.headers || {});
    const res = await fetch(path, opts);
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch (_) { data = text; }
    if (!res.ok) {
        const msg = (data && data.error) ? data.error : `请求失败 (${res.status})`;
        throw new Error(msg);
    }
    return data;
}

// 服务器配置 CRUD
export function fetchServerConfigs() {
    return pluginFetch('./lists');
}

export function addServerConfig(config) {
    return pluginFetch('./lists', {
        method: 'POST',
        body: JSON.stringify(config)
    });
}

export function fetchServerConfig(name) {
    return pluginFetch('./lists/' + encodeURIComponent(name) + '/config');
}

export function updateServerConfig(name, patch) {
    return pluginFetch('./lists/' + encodeURIComponent(name), {
        method: 'PUT',
        body: JSON.stringify(patch)
    });
}

export function deleteServerConfig(name) {
    return pluginFetch('./lists/' + encodeURIComponent(name), { method: 'DELETE' });
}

export function testServerConnection(config) {
    return pluginFetch('./test', {
        method: 'POST',
        body: JSON.stringify(config)
    });
}

// 全局设置(对外地址)
export function fetchSettings() {
    return pluginFetch('./settings');
}

export function saveSettings(settings) {
    return pluginFetch('./settings', {
        method: 'POST',
        body: JSON.stringify(settings)
    });
}

// 目录浏览
export function fetchDirectoryItems(serverName, path) {
    const q = 'path=' + encodeURIComponent(path || '/');
    return pluginFetch(`./lists/${encodeURIComponent(serverName)}/items?${q}`);
}

// ---------- 后台任务(文件夹入库 / 建歌单 / 复制到本地) ----------
// 任务在插件后端逐步推进,前端轮询进度;单次请求不会因为大文件夹而超时

export function startJob(payload) {
    return pluginFetch('./jobs', {
        method: 'POST',
        body: JSON.stringify(payload)
    });
}

export function fetchJob(jobId) {
    return pluginFetch('./jobs/' + encodeURIComponent(jobId));
}

export function cancelJob(jobId) {
    return pluginFetch('./jobs/' + encodeURIComponent(jobId) + '/cancel', { method: 'POST', body: '{}' });
}

// ---------- 定时任务(定期自动扫描文件夹入库/复制到本地) ----------

export function fetchSchedules() {
    return pluginFetch('./schedules');
}

export function createSchedule(payload) {
    return pluginFetch('./schedules', {
        method: 'POST',
        body: JSON.stringify(payload)
    });
}

export function updateSchedule(id, patch) {
    return pluginFetch('./schedules/' + encodeURIComponent(id), {
        method: 'PUT',
        body: JSON.stringify(patch)
    });
}

export function deleteSchedule(id) {
    return pluginFetch('./schedules/' + encodeURIComponent(id), { method: 'DELETE' });
}

export function runSchedule(id) {
    return pluginFetch('./schedules/' + encodeURIComponent(id) + '/run', { method: 'POST', body: '{}' });
}

// 预加载(接下来 N 首的直链与封面预热到插件内存,并返回直链供页面预取)
export function preloadTracks(configName, paths, count) {
    return pluginFetch('./api/preload', {
        method: 'POST',
        body: JSON.stringify({ configName, paths, count })
    });
}

export function fetchPreloadStatus() {
    return pluginFetch('./api/preload/status');
}

// 待压缩的超大 PNG 封面清单(插件页后台用 canvas 压缩后回传)
export function fetchPendingCovers() {
    return pluginFetch('./api/cover/pending');
}

// 浏览器原生 canvas 压缩后的封面回传插件缓存
export function uploadCoverCache(configName, path, mime, base64) {
    return pluginFetch('./api/cover-cache', {
        method: 'POST',
        body: JSON.stringify({ configName, path, mime, data: base64 })
    });
}

// ---------- 主程序 Core API ----------

// 拉取全部普通歌单(分页)
export async function fetchPlaylists() {
    const playlists = [];
    const limit = 100;
    let offset = 0;

    for (;;) {
        const res = await fetch(
            window.location.origin + `/api/v1/playlists?type=normal&limit=${limit}&offset=${offset}`,
            { headers: getAuthHeaders() }
        );
        if (!res.ok) throw new Error(await res.text());
        const data = await res.json();
        const page = Array.isArray(data.playlists) ? data.playlists : [];
        playlists.push(...page);
        offset += page.length;
        if (page.length < limit) break;
    }
    return playlists;
}
