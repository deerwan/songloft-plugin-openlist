// 歌单标识与成员原子替换的公共实现,供「直接入库自动建歌单」与「定期拉取歌单」共用。
// description = openlist-playlist:<configName>:<path>,改名不丢关联,重复拉取幂等更新。

export const PLAYLIST_MARKER_PREFIX = 'openlist-playlist:'

export function playlistMarker(configName: string, path: string): string {
  return `${PLAYLIST_MARKER_PREFIX}${configName}:${path}`
}

export function hasReplaceSongs(): boolean {
  return typeof (songloft.playlists as unknown as { replaceSongs?: unknown }).replaceSongs === 'function'
}

/** 按 marker 找到既有歌单并可选改名;宿主不支持 list 时退化为直接创建 */
export async function ensurePlaylistTarget(name: string, marker: string): Promise<number> {
  const wanted = name.trim() || 'OpenList 歌单'
  const api = songloft.playlists as unknown as {
    list?: () => Promise<Array<{ id: number; name: string; description?: string; type?: string }>>
    create: (input: { name: string; description?: string; type?: string }) => Promise<{ id: number; name?: string }>
    update?: (id: number, input: { name: string }) => Promise<unknown>
  }
  let all: Array<{ id: number; name: string; description?: string; type?: string }> = []
  if (typeof api.list === 'function') {
    try { all = await api.list() } catch { all = [] }
  }
  const pl = all.find(p => p.description === marker && p.type === 'normal')
  if (!pl) {
    let finalName = wanted
    for (let i = 2; all.some(p => p.name === finalName); i++) finalName = `${wanted} (${i})`
    const created = await api.create({ name: finalName, type: 'normal', description: marker })
    return created.id
  }
  if (pl.name !== wanted && typeof api.update === 'function' && !all.some(p => p.id !== pl.id && p.name === wanted)) {
    try { await api.update(pl.id, { name: wanted }) } catch { /* 改名失败不影响同步 */ }
  }
  return pl.id
}

/** 原子替换歌单成员;旧宿主退化为增量 addSongs / removeSongs */
export async function setPlaylistMembers(
  playlistId: number,
  ids: number[],
): Promise<{ added: number; removed: number; same: boolean }> {
  const api = songloft.playlists as unknown as {
    getSongs?: (id: number) => Promise<Array<{ id: number }>>
    replaceSongs?: (id: number, ids: number[]) => Promise<unknown>
    addSongs: (id: number, ids: number[]) => Promise<{ added?: number; skipped?: number }>
    removeSongs?: (id: number, ids: number[]) => Promise<unknown>
  }
  const unique = Array.from(new Set(ids))
  if (typeof api.getSongs === 'function') {
    const before = await api.getSongs(playlistId)
    const same = before.length === unique.length && before.every((x, i) => x.id === unique[i])
    if (same) return { added: 0, removed: 0, same: true }
    if (hasReplaceSongs()) {
      await api.replaceSongs!(playlistId, unique)
      const beforeIds = new Set(before.map(x => x.id))
      const afterIds = new Set(unique)
      return {
        added: unique.filter(id => !beforeIds.has(id)).length,
        removed: before.filter(x => !afterIds.has(x.id)).length,
        same: false,
      }
    }
    const beforeIds = new Set(before.map(x => x.id))
    const afterIds = new Set(unique)
    const missing = unique.filter(id => !beforeIds.has(id))
    if (missing.length) await api.addSongs(playlistId, missing)
    const removed = before.filter(x => !afterIds.has(x.id)).map(x => x.id)
    if (removed.length && typeof api.removeSongs === 'function') await api.removeSongs(playlistId, removed)
    return { added: missing.length, removed: removed.length, same: false }
  }
  const res = unique.length ? await api.addSongs(playlistId, unique) : { added: 0 }
  return { added: Number(res?.added || 0), removed: 0, same: false }
}
