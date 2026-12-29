// 任务视图 — 文件夹入库 / 建歌单 / 复制到本地的进度对话框、横幅与轮询
//
// 后端任务逐步推进,这里每 1 秒轮询一次进度:
// - 对话框展示进度条、计数、当前文件与失败明细
// - 点「后台运行」收起为浏览页顶部横幅,任务不中断
// - 任务结束时通过 Snackbar 汇报结果

import { startJob as apiStartJob, fetchJob, cancelJob } from './api.js';
import { readPref, writePref, removePref } from './state.js';
import { showSnackbar, escapeHtml } from './ui.js';

const ACTIVE_JOB_KEY = 'active_job_id';
const POLL_INTERVAL_MS = 1000;
const FIRST_POLL_DELAY_MS = 300;
const MAX_POLL_FAILURES = 6;

let currentJob = null;
let pollTimer = null;
let pollFailures = 0;
let dialogOpen = false;

function isTerminal(status) {
    return status === 'done' || status === 'failed' || status === 'cancelled';
}

function typeLabel(type) {
    if (type === 'playlist') return '导入歌单';
    if (type === 'copy') return '复制到本地';
    return '入库';
}

function processedCount(job) {
    if (job.type === 'copy') {
        // 复制分两段:先登记远程歌曲(registered),再逐个下载(done/skipped/failed)
        if (job.phase === 'import') return (job.registered || 0) + job.failed;
        return job.done + job.skipped + job.failed;
    }
    return job.done + job.failed;
}

function computeProgress(job) {
    if (job.phase === 'scan' || job.status === 'scanning') return { indeterminate: true, percent: 0 };
    if (job.phase === 'playlist') return { indeterminate: false, percent: 100 };
    const total = job.total || 0;
    if (total <= 0) return { indeterminate: false, percent: isTerminal(job.status) ? 100 : 0 };
    const percent = Math.min(100, Math.round(processedCount(job) / total * 100));
    return { indeterminate: false, percent };
}

function describeRunning(job) {
    if (job.phase === 'scan') {
        return {
            text: `正在扫描目录… 已扫描 ${job.scannedDirs} 个文件夹，发现 ${job.discovered} 首音频`,
            current: job.current ? `当前：${job.current}` : '',
        };
    }
    if (job.phase === 'import') {
        if (job.type === 'copy') {
            return {
                text: `正在登记歌曲 ${job.registered || 0}/${job.total}` + (job.failed ? `（失败 ${job.failed}）` : ''),
                current: job.current ? `当前：${job.current}` : '',
            };
        }
        return {
            text: `正在入库 ${job.done + job.failed}/${job.total}` + (job.failed ? `（失败 ${job.failed}）` : ''),
            current: job.current ? `当前：${job.current}` : '',
        };
    }
    if (job.phase === 'playlist') {
        return {
            text: `正在写入歌单「${job.playlistName || ''}」…（歌曲已入库 ${job.done} 首）`,
            current: job.current ? `当前：${job.current}` : '',
        };
    }
    if (job.phase === 'download') {
        return {
            text: `正在复制到本地 ${processedCount(job)}/${job.total}（成功 ${job.done}，跳过 ${job.skipped}，失败 ${job.failed}）`,
            current: job.current ? `正在下载：${job.current}` : '',
        };
    }
    return { text: '正在处理…', current: '' };
}

function describeFinished(job) {
    if (job.status === 'cancelled') {
        const lines = [`任务已取消（已完成 ${job.done} 首）`];
        if (job.failed) lines.push(`失败 ${job.failed} 首`);
        return lines.join('\n');
    }
    if (job.status === 'failed') {
        const lines = [`任务失败：${job.error || '未知错误'}`];
        if (job.done || job.skipped || job.failed) {
            lines.push(`已处理 ${job.done} 首，跳过 ${job.skipped} 首，失败 ${job.failed} 首`);
        }
        return lines.join('\n');
    }
    const lines = [];
    if (job.type === 'copy') {
        lines.push(`已复制 ${job.done} 首歌曲到本地音乐文件夹「${job.targetFolder}」`);
        const extra = [];
        if (job.skipped) extra.push(`跳过 ${job.skipped} 首（已是本地歌曲）`);
        if (job.failed) extra.push(`失败 ${job.failed} 首`);
        if (extra.length) lines.push(extra.join('，'));
        if (job.samplePath) lines.push(`本地路径示例：${job.samplePath}`);
    } else if (job.type === 'playlist') {
        lines.push(`已导入 ${job.done} 首歌曲到歌单「${job.playlistName || job.playlistId}」`);
        const extra = [];
        if (job.playlistAdded) extra.push(`歌单新增 ${job.playlistAdded} 首`);
        if (job.playlistSkipped) extra.push(`歌单已存在 ${job.playlistSkipped} 首`);
        if (job.failed) extra.push(`失败 ${job.failed} 首`);
        if (extra.length) lines.push(extra.join('，'));
    } else {
        lines.push(`已入库 ${job.done} 首歌曲`);
        if (job.failed) lines.push(`失败 ${job.failed} 首`);
    }
    if (job.warningCount) lines.push(`${job.warningCount} 个目录读取失败或超出扫描上限`);
    if (job.skippedDirs) lines.push(`已跳过 ${job.skippedDirs} 个附件目录（attachments）`);
    if (job.message) lines.push(job.message);
    return lines.join('\n');
}

