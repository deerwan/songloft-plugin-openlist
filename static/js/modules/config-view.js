// 视图:服务器管理(Tab 1)
// 职责:渲染服务器列表、服务器下拉选项;不含事件绑定(由 app.js 绑定)

import { fetchServerConfigs, fetchServerConfig, fetchSettings } from './api.js';
import { AppState } from './state.js';
import { showSnackbar, escapeHtml } from './ui.js';

/**
 * 加载服务器配置并刷新两处 UI:配置列表卡片 + 服务器管理页的浏览服务器下拉框
 */
export async function loadServerConfigs() {
    try {
        AppState.servers = await fetchServerConfigs();
    } catch (e) {
        AppState.servers = [];
        showSnackbar('加载服务器列表失败:' + e.message, 'error');
    }
    renderServerList();
    renderBrowseServerSelect();
}

/**
 * 渲染"已配置的服务器"卡片
 */
export function renderServerList() {
    const container = document.getElementById('serverList');
    if (!AppState.servers.length) {
        container.innerHTML = '<div class="empty-state"><span class="material-symbols-outlined">dns</span>暂无服务器,请先添加</div>';
        return;
    }

    container.innerHTML = AppState.servers.map(server => `
        <div class="list-item" data-server="${escapeHtml(server.name)}">
            <div class="list-item-icon">
                <span class="material-symbols-outlined">cloud</span>
            </div>
            <div class="list-item-info">
                <div class="list-item-title">${escapeHtml(server.name)}</div>
                <div class="list-item-subtitle">${escapeHtml(server.url)}</div>
            </div>
            <div class="list-item-trailing">
                <button class="btn-icon" data-action="edit-server" title="修改配置/密码">
                    <span class="material-symbols-outlined">edit</span>
                </button>
                <button class="btn-icon danger" data-action="delete-server" title="删除">
                    <span class="material-symbols-outlined">delete</span>
                </button>
            </div>
        </div>
    `).join('');
}

/**
 * 渲染「服务器管理」页的浏览服务器下拉选项
 */
export function renderBrowseServerSelect() {
    const select = document.getElementById('browseServerSelect');
    select.innerHTML = '<option value="">请选择服务器...</option>' +
        AppState.servers.map(s =>
            `<option value="${escapeHtml(s.name)}">${escapeHtml(s.name)}</option>`
        ).join('');
    // 优先以 AppState 中正在浏览的服务器为准(刷新后不重置),
    // 其次保留下拉框之前的选择(若仍存在)
    const current = AppState.currentServer || select.value;
    if (current && AppState.servers.some(s => s.name === current)) {
        select.value = current;
    }
}

/**
 * 加载全局设置并回显对外地址输入框(失败时静默,不阻断主流程)
 */
export async function loadSettings() {
    try {
        const settings = await fetchSettings();
        const input = document.getElementById('publicHostInput');
        if (input) input.value = settings.publicHost || '';
        const modeSel = document.getElementById('playModeSelect');
        if (modeSel) modeSel.value = settings.playMode === 'stream' ? 'stream' : 'direct';
        const preloadInput = document.getElementById('preloadCountInput');
        if (preloadInput) preloadInput.value = settings.preloadCount !== undefined ? settings.preloadCount : 5;
    } catch (_) { /* ignore */ }
}

/** 打开「修改服务器配置」对话框(不回显密码) */
export async function openServerEditDialog(name) {
    const dialog = document.getElementById('serverEditDialog');
    const nameInput = document.getElementById('editServerName');
    const urlInput = document.getElementById('editServerUrl');
    const userInput = document.getElementById('editServerUsername');
    const passInput = document.getElementById('editServerPassword');
    nameInput.value = name;
    urlInput.value = '';
    userInput.value = '';
    passInput.value = '';
    dialog.classList.add('show');
    try {
        const cfg = await fetchServerConfig(name);
        if (document.getElementById('editServerName').value !== name) return;
        urlInput.value = cfg.url || '';
        userInput.value = cfg.username || '';
    } catch (e) {
        showSnackbar('读取服务器配置失败:' + e.message, 'error');
    }
}

export function closeServerEditDialog() {
    document.getElementById('serverEditDialog').classList.remove('show');
}

export function readServerEditForm() {
    return {
        url: document.getElementById('editServerUrl').value.trim(),
        username: document.getElementById('editServerUsername').value.trim(),
        password: document.getElementById('editServerPassword').value,
    };
}

/**
 * 读取"添加服务器"表单
 */
export function readServerForm() {
    return {
        name: document.getElementById('serverName').value.trim(),
        url: document.getElementById('serverUrl').value.trim(),
        username: document.getElementById('serverUsername').value.trim(),
        password: document.getElementById('serverPassword').value,
    };
}

export function clearServerForm() {
    document.getElementById('serverName').value = '';
    document.getElementById('serverUrl').value = '';
    document.getElementById('serverUsername').value = '';
    document.getElementById('serverPassword').value = '';
}
