// 视图:定时任务(Tab:定时任务)
// 职责:定时任务列表渲染、新建/编辑表单、启用停用/立即执行/删除;事件绑定由 app.js 调用 bindScheduleEvents()

import { fetchSchedules, createSchedule, updateSchedule, deleteSchedule, runSchedule } from './api.js';
import { AppState } from './state.js';
import { showSnackbar, escapeHtml } from './ui.js';
import { attachJob } from './job-view.js';

let schedules = [];
let editingId = '';

function formatTime(ts) {
    if (!ts) return '';
    try {
        return new Date(ts).toLocaleString('zh-CN', { hour12: false });
    } catch (_) {
        return String(ts);
    }
}

function intervalText(minutes) {
    if (minutes >= 60 && minutes % 60 === 0) return `每 ${minutes / 60} 小时`;
    return `每 ${minutes} 分钟`;
}

function actionText(s) {
    if (s.action === 'playlist') {
        const name = s.playlistName || s.name || s.dirName;
        const max = s.maxSongs ? `，最多 ${s.maxSongs} 首` : '';
        return `定期拉取歌单「${name}」${max}`;
    }
    if (s.action === 'copy') {
        return `复制到本地「${s.targetFolder || s.dirName || s.name}」`;
    }
    return '仅入库曲库（在线播放，不复制文件）';
}

function statusText(s) {
    if (s.running || s.lastStatus === 'running') return '正在执行…';
    if (!s.lastStatus) return '尚未运行';
    if (s.lastStatus === 'done') {
        const parts = [];
        parts.push(s.action === 'playlist' ? `歌单 ${s.lastDone} 首` : s.action === 'copy' ? `已复制 ${s.lastDone} 首` : `已入库 ${s.lastDone} 首`);
        if (s.lastSkipped) parts.push(`跳过 ${s.lastSkipped} 首`);
        if (s.lastFailed) parts.push(`失败 ${s.lastFailed} 首`);
        if (s.lastMessage) parts.push(s.lastMessage);
        return '成功：' + parts.join('，');
    }
    if (s.lastStatus === 'failed') return '失败：' + (s.lastError || '未知错误');
    if (s.lastStatus === 'cancelled') return '已取消';
    return s.lastStatus;
}

export function renderScheduleServerSelect() {
    const select = document.getElementById('schedServerSelect');
    if (!select) return;
    const prev = select.value;
    select.innerHTML = '<option value="">请选择服务器...</option>' +
        AppState.servers.map(s =>
            `<option value="${escapeHtml(s.name)}">${escapeHtml(s.name)}</option>`
        ).join('');
    const target = prev || AppState.currentServer || '';
    if (target && AppState.servers.some(s => s.name === target)) select.value = target;
}

export function renderScheduleList() {
    const container = document.getElementById('scheduleList');
    if (!container) return;
    if (!schedules.length) {
        container.innerHTML = '<div class="empty-state"><span class="material-symbols-outlined">schedule</span>暂无定时任务，可在上方新建</div>';
        return;
    }
    container.innerHTML = schedules.map(s => {
        const enabled = !!s.enabled;
        const nextLine = enabled
            ? (s.nextRunAt ? `下次执行：${escapeHtml(formatTime(s.nextRunAt))}` : '')
            : '已停用';
        return `
        <div class="list-item schedule-item" data-schedule="${escapeHtml(s.id)}">
            <div class="list-item-icon">
                <span class="material-symbols-outlined">${s.action === 'playlist' ? 'playlist_play' : 'cloud_download'}</span>
            </div>
            <div class="list-item-info">
                <div class="list-item-title">
                    ${escapeHtml(s.name)}
                    <span class="schedule-tag ${enabled ? 'on' : 'off'}">${enabled ? '已启用' : '已停用'}</span>
                </div>
                <div class="list-item-subtitle">${escapeHtml(s.configName)} · ${escapeHtml(s.path)} · ${escapeHtml(intervalText(s.intervalMinutes))} · ${escapeHtml(actionText(s))}</div>
                <div class="schedule-meta">上次：${escapeHtml(s.lastRunAt ? formatTime(s.lastRunAt) : '从未')}${s.lastRunAt ? ' · ' + escapeHtml(statusText(s)) : ''}</div>
                <div class="schedule-meta">${escapeHtml(nextLine)}</div>
            </div>
            <div class="list-item-trailing schedule-actions">
                <button class="btn-icon" data-action="run-schedule" title="立即执行">
                    <span class="material-symbols-outlined">play_arrow</span>
                </button>
                <button class="btn-icon" data-action="edit-schedule" title="编辑">
                    <span class="material-symbols-outlined">edit</span>
                </button>
                <button class="btn-icon danger" data-action="delete-schedule" title="删除">
                    <span class="material-symbols-outlined">delete</span>
                </button>
                <label class="schedule-switch" title="${enabled ? '点击停用' : '点击启用'}">
                    <input type="checkbox" data-action="toggle-schedule" ${enabled ? 'checked' : ''}>
                </label>
            </div>
        </div>`;
    }).join('');
}

