// 应用入口 — Tab 切换、事件绑定与导入流程
// 由 builder 以本文件为入口,将 modules/ 下的模块一并打包为 app.bundle.js

import {
    addServerConfig, updateServerConfig, deleteServerConfig, testServerConnection,
    fetchPlaylists, saveSettings,
} from './modules/api.js';
import { AppState, toggleItemSelection, getSelectedItems, getSelectionCounts, parentPath, getRememberedBrowse, clearRememberedBrowse } from './modules/state.js';
import { showSnackbar, escapeHtml } from './modules/ui.js';
import { startJob, resumeJob, bindJobEvents } from './modules/job-view.js';
import {
    loadServerConfigs, readServerForm, clearServerForm, loadSettings,
    openServerEditDialog, closeServerEditDialog, readServerEditForm,
} from './modules/config-view.js';
import { loadSchedules, bindScheduleEvents, resetScheduleForm } from './modules/schedule-view.js';
import {
    loadDirectory, renderBrowserList, updateBrowserChrome, updateSelectionBar, setSelectMode,
    setViewMode, updateViewToggleBtn, toggleSelectAll,
} from './modules/browser-view.js';
import { initPlayer, playFromList, startPendingCoverCompressor } from './modules/player.js';
import { initHostPrefetch } from './modules/host-prefetch.js';

// ---------- Tab 切换 ----------
function switchTab(tabId) {
    document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
    document.querySelectorAll('.tab-item').forEach(el => el.classList.remove('active'));
    const content = document.getElementById('tab-' + tabId);
    if (content) content.classList.add('active');
    const tabBtn = document.querySelector(`.tab-item[data-tab="${tabId}"]`);
    if (tabBtn) tabBtn.classList.add('active');
    // 切到定时任务页时刷新列表与服务器下拉
    if (tabId === 'schedules') loadSchedules();
}

