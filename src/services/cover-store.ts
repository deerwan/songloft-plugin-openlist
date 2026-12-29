// 封面加载与内存缓存 — 供 /api/cover 与预加载共用
//
// 优先级:OpenList thumb → 64KB 头部定位内嵌封面偏移 → 精准 Range 只取图片字节
// 对 >120KB 的 PNG 内嵌封面,标记 X-Cover-Needs-Compress,由前端浏览器原生 canvas
// 缩放到 400px 转小体积 JPEG 后回传 /api/cover-cache 缓存(QuickJS 无原生图像解码,
// 直接 inflate 8MB PNG 会超出 30s 调用上限;浏览器原生编解码只需数百毫秒)。

import { getFile } from './openlist-client'
import { buildStreamRequest } from './stream'
import { inspectEmbeddedCover } from './embedded-cover'
import type { OpenListConfig, OpenListFileInfo } from '../types'

const COVER_HEADER_BYTES = 64 * 1024
const COVER_DEEP_HEADER_BYTES = 512 * 1024
const MAX_COVER_BYTES = 10 * 1024 * 1024
const COVER_CACHE_MAX_ENTRIES = 40
const COVER_CACHE_MAX_BYTES = 24 * 1024 * 1024
const MAX_REDIRECTS = 5
export const COMPRESS_THRESHOLD_BYTES = 120 * 1024

export interface CoverImage {
  mime: string
  data: Uint8Array
  compressed: boolean
  source: 'thumb' | 'embedded'
  needsCompress: boolean
}

/** 插件内封面 LRU 缓存:命中即零上游请求;跨客户端与重复翻页复用 */
const coverCache = new Map<string, CoverImage>()
let coverCacheBytes = 0

export function coverCacheKey(configName: string, path: string): string {
  return `${configName}|${path}`
}

export function coverCacheGet(key: string): CoverImage | null {
  const hit = coverCache.get(key)
  if (!hit) return null
  coverCache.delete(key)
  coverCache.set(key, hit)
  return hit
}

export function coverCachePut(key: string, value: CoverImage): void {
  if (value.data.length > MAX_COVER_BYTES) return
  coverCache.delete(key)
  coverCache.set(key, value)
  coverCacheBytes += value.data.length
  while (coverCache.size > COVER_CACHE_MAX_ENTRIES || coverCacheBytes > COVER_CACHE_MAX_BYTES) {
    const oldest = coverCache.keys().next().value
    if (oldest === undefined) break
    const evicted = coverCache.get(oldest)
    coverCache.delete(oldest)
    if (evicted) coverCacheBytes -= evicted.data.length
  }
}

export function coverCacheStats(): { entries: number; bytes: number } {
  return { entries: coverCache.size, bytes: coverCacheBytes }
}

function resolveAbsoluteUrl(config: OpenListConfig, url: string): string {
  if (/^https?:\/\//i.test(url)) return url
  if (url.startsWith('/')) return config.url.replace(/\/+$/, '') + url
  return ''
}

/** 手动跟随重定向(X-Fetch-No-Redirect 模式下宿主不会自动跳转) */
export async function fetchFollowRedirects(url: string, headers: Record<string, string>, timeoutMs = 10000): Promise<Response> {
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const resp = await fetch(current, {
      headers: { ...headers, 'X-Fetch-No-Redirect': '1', 'X-Fetch-Timeout-Ms': String(timeoutMs) },
    })
    if (resp.status >= 300 && resp.status < 400 && hop < MAX_REDIRECTS) {
      const loc = resp.headers.get('location')
      if (loc) {
        current = new URL(loc, current).toString()
        continue
      }
    }
    return resp
  }
  throw new Error('Too many redirects')
}

export async function readBytesViaServer(
  config: OpenListConfig,
  path: string,
  range?: string,
  timeoutMs = 10000,
): Promise<{ status: number; contentType: string; body: Uint8Array }> {
  const request = await buildStreamRequest(config, path)
  const headers: Record<string, string> = { ...(request.headers || {}) }
  if (range) headers['Range'] = range
  const resp = await fetchFollowRedirects(request.url, headers, timeoutMs)
  if (!resp.ok && resp.status !== 206) {
    return { status: resp.status, contentType: 'text/plain', body: new TextEncoder().encode(`Fetch failed: ${resp.status}`) }
  }
  const contentType = resp.headers.get('content-type') || 'application/octet-stream'
  const buf = await resp.arrayBuffer()
  return { status: 200, contentType, body: new Uint8Array(buf) }
}

function isPngMagic(b: Uint8Array): boolean {
  return b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
}

/** 读取并缓存封面;无封面时返回 null */
export async function getCoverImage(config: OpenListConfig, path: string, fileInfo?: OpenListFileInfo): Promise<CoverImage | null> {
  const key = coverCacheKey(config.name, path)
  const cached = coverCacheGet(key)
  if (cached) return cached

  // 1. 优先 OpenList 提供的缩略图(体积最小)
  try {
    const info = fileInfo || await getFile(config, path)
    const thumbUrl = info.thumb ? resolveAbsoluteUrl(config, info.thumb) : ''
    if (thumbUrl) {
      const resp = await fetchFollowRedirects(thumbUrl, {})
      if (resp.ok) {
        const contentType = resp.headers.get('content-type') || 'image/jpeg'
        const data = new Uint8Array(await resp.arrayBuffer())
        const result: CoverImage = { mime: contentType, data, compressed: false, source: 'thumb', needsCompress: false }
        coverCachePut(key, result)
        return result
      }
    }
  } catch { /* 无 thumb 或 thumb 不可用时回退内嵌封面 */ }

  // 2. 先读 64KB 头部解析封面偏移/大小,再一次精准 Range 只取图片字节
  let hint = inspectEmbeddedCover((await readBytesViaServer(config, path, `bytes=0-${COVER_HEADER_BYTES - 1}`)).body)
  if (!hint) {
    hint = inspectEmbeddedCover((await readBytesViaServer(config, path, `bytes=0-${COVER_DEEP_HEADER_BYTES - 1}`)).body)
  }
  const total = hint ? hint.offset + hint.dataLength : 0
  if (hint && total <= MAX_COVER_BYTES) {
    const image = (await readBytesViaServer(config, path, `bytes=${hint.offset}-${total - 1}`, 20000)).body
    if (image.length === hint.dataLength) {
      // 部分 FLAC 把 PNG 封面误标为 image/jpg,按文件头判定真实类型
      const mime = isPngMagic(image) ? 'image/png' : hint.mime
      const needsCompress = mime === 'image/png' && image.length >= COMPRESS_THRESHOLD_BYTES
      const result: CoverImage = {
        mime,
        data: new Uint8Array(image),
        compressed: false,
        source: 'embedded',
        needsCompress,
      }
      // 大图原图不进 LRU(避免挤占缓存),等前端回传压缩图后再缓存
      if (!needsCompress) coverCachePut(key, result)
      return result
    }
  }
  return null
}