export async function loadSchedules() {
    try {
        const res = await fetchSchedules();
        schedules = Array.isArray(res.schedules) ? res.schedules : [];
    } catch (e) {
        schedules = [];
        showSnackbar('加载定时任务失败:' + e.message, 'error');
    }
    renderScheduleServerSelect();
    renderScheduleList();
}

export function resetScheduleForm() {
    editingId = '';
    const nameEl = document.getElementById('schedName');
    const pathEl = document.getElementById('schedPath');
    const intervalEl = document.getElementById('schedInterval');
    const unitEl = document.getElementById('schedIntervalUnit');
    const actionEl = document.getElementById('schedAction');
    const playlistNameEl = document.getElementById('schedPlaylistName');
    const maxSongsEl = document.getElementById('schedMaxSongs');
    const targetFolderEl = document.getElementById('schedTargetFolder');
    const serverEl = document.getElementById('schedServerSelect');
    if (nameEl) nameEl.value = '';
    if (pathEl) pathEl.value = '';
    if (intervalEl) intervalEl.value = '60';
    if (unitEl) unitEl.value = 'minutes';
    if (actionEl) actionEl.value = 'playlist';
    if (playlistNameEl) playlistNameEl.value = '';
    if (maxSongsEl) maxSongsEl.value = '0';
    if (targetFolderEl) targetFolderEl.value = '';
    if (serverEl) serverEl.value = AppState.currentServer || '';
    syncPlaylistGroup();
    const saveBtn = document.getElementById('addScheduleBtn');
    if (saveBtn) saveBtn.innerHTML = '<span class="material-symbols-outlined">save</span> 保存定时任务';
    const cancelBtn = document.getElementById('cancelScheduleEditBtn');
    if (cancelBtn) cancelBtn.style.display = 'none';
}

function syncPlaylistGroup() {
    const select = document.getElementById('schedAction');
    const action = select ? select.value : 'playlist';
    const playlistGroup = document.getElementById('schedPlaylistGroup');
    if (playlistGroup) playlistGroup.style.display = action === 'playlist' ? '' : 'none';
    const copyGroup = document.getElementById('schedCopyGroup');
    if (copyGroup) copyGroup.style.display = action === 'copy' ? '' : 'none';
}

function readScheduleForm() {
    const unit = document.getElementById('schedIntervalUnit').value;
    const rawInterval = Number(document.getElementById('schedInterval').value);
    const maxRaw = Number(document.getElementById('schedMaxSongs').value);
    const targetFolderEl = document.getElementById('schedTargetFolder');
    return {
        configName: document.getElementById('schedServerSelect').value,
        path: document.getElementById('schedPath').value.trim(),
        action: document.getElementById('schedAction').value,
        targetFolder: targetFolderEl ? targetFolderEl.value.trim() : '',
        playlistName: document.getElementById('schedPlaylistName').value.trim(),
        maxSongs: Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : 0,
        intervalMinutes: unit === 'hours' ? rawInterval * 60 : rawInterval,
        name: document.getElementById('schedName').value.trim(),
    };
}

async function handleSaveSchedule() {
    const form = readScheduleForm();
    if (!form.configName) return showSnackbar('请选择服务器', 'warning');
    if (!form.path) return showSnackbar('请填写远端文件夹路径', 'warning');
    if (!form.path.startsWith('/')) return showSnackbar('路径须以 / 开头，例如 /音乐/周杰伦', 'warning');
    if (!Number.isFinite(form.intervalMinutes) || form.intervalMinutes < 1) {
        return showSnackbar('执行间隔须大于 0', 'warning');
    }
    const btn = document.getElementById('addScheduleBtn');
    btn.disabled = true;
    try {
        if (editingId) {
            await updateSchedule(editingId, form);
            showSnackbar('定时任务已更新', 'success');
        } else {
            await createSchedule(form);
            showSnackbar('定时任务已创建，将在后台按间隔自动执行', 'success');
        }
        resetScheduleForm();
        await loadSchedules();
    } catch (e) {
        showSnackbar('保存失败:' + (e && e.message ? e.message : e), 'error');
    } finally {
        btn.disabled = false;
    }
}

