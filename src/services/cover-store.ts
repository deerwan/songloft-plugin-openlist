// 封面加载与内存缓存 — 供 /api/cover 与按需压缩回传共用
//
// 性能要点(列表并发渲染时一首歌可能同时触发封面/歌词/播放请求):
// - 直链与文件元信息(含 thumb)统一走 stream.getCachedStreamRequest,避免每首封面重复打 fs/get
// - 内嵌封面偏移/大小(hint)按路径缓存 1 小时;封面若落在已读取的 64KB 头部内,
//   直接从头部 hex 切片,省掉第二次 Range 请求
// - 全程走 fast-fetch 的 bodyHex 查表/原生 base64 转换,直接以 base64 写宿主流式响应,
//   绕开 QuickJS polyfill 逐字节 substr+parseInt 的 8MB 级致命慢路径
// - 缓存只保存 base64(不重复保存字节数组),降低 QuickJS 内存占用

import { getCachedStreamRequest } from './stream'
import type { StreamRequest } from './stream'
import { fastFetchRaw, hexToBytes, hexToBase64, installFastFetch } from './fast-fetch'
import type { RawFetchResult } from './fast-fetch'
import { inspectEmbeddedCover } from './embedded-cover'
import type { CoverHint } from './embedded-cover'
import type { OpenListConfig } from '../types'

const COVER_HEADER_BYTES = 64 * 1024
const COVER_DEEP_HEADER_BYTES = 512 * 1024
const MAX_COVER_BYTES = 10 * 1024 * 1024
const COVER_CACHE_MAX_ENTRIES = 60
const COVER_CACHE_MAX_BYTES = 20 * 1024 * 1024
const HINT_CACHE_MAX_ENTRIES = 500
const HINT_TTL_MS = 60 * 60 * 1000
const MAX_REDIRECTS = 5
export const COMPRESS_THRESHOLD_BYTES = 120 * 1024

export interface CoverImage {
  mime: string
  base64: string
  /** 原始图片字节数(用于 LRU 容量统计) */
  bytes: number
  compressed: boolean
  source: 'thumb' | 'embedded'
  needsCompress: boolean
}

export interface RawCoverResult {
  mime: string
  base64: string
  compressed: boolean
  needsCompress: boolean
  cached: boolean
  source: 'thumb' | 'embedded'
}

interface HeadProbe {
  hint: CoverHint | null
  /** 已读取头部的 hex(若封面完整落在头部内可直接切片,避免二次 Range) */
  headHex: string
}

/** 插件内封面 LRU 缓存:命中即零上游请求;跨客户端与重复翻页复用 */
const coverCache = new Map<string, CoverImage>()
let coverCacheBytes = 0

interface CoverHintEntry extends HeadProbe {
  expiresAt: number
}
const hintCache = new Map<string, CoverHintEntry>()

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
  if (value.bytes > MAX_COVER_BYTES) return
  coverCache.delete(key)
  coverCache.set(key, value)
  coverCacheBytes += value.bytes
  while (coverCache.size > COVER_CACHE_MAX_ENTRIES || coverCacheBytes > COVER_CACHE_MAX_BYTES) {
    const oldest = coverCache.keys().next().value
    if (oldest === undefined) break
    const evicted = coverCache.get(oldest)
    coverCache.delete(oldest)
    if (evicted) coverCacheBytes -= evicted.bytes
  }
}

export function coverCacheStats(): { entries: number; bytes: number } {
  return { entries: coverCache.size, bytes: coverCacheBytes }
}

export function clearCoverCaches(configName: string): void {
  for (const key of Array.from(coverCache.keys())) {
    if (key.startsWith(`${configName}|`)) coverCache.delete(key)
  }
  for (const key of Array.from(hintCache.keys())) {
    if (key.startsWith(`${configName}|`)) hintCache.delete(key)
  }
  coverCacheBytes = 0
}

function resolveAbsoluteUrl(config: OpenListConfig, url: string): string {
  if (/^https?:\/\//i.test(url)) return url
  if (url.startsWith('/')) return config.url.replace(/\/+$/, '') + url
  return ''
}

/** 手动跟随重定向(X-Fetch-No-Redirect 模式下宿主不会自动跳转) */
export async function fastFetchFollowRedirects(url: string, headers: Record<string, string>, timeoutMs = 10000): Promise<RawFetchResult> {
  const baseHeaders = { ...headers, 'X-Fetch-No-Redirect': '1', 'X-Fetch-Timeout-Ms': String(timeoutMs) }
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const resp = await fastFetchRaw(current, baseHeaders, timeoutMs)
    if (resp.status >= 300 && resp.status < 400 && hop < MAX_REDIRECTS) {
      const loc = resp.headers['location'] || resp.headers['Location']
      if (loc) {
        current = new URL(loc, current).toString()
        continue
      }
    }
    return resp
  }
  return { ok: false, status: 0, headers: {}, body: '', bodyHex: '', error: 'Too many redirects' }
}

export async function readBytesViaServer(
  config: OpenListConfig,
  path: string,
  range?: string,
  timeoutMs = 10000,
  resolved?: StreamRequest,
): Promise<{ status: number; contentType: string; body: Uint8Array; bodyHex: string }> {
  const request = resolved || await getCachedStreamRequest(config, path)
  const headers: Record<string, string> = { ...(request.headers || {}) }
  if (range) headers['Range'] = range
  const resp = await fastFetchFollowRedirects(request.url, headers, timeoutMs)
  const ok = resp.ok || resp.status === 206
  const bodyHex = ok ? (resp.bodyHex || '') : ''
  return {
    status: ok ? 200 : resp.status,
    contentType: resp.headers['content-type'] || resp.headers['Content-Type'] || 'application/octet-stream',
    body: ok
      ? (bodyHex ? hexToBytes(bodyHex) : new TextEncoder().encode(resp.body || ''))
      : new TextEncoder().encode(resp.error || `Fetch failed: ${resp.status}`),
    bodyHex,
  }
}

