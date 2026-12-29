// 定期拉取 OpenList 文件夹为歌单(参考 BBC-LEARNING 的原子替换模式)
//
// - 按 description = openlist-playlist:<configName>:<path> 识别歌单,改名不丢关联
// - 远端歌曲保持 remote,写入 lyricRemoteUrl(同名 .lrc / 内嵌歌词),播放时实时解析 OpenList
// - 先扫完整个目录并创建全部歌曲,再一次性 replaceSongs 原子替换歌单成员;失败时原歌单不变

import type { OpenListConfig } from '../types'
import { FolderScanner } from './folder-scan'
import { buildSongInputAsync, mapLimit } from './jobs'

const BATCH_SIZE = 100
const MAX_SCAN_STEPS = 5000

export const PLAYLIST_MARKER_PREFIX = 'openlist-playlist:'

export function playlistMarker(configName: string, path: string): string {
  return `${PLAYLIST_MARKER_PREFIX}${configName}:${path}`
}

export interface PlaylistSyncInput {
  configName: string
  path: string
  name: string
  maxSongs?: number
  config: OpenListConfig
}

export interface PlaylistSyncResult {
  status: 'done' | 'failed'
  done: number
  skipped: number
  failed: number
  message: string
  error: string
}

function errMsg(e: unknown): string {
  return String((e as Error)?.message || e)
}

function yieldTick(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

function hasReplaceSongs(): boolean {
  return typeof (songloft.playlists as unknown as { replaceSongs?: unknown }).replaceSongs === 'function'
}

async function ensurePlaylist(name: string, marker: string): Promise<number> {
  const all = await songloft.playlists.list()
  let pl = all.find(p => p.description === marker && p.type === 'normal')
  const wanted = name.trim() || 'OpenList 歌单'
  if (!pl) {
    let finalName = wanted
    for (let i = 2; all.some(p => p.name === finalName); i++) finalName = `${wanted} (${i})`
    pl = await songloft.playlists.create({ name: finalName, type: 'normal', description: marker })
  } else if (pl.name !== wanted && !all.some(p => p.id !== pl!.id && p.name === wanted)) {
    try {
      await songloft.playlists.update(pl.id, { name: wanted })
    } catch { /* 改名失败不影响同步 */ }
  }
  return pl.id
}

/**
 * 扫描远端目录并原子同步为 Songloft 歌单。
 * 抛出错误表示同步失败(调用方负责记录到定时任务结果)。
 */
export async function syncFolderPlaylist(input: PlaylistSyncInput): Promise<PlaylistSyncResult> {
  const dirName = input.path.split('/').filter(Boolean).pop() || input.configName
  const scanner = new FolderScanner(input.config, [{
    path: input.path,
    name: dirName,
    type: 'directory',
  }])

  const limit = input.maxSongs && input.maxSongs > 0 ? input.maxSongs : 0
  for (let step = 0; step < MAX_SCAN_STEPS; step++) {
    const more = await scanner.step()
    if (!more || (limit > 0 && scanner.files.length >= limit)) break
    await yieldTick()
  }

  const files = limit > 0 ? scanner.files.slice(0, limit) : scanner.files
  const skipped = scanner.skippedDirs + scanner.skippedEmptyFiles
  const ids: number[] = []
  for (let i = 0; i < files.length; i += BATCH_SIZE) {
    const batch = files.slice(i, i + BATCH_SIZE)
    const createSongs = songloft.songs.create as unknown as (
      songs: unknown[],
      options?: { probeMetadata?: boolean },
    ) => Promise<unknown[]>
    const inputs = await mapLimit(batch, 4, f => buildSongInputAsync(input.configName, f))
    const created = await createSongs(inputs, { probeMetadata: false })
    const list = Array.isArray(created) ? created : []
    for (let j = 0; j < batch.length; j++) {
      const id = (list[j] as { id?: number } | undefined)?.id
      if (typeof id === 'number' && id > 0) ids.push(id)
    }
    await yieldTick()
  }

  const unique = Array.from(new Set(ids))
  const failed = files.length - unique.length
  if (failed === files.length && files.length > 0) {
    throw new Error('歌曲登记全部失败，歌单未改动')
  }

  const marker = playlistMarker(input.configName, input.path)
  const playlistId = await ensurePlaylist(input.name || dirName, marker)
  const before = await songloft.playlists.getSongs(playlistId)
  const beforeIds = new Set(before.map(x => x.id))
  const afterIds = new Set(unique)
  const same = before.length === unique.length && before.every((x, i) => x.id === unique[i])

  if (!same) {
    if (hasReplaceSongs()) {
      await (songloft.playlists as unknown as { replaceSongs: (id: number, ids: number[]) => Promise<void> }).replaceSongs(playlistId, unique)
    } else {
      const missing = unique.filter(id => !beforeIds.has(id))
      if (missing.length) await songloft.playlists.addSongs(playlistId, missing)
      const removed = before.filter(x => !afterIds.has(x.id)).map(x => x.id)
      if (removed.length) await songloft.playlists.removeSongs(playlistId, removed)
    }
  }

  const added = unique.filter(id => !beforeIds.has(id)).length
  const removed = before.filter(x => !afterIds.has(x.id)).length
  const parts = [`已同步歌单「${input.name || dirName}」：${unique.length} 首`]
  if (added) parts.push(`新增 ${added}`)
  if (removed) parts.push(`移除 ${removed}`)
  if (skipped) parts.push(`跳过 ${skipped} 个附件/空文件`)
  if (failed) parts.push(`失败 ${failed}`)
  if (!hasReplaceSongs()) parts.push('(当前宿主版本较低,已用增量更新)')

  return {
    status: 'done',
    done: unique.length,
    skipped,
    failed,
    message: parts.join('，'),
    error: '',
  }
}