// ---------- 服务器管理动作 ----------
async function handleAddServer() {
    const form = readServerForm();
    if (!form.name) return showSnackbar('请填写配置名称', 'warning');
    if (!form.url) return showSnackbar('请填写服务器地址', 'warning');
    if (!/^https?:\/\//i.test(form.url)) return showSnackbar('地址须以 http:// 或 https:// 开头', 'warning');

    const btn = document.getElementById('addServerBtn');
    btn.disabled = true;
    try {
        await addServerConfig(form);
        clearServerForm();
        await loadServerConfigs();
        showSnackbar('服务器已保存', 'success');
    } catch (e) {
        showSnackbar('保存失败:' + e.message, 'error');
    } finally {
        btn.disabled = false;
    }
}

async function handleTestServer() {
    const form = readServerForm();
    if (!form.url) return showSnackbar('请先填写服务器地址', 'warning');

    const btn = document.getElementById('testServerBtn');
    btn.disabled = true;
    try {
        const result = await testServerConnection(form);
        if (result.success) {
            showSnackbar(`连接成功,根目录共 ${result.count} 项`, 'success');
        } else if (result.error && /guest user is disabled/i.test(result.error)) {
            showSnackbar('该服务器未开放游客访问,请填写用户名和密码', 'error');
        } else {
            showSnackbar('连接失败:' + (result.error || '未知错误'), 'error');
        }
    } catch (e) {
        showSnackbar('连接失败:' + e.message, 'error');
    } finally {
        btn.disabled = false;
    }
}

async function handleDeleteServer(serverName) {
    if (!confirm(`确定删除服务器「${serverName}」?\n已入库的歌曲将无法播放。`)) return;
    try {
        await deleteServerConfig(serverName);
        // 若正在浏览该服务器,清空浏览状态
        if (AppState.currentServer === serverName) {
            AppState.currentServer = '';
            AppState.currentPath = '/';
            AppState.items = [];
            renderBrowserList();
            updateBrowserChrome();
        }
        // 清除指向已删服务器的记忆,避免下次启动恢复到不存在的服务器
        if (getRememberedBrowse().server === serverName) clearRememberedBrowse();
        await loadServerConfigs();
        showSnackbar('已删除', 'success');
    } catch (e) {
        showSnackbar('删除失败:' + e.message, 'error');
    }
}

async function handleConfirmEditServer() {
    const name = document.getElementById('editServerName').value.trim();
    const form = readServerEditForm();
    if (!name) return showSnackbar('缺少配置名称', 'warning');
    if (!form.url) return showSnackbar('请填写服务器地址', 'warning');
    if (!/^https?:\/\//i.test(form.url)) return showSnackbar('地址须以 http:// 或 https:// 开头', 'warning');
    const btn = document.getElementById('confirmEditServerBtn');
    btn.disabled = true;
    try {
        const patch = { url: form.url, username: form.username };
        if (form.password) patch.password = form.password;
        await updateServerConfig(name, patch);
        closeServerEditDialog();
        await loadServerConfigs();
        showSnackbar(form.password ? '服务器配置与密码已更新' : '服务器配置已更新', 'success');
    } catch (e) {
        showSnackbar('修改失败:' + e.message, 'error');
    } finally {
        btn.disabled = false;
    }
}

// ---------- 全局设置动作 ----------
function handleAutoFillPublicHost() {
    // autoFill:浏览器当前访问地址大概率就是音箱可达的宿主地址,
    // 只填入输入框不自动保存(反代/异网访问时 origin 可能并非音箱视角),由用户确认后保存。
    const origin = window.location.origin || `${window.location.protocol}//${window.location.host}`;
    if (!origin || origin === 'null') {
        return showSnackbar('未检测到浏览器地址', 'warning');
    }
    document.getElementById('publicHostInput').value = origin;
    const isLoopback = /localhost|127\.0\.0\.1|\[::1\]|(^|:)::1$/.test(origin);
    if (isLoopback) {
        showSnackbar('已填入,但 localhost/127.0.0.1 仅限本机,音箱无法访问', 'warning');
    } else {
        showSnackbar('已填入当前访问地址,确认后点保存');
    }
}

async function handleSavePlayMode() {
    const select = document.getElementById('playModeSelect');
    const playMode = select ? select.value : 'direct';
    const btn = document.getElementById('savePlayModeBtn');
    btn.disabled = true;
    try {
        await saveSettings({ playMode });
        showSnackbar(playMode === 'stream' ? '已切换为经插件对外流播放' : '已切换为直连 OpenList 直链播放', 'success');
    } catch (e) {
        showSnackbar('保存失败:' + e.message, 'error');
    } finally {
        btn.disabled = false;
    }
}

async function handleSavePreloadCount() {
    const input = document.getElementById('preloadCountInput');
    const n = Number(input.value);
    if (!Number.isInteger(n) || n < 0 || n > 20) {
        return showSnackbar('预加载数量须为 0~20 的整数', 'warning');
    }
    const btn = document.getElementById('savePreloadBtn');
    btn.disabled = true;
    try {
        await saveSettings({ preloadCount: n });
        showSnackbar(n ? `已设置预加载 ${n} 首` : '已关闭预加载', 'success');
    } catch (e) {
        showSnackbar('保存失败:' + e.message, 'error');
    } finally {
        btn.disabled = false;
    }
}

async function handleSavePublicHost() {
    const input = document.getElementById('publicHostInput');
    const publicHost = input.value.trim();
    if (publicHost && !/^https?:\/\//i.test(publicHost)) {
        return showSnackbar('地址须以 http:// 或 https:// 开头', 'warning');
    }
    const btn = document.getElementById('savePublicHostBtn');
    btn.disabled = true;
    try {
        await saveSettings({ publicHost });
        showSnackbar(publicHost ? '对外地址已保存' : '对外地址已清空(回退自动推导)', 'success');
    } catch (e) {
        showSnackbar('保存失败:' + e.message, 'error');
    } finally {
        btn.disabled = false;
    }
}

// ---------- 浏览动作 ----------
function handleItemClick(itemId, itemType) {
    // 多选模式下文件与文件夹都只是切换选中(文件夹=整夹参与入库/复制)
    if (AppState.selectMode) {
        toggleItemSelection(itemId);
        renderBrowserList();
        updateSelectionBar();
        return;
    }
    if (itemType === 'directory') {
        loadDirectory(AppState.currentServer, itemId);
        return;
    }
    // 文件:直接播放(队列=当前目录全部音频)
    const files = AppState.items.filter(i => i.type === 'file');
    playFromList(files, itemId, AppState.currentServer);
}

// ---------- 任务流程(整文件夹入库 / 建歌单 / 复制到本地) ----------
/** 把浏览器条目转成任务入参(目录由后端递归展开) */
function toJobItems(items) {
    return items.map(i => ({
        path: i.id,
        name: i.name,
        type: i.type,
        size: i.size || 0,
    }));
}

function describeSelection(counts) {
    const parts = [];
    if (counts.dirs) parts.push(`${counts.dirs} 个文件夹`);
    if (counts.files) parts.push(`${counts.files} 首音频`);
    return parts.join('、');
}

function startJobError(prefix, e) {
    showSnackbar(prefix + (e && e.message ? e.message : e), 'error');
}

async function handleDirectImport() {
    const items = getSelectedItems();
    if (!items.length) return showSnackbar('请先选择音频文件或文件夹', 'warning');
    try {
        await startJob({ type: 'import', configName: AppState.currentServer, items: toJobItems(items) });
        setSelectMode(false);
    } catch (e) {
        startJobError('入库失败:', e);
    }
}

async function openPlaylistDialog() {
    const items = getSelectedItems();
    if (!items.length) return showSnackbar('请先选择音频文件或文件夹', 'warning');

    const select = document.getElementById('playlistTarget');
    select.disabled = true;
    select.innerHTML = '<option value="__new__">新建歌单</option>';
    document.getElementById('playlistDialog').classList.add('show');

    try {
        const playlists = await fetchPlaylists();
        select.innerHTML = '<option value="__new__">新建歌单</option>' +
            playlists.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('');
    } catch (e) {
        showSnackbar('加载歌单失败:' + e.message, 'error');
    } finally {
        select.disabled = false;
    }
}

async function handleConfirmPlaylist() {
    const items = getSelectedItems();
    if (!items.length) {
        document.getElementById('playlistDialog').classList.remove('show');
        return showSnackbar('请先选择音频文件或文件夹', 'warning');
    }
    const target = document.getElementById('playlistTarget');
    const isNew = target.value === '__new__';
    const name = document.getElementById('playlistName').value.trim();
    if (isNew && !name) return showSnackbar('请输入歌单名称', 'warning');

    document.getElementById('playlistDialog').classList.remove('show');
    const payload = { type: 'playlist', configName: AppState.currentServer, items: toJobItems(items) };
    if (isNew) {
        payload.playlistName = name;
    } else {
        payload.playlistId = Number(target.value);
        payload.playlistName = (target.options[target.selectedIndex] || {}).textContent || '';
    }
    try {
        await startJob(payload);
        setSelectMode(false);
    } catch (e) {
        startJobError('导入失败:', e);
    }
}

/** 复制到本地时的默认目标文件夹名:单选文件夹取其名,否则用 OpenList_<服务器> */
function defaultTargetFolder(items) {
    if (items.length === 1 && items[0].type === 'directory') return items[0].name;
    return `OpenList_${AppState.currentServer}`;
}

function openCopyDialog() {
    const items = getSelectedItems();
    if (!items.length) return showSnackbar('请先选择音频文件或文件夹', 'warning');
    document.getElementById('copyTargetFolder').value = defaultTargetFolder(items);
    document.getElementById('copyDialog').classList.add('show');
}

async function handleConfirmCopy() {
    const items = getSelectedItems();
    if (!items.length) {
        document.getElementById('copyDialog').classList.remove('show');
        return showSnackbar('请先选择音频文件或文件夹', 'warning');
    }
    const targetFolder = document.getElementById('copyTargetFolder').value.trim();
    if (!targetFolder) return showSnackbar('请输入目标文件夹名', 'warning');
    document.getElementById('copyDialog').classList.remove('show');
    try {
        await startJob({
            type: 'copy',
            configName: AppState.currentServer,
            items: toJobItems(items),
            targetFolder,
        });
        setSelectMode(false);
    } catch (e) {
        startJobError('复制失败:', e);
    }
}

// ---------- 事件绑定 ----------
function bindEvents() {
    // 迷你播放器控件
    initPlayer();
    // 后台任务对话框/横幅
    bindJobEvents();

    // Tab Bar
    document.querySelectorAll('.tab-item').forEach(btn => {
        btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // AppBar 刷新:保留正在浏览的服务器与路径,仅当该服务器已不存在时才清空
    document.getElementById('refreshBtn').addEventListener('click', async () => {
        await loadServerConfigs();
        if (AppState.currentServer) {
            if (AppState.servers.some(s => s.name === AppState.currentServer)) {
                // 服务器仍存在:原地重载当前目录
                loadDirectory(AppState.currentServer, AppState.currentPath);
            } else {
                // 服务器已被删除:重置浏览状态
                AppState.currentServer = '';
                AppState.currentPath = '/';
                AppState.items = [];
                renderBrowserList();
                updateBrowserChrome();
                clearRememberedBrowse();
            }
        }
        showSnackbar('已刷新');
    });

    // 视图切换(列表 / 网格)
    document.getElementById('viewToggleBtn').addEventListener('click', () => {
        setViewMode(AppState.viewMode === 'grid' ? 'list' : 'grid');
    });

    // 面包屑导航:点击任意分段跳到对应目录
    document.getElementById('browserPathDisplay').addEventListener('click', e => {
        const seg = e.target.closest('.breadcrumb-seg[data-path]');
        if (!seg || seg.classList.contains('current')) return;
        if (AppState.currentServer) {
            loadDirectory(AppState.currentServer, seg.dataset.path);
        }
    });

    // 服务器管理
    document.getElementById('addServerBtn').addEventListener('click', handleAddServer);
    document.getElementById('testServerBtn').addEventListener('click', handleTestServer);
    document.getElementById('savePublicHostBtn').addEventListener('click', handleSavePublicHost);
    document.getElementById('autoFillPublicHostBtn').addEventListener('click', handleAutoFillPublicHost);
    document.getElementById('savePlayModeBtn').addEventListener('click', handleSavePlayMode);
    document.getElementById('savePreloadBtn').addEventListener('click', handleSavePreloadCount);
    document.getElementById('cancelEditServerBtn').addEventListener('click', closeServerEditDialog);
    document.getElementById('confirmEditServerBtn').addEventListener('click', handleConfirmEditServer);
    // 定时任务页
    bindScheduleEvents();

    // 服务器列表:编辑与删除按钮(事件委托)
    document.getElementById('serverList').addEventListener('click', e => {
        const row = e.target.closest('[data-server]');
        if (!row) return;
        const editBtn = e.target.closest('[data-action="edit-server"]');
        if (editBtn) return openServerEditDialog(row.dataset.server);
        const deleteBtn = e.target.closest('[data-action="delete-server"]');
        if (deleteBtn) handleDeleteServer(row.dataset.server);
    });

    // 服务器管理页:浏览服务器下拉选择,选定后直接切到浏览页
    document.getElementById('browseServerSelect').addEventListener('change', e => {
        const name = e.target.value;
        if (!name) return;
        switchTab('browser');
        loadDirectory(name, '/');
    });

    // 浏览页:返回上一级
    document.getElementById('browserUpBtn').addEventListener('click', () => {
        if (AppState.currentPath !== '/') {
            loadDirectory(AppState.currentServer, parentPath(AppState.currentPath));
        }
    });

    // 浏览页:多选开关
    document.getElementById('toggleSelectModeBtn').addEventListener('click', () => {
        setSelectMode(!AppState.selectMode);
    });

    // 浏览页:条目点击与复选框(事件委托,兼容列表与网格两种形态)
    const browserList = document.getElementById('browserList');
    browserList.addEventListener('click', e => {
        const checkbox = e.target.closest('input[type="checkbox"]');
        if (checkbox) {
            e.stopPropagation();
            toggleItemSelection(checkbox.dataset.itemId);
            renderBrowserList();
            updateSelectionBar();
            return;
        }
        const row = e.target.closest('[data-item-id][data-item-type]');
        if (row) handleItemClick(row.dataset.itemId, row.dataset.itemType);
    });

    // FAB 多选操作栏
    document.getElementById('fabCancelBtn').addEventListener('click', () => setSelectMode(false));
    document.getElementById('fabSelectAllBtn').addEventListener('click', toggleSelectAll);
    document.getElementById('fabImportBtn').addEventListener('click', handleDirectImport);
    document.getElementById('fabPlaylistBtn').addEventListener('click', openPlaylistDialog);
    document.getElementById('fabCopyBtn').addEventListener('click', openCopyDialog);
    document.getElementById('cancelCopyBtn').addEventListener('click', () => {
        document.getElementById('copyDialog').classList.remove('show');
    });
    document.getElementById('confirmCopyBtn').addEventListener('click', handleConfirmCopy);

    // 歌单对话框
    document.getElementById('cancelPlaylistBtn').addEventListener('click', () => {
        document.getElementById('playlistDialog').classList.remove('show');
    });
    document.getElementById('confirmPlaylistBtn').addEventListener('click', handleConfirmPlaylist);
    document.getElementById('playlistTarget').addEventListener('change', e => {
        const isNew = e.target.value === '__new__';
        document.getElementById('playlistNameGroup').style.display = isNew ? '' : 'none';
    });
}

// ---------- 启动 ----------
document.addEventListener('DOMContentLoaded', async () => {
    bindEvents();
    updateViewToggleBtn();
    await loadServerConfigs();
    await loadSettings();
    resetScheduleForm();
    await restoreLastBrowse();
    // 只有一台服务器且无浏览记忆时直接加载,免去手动选择步骤
    if (!AppState.currentServer && AppState.servers.length === 1) {
        loadDirectory(AppState.servers[0].name, '/');
    }
    // 接上上次未结束的后台任务(刷新页面/切走再回来)
    await resumeJob();
    // 空闲时后台预压缩待处理的大 PNG 封面(结果持久化,主界面/其他客户端直接命中)
    setTimeout(() => { void startPendingCoverCompressor(); }, 2500);
    // 插件页在宿主内时,订阅宿主播放队列并预热下一首到宿主媒体缓存
    initHostPrefetch();
});

/**
 * 恢复上次浏览的服务器与路径(记忆功能):
 * 仅当记忆的服务器仍存在时才自动加载,否则静默忽略。
 */
async function restoreLastBrowse() {
    const remembered = getRememberedBrowse();
    if (!remembered.server) return;
    if (!AppState.servers.some(s => s.name === remembered.server)) {
        clearRememberedBrowse();
        return;
    }
    await loadDirectory(remembered.server, remembered.path || '/');
}
