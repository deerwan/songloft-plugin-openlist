// 通用 UI 工具 — Snackbar、HTML 转义

let snackbarTimer = null;

export function showSnackbar(message, type) {
    const bar = document.getElementById('snackbar');
    bar.textContent = message;
    bar.className = 'snackbar show' + (type ? ' ' + type : '');
    clearTimeout(snackbarTimer);
    snackbarTimer = setTimeout(() => bar.classList.remove('show'), 3000);
}

export function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