function isPngHex(hex: string): boolean {
  return hex.length >= 16 && hex.substring(0, 16).toLowerCase() === '89504e470d0a1a0a'
}

function base64Bytes(b64: string): number {
  if (!b64) return 0
  let pad = 0
  if (b64.endsWith('==')) pad = 2
  else if (b64.endsWith('=')) pad = 1
  return Math.max(0, Math.floor(b64.length * 3 / 4) - pad)
}

/** 取缓存的封面定位信息(偏移、大小)与头部 hex,避免每次列表渲染重复解析头 */
async function resolveHint(
  config: OpenListConfig,
  path: string,
  request: StreamRequest,
): Promise<HeadProbe> {
  const key = coverCacheKey(config.name, path)
  const cached = hintCache.get(key)
  if (cached && cached.expiresAt > Date.now()) {
    hintCache.delete(key)
    hintCache.set(key, cached)
    return { hint: cached.hint, headHex: cached.headHex }
  }
  let head = await readBytesViaServer(config, path, `bytes=0-${COVER_HEADER_BYTES - 1}`, 10000, request)
  let hint = inspectEmbeddedCover(head.body)
  let headHex = head.bodyHex
  if (!hint) {
    head = await readBytesViaServer(config, path, `bytes=0-${COVER_DEEP_HEADER_BYTES - 1}`, 10000, request)
    hint = inspectEmbeddedCover(head.body)
    headHex = head.bodyHex
  }
  // 只在命中封面时缓存头部 hex(否则可能长期占用 64KB+ 内存且无收益)
  if (hint) {
    hintCache.delete(key)
    hintCache.set(key, { hint, headHex, expiresAt: Date.now() + HINT_TTL_MS })
    while (hintCache.size > HINT_CACHE_MAX_ENTRIES) {
      const oldest = hintCache.keys().next().value
      if (oldest === undefined) break
      hintCache.delete(oldest)
    }
  }
  return { hint, headHex }
}

/** 读取封面原始二进制(hex),供流式 base64 直出;无封面时返回 null */
export async function fetchCoverRaw(config: OpenListConfig, path: string): Promise<RawCoverResult | null> {
  installFastFetch()
  const key = coverCacheKey(config.name, path)
  const cached = coverCacheGet(key)
  if (cached) {
    return {
      mime: cached.mime,
      base64: cached.base64,
      compressed: cached.compressed,
      needsCompress: false,
      cached: true,
      source: cached.source,
    }
  }

  const request = await getCachedStreamRequest(config, path)
  const thumbUrl = request.info?.thumb ? resolveAbsoluteUrl(config, request.info.thumb) : ''

  // 1. 优先 OpenList 提供的缩略图(体积最小)
  if (thumbUrl) {
    try {
      const resp = await fastFetchFollowRedirects(thumbUrl, {}, 10000)
      if (resp.ok && resp.bodyHex) {
        const contentType = resp.headers['content-type'] || resp.headers['Content-Type'] || 'image/jpeg'
        const base64 = hexToBase64(resp.bodyHex)
        coverCachePut(key, {
          mime: contentType,
          base64,
          bytes: base64Bytes(base64),
          compressed: false,
          source: 'thumb',
          needsCompress: false,
        })
        return {
          mime: contentType,
          base64,
          compressed: false,
          needsCompress: false,
          cached: false,
          source: 'thumb',
        }
      }
    } catch { /* thumb 不可用时回退内嵌封面 */ }
  }

  // 2. 定位内嵌封面偏移/大小;若完整落在已读取的头部内,直接切片省一次 Range
  const { hint, headHex } = await resolveHint(config, path, request)
  if (hint) {
    const total = hint.offset + hint.dataLength
    let coverHex = ''
    if (total <= MAX_COVER_BYTES) {
      if (headHex && total * 2 <= headHex.length) {
        coverHex = headHex.substring(hint.offset * 2, total * 2)
      } else {
        const headers: Record<string, string> = { ...(request.headers || {}), Range: `bytes=${hint.offset}-${total - 1}` }
        const resp = await fastFetchFollowRedirects(request.url, headers, 20000)
        if (resp.ok && resp.bodyHex && resp.bodyHex.length / 2 === hint.dataLength) {
          coverHex = resp.bodyHex
        }
      }
    }
    if (coverHex && coverHex.length / 2 === hint.dataLength) {
      // 部分 FLAC 把 PNG 封面误标为 image/jpg,按文件头判定真实类型
      const mime = isPngHex(coverHex) ? 'image/png' : hint.mime
      const needsCompress = mime === 'image/png' && hint.dataLength >= COMPRESS_THRESHOLD_BYTES
      const base64 = hexToBase64(coverHex)
      // 大图原图不进 LRU(避免挤占缓存),等前端回传压缩图后再缓存
      if (!needsCompress) {
        coverCachePut(key, {
          mime,
          base64,
          bytes: hint.dataLength,
          compressed: false,
          source: 'embedded',
          needsCompress: false,
        })
      }
      return {
        mime,
        base64,
        compressed: false,
        needsCompress,
        cached: false,
        source: 'embedded',
      }
    }
  }
  return null
}