function handleEditSchedule(id) {
    const s = schedules.find(x => x.id === id);
    if (!s) return;
    editingId = s.id;
    document.getElementById('schedServerSelect').value = s.configName;
    document.getElementById('schedPath').value = s.path;
    document.getElementById('schedAction').value = s.action === 'import' ? 'import' : s.action === 'copy' ? 'copy' : 'playlist';
    const targetFolderEl = document.getElementById('schedTargetFolder');
    if (targetFolderEl) targetFolderEl.value = s.targetFolder || '';
    document.getElementById('schedPlaylistName').value = s.playlistName || '';
    document.getElementById('schedMaxSongs').value = String(s.maxSongs || 0);
    const minutes = s.intervalMinutes || 60;
    const useHours = minutes >= 60 && minutes % 60 === 0;
    document.getElementById('schedInterval').value = useHours ? minutes / 60 : minutes;
    document.getElementById('schedIntervalUnit').value = useHours ? 'hours' : 'minutes';
    document.getElementById('schedName').value = s.name || '';
    syncPlaylistGroup();
    document.getElementById('addScheduleBtn').innerHTML = '<span class="material-symbols-outlined">save</span> 保存修改';
    document.getElementById('cancelScheduleEditBtn').style.display = '';
    const formCard = document.getElementById('scheduleFormCard');
    if (formCard && formCard.scrollIntoView) formCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function handleRunSchedule(id) {
    try {
        const res = await runSchedule(id);
        const s = res && res.schedule;
        if (s && s.lastJobId) {
            await attachJob(s.lastJobId);
        } else {
            showSnackbar('已触发同步，稍后刷新查看结果', 'success');
            setTimeout(() => { void loadSchedules(); }, 3000);
        }
        await loadSchedules();
    } catch (e) {
        showSnackbar('执行失败:' + (e && e.message ? e.message : e), 'error');
    }
}

async function handleToggleSchedule(id, enabled) {
    try {
        await updateSchedule(id, { enabled });
        showSnackbar(enabled ? '已启用定时任务' : '已停用定时任务', 'success');
    } catch (e) {
        showSnackbar('操作失败:' + (e && e.message ? e.message : e), 'error');
    }
    await loadSchedules();
}

async function handleDeleteSchedule(id) {
    const s = schedules.find(x => x.id === id);
    const name = s ? s.name : id;
    if (!confirm(`确定删除定时任务「${name}」?`)) return;
    try {
        await deleteSchedule(id);
        if (editingId === id) resetScheduleForm();
        showSnackbar('已删除', 'success');
    } catch (e) {
        showSnackbar('删除失败:' + (e && e.message ? e.message : e), 'error');
    }
    await loadSchedules();
}

export function bindScheduleEvents() {
    const form = document.getElementById('schedAction');
    if (form) form.addEventListener('change', syncPlaylistGroup);
    const saveBtn = document.getElementById('addScheduleBtn');
    if (saveBtn) saveBtn.addEventListener('click', handleSaveSchedule);
    const cancelBtn = document.getElementById('cancelScheduleEditBtn');
    if (cancelBtn) cancelBtn.addEventListener('click', resetScheduleForm);

    const list = document.getElementById('scheduleList');
    if (!list) return;
    list.addEventListener('click', e => {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        const row = btn.closest('[data-schedule]');
        if (!row) return;
        const id = row.dataset.schedule;
        const action = btn.dataset.action;
        if (action === 'run-schedule') handleRunSchedule(id);
        else if (action === 'edit-schedule') handleEditSchedule(id);
        else if (action === 'delete-schedule') handleDeleteSchedule(id);
    });
    list.addEventListener('change', e => {
        const box = e.target.closest('input[data-action="toggle-schedule"]');
        if (!box) return;
        const row = box.closest('[data-schedule]');
        if (row) handleToggleSchedule(row.dataset.schedule, box.checked);
    });
}