function titleFor(job) {
    if (isTerminal(job.status)) {
        if (job.status === 'done') return `${typeLabel(job.type)}完成`;
        if (job.status === 'failed') return `${typeLabel(job.type)}失败`;
        return '任务已取消';
    }
    return `正在${typeLabel(job.type)}…`;
}

function summaryOneLine(job) {
    return describeFinished(job).split('\n')[0];
}

// ---------- 渲染 ----------

function renderJob(job) {
    if (!job) return;
    const terminal = isTerminal(job.status);
    document.getElementById('jobTitle').textContent = titleFor(job);

    const { indeterminate, percent } = computeProgress(job);
    const track = document.getElementById('jobProgressTrack');
    const fill = document.getElementById('jobProgressFill');
    track.classList.toggle('indeterminate', indeterminate);
    fill.style.width = indeterminate ? '40%' : percent + '%';

    const statusEl = document.getElementById('jobStatusText');
    const currentEl = document.getElementById('jobCurrentText');
    if (terminal) {
        statusEl.textContent = describeFinished(job);
        currentEl.textContent = '';
    } else {
        const info = describeRunning(job);
        statusEl.textContent = info.text;
        currentEl.textContent = info.current;
    }

    // 失败明细(最多展示最近 5 条)
    const errEl = document.getElementById('jobErrorList');
    const recent = (job.errors || []).slice(-5);
    errEl.innerHTML = recent.length
        ? '<div class="job-error-title">失败明细</div>' + recent.map(e =>
            `<div class="job-error-item">${escapeHtml(e.name)}：${escapeHtml(e.error)}</div>`).join('')
        : '';

    document.getElementById('jobMinimizeBtn').style.display = terminal ? 'none' : '';
    document.getElementById('jobCancelBtn').style.display = terminal ? 'none' : '';
    document.getElementById('jobCloseBtn').style.display = terminal ? '' : 'none';

    if (!terminal && !dialogOpen) renderBanner(job);
}

function renderBanner(job) {
    const banner = document.getElementById('jobBanner');
    const textEl = document.getElementById('jobBannerText');
    if (!job || isTerminal(job.status)) {
        banner.style.display = 'none';
        return;
    }
    banner.style.display = '';
    if (job.phase === 'scan') {
        textEl.textContent = `正在扫描文件夹… 已发现 ${job.discovered} 首音频`;
    } else if (job.phase === 'playlist') {
        textEl.textContent = `正在写入歌单…（已入库 ${job.done} 首）`;
    } else {
        textEl.textContent = `正在${typeLabel(job.type)} ${processedCount(job)}/${job.total || 0}…`;
    }
}

function hideBanner() {
    const banner = document.getElementById('jobBanner');
    if (banner) banner.style.display = 'none';
}

function openDialog() {
    dialogOpen = true;
    document.getElementById('jobDialog').classList.add('show');
    hideBanner();
}

function closeDialog() {
    dialogOpen = false;
    document.getElementById('jobDialog').classList.remove('show');
}

function minimizeDialog() {
    dialogOpen = false;
    document.getElementById('jobDialog').classList.remove('show');
    if (currentJob && !isTerminal(currentJob.status)) {
        renderBanner(currentJob);
    }
}

// ---------- 轮询 ----------

function clearPoll() {
    if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
    }
}

function schedulePoll(delay) {
    clearPoll();
    const id = currentJob && currentJob.id;
    if (!id) return;
    pollTimer = setTimeout(() => { void pollJob(id); }, delay);
}

