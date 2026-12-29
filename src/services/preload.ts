// 封面与歌曲预加载 — 把接下来 N 首的直链与压缩封面预热到插件内存,
// 并返回直链/封面地址供前端用 <audio preload> 与 Image 预热浏览器缓存。
// 缓存有上限与 TTL,不会因长时间运行无限增长;失败项静默跳过,不影响播放。

import { getConfig, getPreloadCount } from '../config'
import { buildStreamRequest } from './stream'
import type { StreamRequest } from './stream'
import { getCoverImage, coverCacheStats } from './cover-store'
import type { OpenListConfig } from '../types'

const URL_CACHE_MAX_ENTRIES = 60
const URL_TTL_MS = 8 * 60 * 1000
const PRELOAD_CONCURRENCY = 2

interface CachedUrl {
  request: StreamRequest
  expiresAt: number
}

const urlCache = new Map<string, CachedUrl>()

function cacheKey(configName: string, path: string): string {
  return `${configName}|${path}`
}

function urlCacheGet(key: string): StreamRequest | null {
  const hit = urlCache.get(key)
  if (!hit) return null
  if (hit.expiresAt <= Date.now()) {
    urlCache.delete(key)
    return null
  }
  urlCache.delete(key)
  urlCache.set(key, hit)
  return hit.request
}

function urlCachePut(key: string, request: StreamRequest): void {
  urlCache.delete(key)
  urlCache.set(key, { request, expiresAt: Date.now() + URL_TTL_MS })
  while (urlCache.size > URL_CACHE_MAX_ENTRIES) {
    const oldest = urlCache.keys().next().value
    if (oldest === undefined) break
    urlCache.delete(oldest)
  }
}

/** 命中预加载/历史解析缓存时零上游请求;未命中则实时解析并缓存 */
export async function getCachedStreamRequest(config: OpenListConfig, path: string): Promise<StreamRequest> {
  const key = cacheKey(config.name, path)
  const hit = urlCacheGet(key)
  if (hit) return hit
  const request = await buildStreamRequest(config, path)
  // 第三方 CDN 快照链接可能很快过期,不缓存;只缓存 OpenList 自身 /p/ 或 /d/ 稳定链接
  if (!/^https?:\/\//i.test(request.url) || request.url.indexOf(config.url.replace(/\/+$/, '')) === 0) {
    urlCachePut(key, request)
  }
  return request
}

export interface PreloadedTrack {
  path: string
  url: string
  headers: Record<string, string>
  coverUrl: string
}

export async function preloadTrack(config: OpenListConfig, path: string): Promise<PreloadedTrack | null> {
  try {
    const request = await getCachedStreamRequest(config, path)
    let coverUrl = ''
    try {
      const cover = await getCoverImage(config, path, request.info)
      if (cover) {
        coverUrl = `/api/v1/jsplugin/openlist/api/cover?configName=${encodeURIComponent(config.name)}&path=${encodeURIComponent(path)}`
      }
    } catch { /* 无封面不阻断预加载 */ }
    return {
      path,
      url: request.url,
      headers: request.headers || {},
      coverUrl,
    }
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

/** 预热接下来 count 首;返回可直接供前端预取的直链列表 */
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
  return { urls: urlCache.size, maxUrls: URL_CACHE_MAX_ENTRIES, covers: coverCacheStats() }
}
