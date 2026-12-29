// 歌曲播放链路预加载 — 只预热接下来 N 首的 OpenList 播放直链到共享直链缓存,
// 不预取封面:用户可能很快切下一首,封面(尤其 8MB 原图)抢带宽会严重拖慢切歌与起播。
// 封面仅在「当前正在播放」的歌曲起播后按需懒处理,详见 static/js/modules/player.js。

import { getConfig, getPreloadCount } from '../config'
import { getCachedStreamRequest, streamUrlCacheStats } from './stream'
import { coverCacheStats } from './cover-store'
import type { OpenListConfig } from '../types'

export { getCachedStreamRequest, clearStreamUrlCache } from './stream'

const PRELOAD_CONCURRENCY = 4

export interface PreloadedTrack {
  path: string
  url: string
  headers: Record<string, string>
}

export async function preloadTrack(config: OpenListConfig, path: string): Promise<PreloadedTrack | null> {
  try {
    const request = await getCachedStreamRequest(config, path)
    return { path, url: request.url, headers: request.headers || {} }
  } catch {
    return null
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let idx = 0
  const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    for (;;) {
      const i = idx++
      if (i >= items.length) break
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return out
}

/** 只预热接下来 count 首的播放直链(快速 API 调用,不触碰封面/音频字节) */
export async function preloadPaths(
  configName: string,
  paths: string[],
  count?: number,
): Promise<{ preloaded: PreloadedTrack[]; count: number }> {
  const limit = count === undefined ? await getPreloadCount() : Math.max(0, Math.min(20, Math.floor(count)))
  const config = await getConfig(configName)
  const targets: string[] = []
  if (config && limit > 0) {
    for (const p of paths) {
      if (typeof p === 'string' && p.startsWith('/') && !targets.includes(p)) targets.push(p)
      if (targets.length >= limit) break
    }
  }
  const results = await mapLimit(targets, PRELOAD_CONCURRENCY, p => preloadTrack(config!, p))
  return { preloaded: results.filter((r): r is PreloadedTrack => r !== null), count: limit }
}

export function preloadStats(): { urls: number; maxUrls: number; covers: { entries: number; bytes: number } } {
  return { urls: streamUrlCacheStats().urls, maxUrls: streamUrlCacheStats().maxUrls, covers: coverCacheStats() }
}