async function pollJob(id) {
    try {
        const res = await fetchJob(id);
        pollFailures = 0;
        if (!currentJob || currentJob.id !== id) return;
        currentJob = res.job;
        renderJob(currentJob);
        if (isTerminal(currentJob.status)) {
            onFinished(currentJob);
            return;
        }
        schedulePoll(POLL_INTERVAL_MS);
    } catch (e) {
        if (!currentJob || currentJob.id !== id) return;
        pollFailures++;
        if (pollFailures >= MAX_POLL_FAILURES) {
            // 后端长时间无响应(插件被禁用/重装/宿主异常):停止轮询并给出提示
            clearPoll();
            removePref(ACTIVE_JOB_KEY);
            hideBanner();
            const job = {
                ...currentJob,
                status: 'failed',
                error: '与插件通信失败：' + (e && e.message ? e.message : e),
            };
            currentJob = job;
            if (dialogOpen) renderJob(job);
            showSnackbar('任务状态获取失败：' + job.error, 'error');
            return;
        }
        schedulePoll(POLL_INTERVAL_MS * 2);
    }
}

function onFinished(job) {
    clearPoll();
    removePref(ACTIVE_JOB_KEY);
    hideBanner();
    if (job.status === 'done') {
        const warn = job.done === 0 || job.failed > 0;
        showSnackbar(summaryOneLine(job), warn ? 'warning' : 'success');
    } else if (job.status === 'failed') {
        showSnackbar('任务失败：' + (job.error || '未知错误'), 'error');
    } else {
        showSnackbar(summaryOneLine(job), 'warning');
    }
}

// ---------- 对外 ----------

export function isJobRunning() {
    return !!(currentJob && !isTerminal(currentJob.status));
}

export function getCurrentJob() {
    return currentJob;
}

/** 发起任务并打开进度对话框;启动失败(如已有任务在跑)时抛错由调用方提示 */
export async function startJob(payload) {
    const res = await apiStartJob(payload);
    const job = res && res.job;
    if (!job) throw new Error('任务创建失败');

    clearPoll();
    currentJob = job;
    pollFailures = 0;
    writePref(ACTIVE_JOB_KEY, job.id);
    openDialog();
    renderJob(job);
    schedulePoll(FIRST_POLL_DELAY_MS);
    return job;
}

/** 页面加载时恢复上次未结束的任务(刷新页面/切走再回来都能接上进度) */
export async function resumeJob() {
    const id = readPref(ACTIVE_JOB_KEY);
    if (!id) return;
    try {
        const res = await fetchJob(id);
        const job = res && res.job;
        if (!job) {
            removePref(ACTIVE_JOB_KEY);
            return;
        }
        currentJob = job;
        pollFailures = 0;
        if (isTerminal(job.status)) {
            removePref(ACTIVE_JOB_KEY);
            // 任务在页面离开期间已结束:只提示结果,不自动弹窗
            if (job.status === 'done') {
                showSnackbar(summaryOneLine(job), job.done === 0 || job.failed > 0 ? 'warning' : 'success');
            } else if (job.status === 'failed') {
                showSnackbar('上次任务失败：' + (job.error || '未知错误'), 'error');
            }
            return;
        }
        openDialog();
        renderJob(job);
        schedulePoll(POLL_INTERVAL_MS);
    } catch (e) {
        // 任务已不存在(插件重装/存储清理):清掉本地标记
        removePref(ACTIVE_JOB_KEY);
    }
}

/** 附加到指定任务(如定时任务手动触发后):打开进度对话框并开始轮询 */
export async function attachJob(jobId) {
    if (!jobId) return;
    try {
        const res = await fetchJob(jobId);
        const job = res && res.job;
        if (!job) return;
        clearPoll();
        currentJob = job;
        pollFailures = 0;
        writePref(ACTIVE_JOB_KEY, job.id);
        openDialog();
        renderJob(job);
        if (isTerminal(job.status)) onFinished(job);
        else schedulePoll(FIRST_POLL_DELAY_MS);
    } catch (e) {
        showSnackbar('获取任务进度失败：' + (e && e.message ? e.message : e), 'error');
    }
}

/** 绑定对话框与横幅按钮(在 app.js 初始化时调用一次) */
export function bindJobEvents() {
    document.getElementById('jobMinimizeBtn').addEventListener('click', minimizeDialog);
    document.getElementById('jobBannerOpenBtn').addEventListener('click', () => {
        if (!currentJob) return;
        openDialog();
        renderJob(currentJob);
    });
    document.getElementById('jobCloseBtn').addEventListener('click', () => {
        closeDialog();
        if (currentJob && isTerminal(currentJob.status)) currentJob = null;
    });
    document.getElementById('jobCancelBtn').addEventListener('click', async () => {
        if (!currentJob || isTerminal(currentJob.status)) return;
        const btn = document.getElementById('jobCancelBtn');
        btn.disabled = true;
        try {
            await cancelJob(currentJob.id);
            showSnackbar('已请求取消，当前步骤结束后停止');
        } catch (e) {
            showSnackbar('取消失败：' + (e && e.message ? e.message : e), 'error');
        } finally {
            btn.disabled = false;
        }
    });
}
