// 路由模块:封面与歌词代理
// 端点:GET /api/cover?configName=&path=  GET /api/lyric?configName=&path=
//
// 封面:统一走 cover-store(thumb 优先 → 内嵌封面精准 Range → PNG 压缩 → LRU 缓存),
//      二进制通过 req.createStream() 输出;歌词:同名 .lrc 优先,回退音频内嵌歌词。

import { jsonResponse, parseQuery } from '@songloft/plugin-sdk'
import type { Router } from '@songloft/plugin-sdk'
import { getConfig } from '../config'
import { listFiles } from '../services/openlist-client'
import { getCachedStreamRequest } from '../services/stream'
import { extractEmbeddedLyric } from '../services/embedded-lyrics'
import {
  fetchCoverRaw, readBytesViaServer, listPendingCovers, saveCompressedCover,
} from '../services/cover-store'
import { stripExtension, joinPath } from '../types'

const LYRIC_RANGE_BYTES = 256 * 1024
const LYRIC_CACHE_MAX_ENTRIES = 300
const LYRIC_TTL_MS = 30 * 60 * 1000
const lyricCache = new Map<string, { lyric: string; expiresAt: number }>()

function lyricCacheGet(key: string): string {
  const hit = lyricCache.get(key)
  if (!hit) return ''
  if (hit.expiresAt <= Date.now()) {
    lyricCache.delete(key)
    return ''
  }
  lyricCache.delete(key)
  lyricCache.set(key, hit)
  return hit.lyric
}

function lyricCachePut(key: string, lyric: string): void {
  lyricCache.delete(key)
  lyricCache.set(key, { lyric, expiresAt: Date.now() + LYRIC_TTL_MS })
  while (lyricCache.size > LYRIC_CACHE_MAX_ENTRIES) {
    const oldest = lyricCache.keys().next().value
    if (oldest === undefined) break
    lyricCache.delete(oldest)
  }
}

interface StreamHandle {
  respond(input: { status: number; headers: Record<string, string> }): Promise<void>
  write(data: string | Uint8Array, options?: { base64?: boolean }): Promise<void>
  end(): Promise<void>
  abort(): Promise<void>
}

/** 二进制图片走宿主流式响应;base64 直接写出,让宿主零编解码写原始字节 */
function sendImageBase64(
  req: unknown,
  mime: string,
  base64: string,
  extraHeaders: Record<string, string> = {},
): any {
  const createStream = (req as { createStream?: () => StreamHandle })?.createStream
  if (typeof createStream === 'function') {
    const stream = createStream.call(req)
    void (async () => {
      try {
        await stream.respond({ status: 200, headers: { 'Content-Type': mime, ...extraHeaders } })
        const CHUNK = 192 * 1024 // base64 字符数(144KB 二进制)
        for (let i = 0; i < base64.length; i += CHUNK) {
          await stream.write(base64.substring(i, i + CHUNK), { base64: true })
        }
        await stream.end()
      } catch {
        try { await stream.abort() } catch { /* 客户端已断开 */ }
      }
    })()
    return stream
  }
  return {
    statusCode: 200,
    headers: { 'Content-Type': mime, ...extraHeaders },
    body: base64,
    bodyEncoding: 'base64',
  }
}

export function mountProxyRoutes(router: Router): void {
  // 封面代理
  router.get('/api/cover', async (req) => {
    const query = parseQuery(req.query || '')
    const configName = query.configName || ''
    const path = query.path || ''
    if (!configName || !path) {
      return jsonResponse({ error: 'Missing configName or path' }, 400)
    }
    const config = await getConfig(configName)
    if (!config) return jsonResponse({ error: 'Config not found' }, 404)

    try {
      const allowOriginal = query.original === '1'
      const image = await fetchCoverRaw(config, path, allowOriginal)
      if (!image) return jsonResponse({ error: 'No cover available' }, 404)
      // 未压缩的超大 PNG:普通请求快速返回待压缩标记,不下载 8MB 原图,避免与音频抢带宽
      if (image.needsCompress && !image.base64) {
        return {
          statusCode: 404,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=30',
            'X-Cover-Needs-Compress': '1',
            'X-Cover-Pending': '1',
          },
          body: JSON.stringify({ error: 'Cover pending compression', needsCompress: true }),
        }
      }
      const headers: Record<string, string> = {
        'Cache-Control': image.needsCompress ? 'no-store' : 'public, max-age=604800',
        'X-Cover-Cache': image.cached ? 'hit' : 'miss',
        'X-Cover-Compressed': image.compressed ? '1' : '0',
        'X-Cover-Needs-Compress': image.needsCompress ? '1' : '0',
        'X-Cover-Source': image.source,
      }
      return sendImageBase64(req, image.mime, image.base64, headers)
    } catch (e) {
      return jsonResponse({ error: String((e as Error)?.message || e) }, 502)
    }
  })

  // 待压缩封面清单(插件页后台用 canvas 压缩后回传)
  router.get('/api/cover/pending', async () => {
    return jsonResponse({ items: await listPendingCovers() })
  })

  // 前端浏览器 canvas 压缩后的封面回传,写入插件内存缓存供宿主/其他客户端复用
  router.post('/api/cover-cache', async (req) => {
    let data: Record<string, any>
    try {
      data = typeof req.body === 'string'
        ? JSON.parse(req.body)
        : JSON.parse(new TextDecoder('utf-8').decode(req.body as Uint8Array))
    } catch {
      return jsonResponse({ error: 'Invalid JSON' }, 400)
    }
    const configName = String(data.configName || '')
    const path = String(data.path || '')
    const mime = String(data.mime || 'image/jpeg')
    const b64 = String(data.data || '')
    if (!configName || !path || !b64) return jsonResponse({ error: 'Missing fields' }, 400)
    if (!/^image\/(jpeg|png|webp)$/i.test(mime)) return jsonResponse({ error: 'Unsupported mime' }, 400)
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
      return jsonResponse({ error: 'Invalid base64' }, 400)
    }
    const bytes = Math.floor(b64.length * 3 / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0)
    if (bytes <= 0 || bytes > 512 * 1024) return jsonResponse({ error: 'Image too large' }, 400)
    const saved = await saveCompressedCover(configName, path, mime, b64)
    return jsonResponse({ success: true, bytes: saved })
  })

  // 歌词代理 — 返回格式须符合主程序 LyricFetcher 期望
  router.get('/api/lyric', async (req) => {
    const query = parseQuery(req.query || '')
    const configName = query.configName || ''
    const path = query.path || ''
    const fail = (message: string) => jsonResponse({ code: -1, data: {}, message })
    if (!configName || !path) return fail('Missing configName or path')

    const config = await getConfig(configName)
    if (!config) return fail('Config not found')

    const cacheKey = `${configName}|${path}`
    const cachedLyric = lyricCacheGet(cacheKey)
    if (cachedLyric) {
      return jsonResponse({ code: 0, data: { lyric: cachedLyric, tlyric: '', rlyric: '', lxlyric: '' } })
    }

    try {
      // 找同级 .lrc:优先用 fs/get 的 related;fs/get 失败或 related 为空时回退列目录
      const lastSlash = path.lastIndexOf('/')
      const parent = lastSlash <= 0 ? '/' : path.substring(0, lastSlash)
      const baseName = stripExtension(path.substring(lastSlash + 1))
      let related: string[] = []
      try {
        const request = await getCachedStreamRequest(config, path)
        related = request.info?.related || []
      } catch (e) {
        if (!/object not found/i.test(String((e as Error)?.message || e))) throw e
      }
      let lyricName = related.find(n => stripExtension(n) === baseName && n.toLowerCase().endsWith('.lrc'))
      if (!lyricName) {
        try {
          const siblings = await listFiles(config, parent, 100)
          lyricName = siblings.find(n => !n.isDir && stripExtension(n.name) === baseName && n.name.toLowerCase().endsWith('.lrc'))?.name
        } catch { /* 列目录失败时仍可尝试内嵌歌词 */ }
      }
      if (lyricName) {
        const result = await readBytesViaServer(config, joinPath(parent, lyricName))
        if (result.status === 200) {
          const text = new TextDecoder('utf-8').decode(result.body).replace(/^\uFEFF/, '').trim()
          if (text) {
            lyricCachePut(cacheKey, text)
            return jsonResponse({ code: 0, data: { lyric: text, tlyric: '', rlyric: '', lxlyric: '' } })
          }
        }
      }

      // 没有同名 .lrc 时,尝试从音频内嵌标签(USLT / FLAC VORBIS / MP4 ©lyr)读取歌词
      const head = await readBytesViaServer(config, path, `bytes=0-${LYRIC_RANGE_BYTES - 1}`)
      if (head.status === 200 || head.status === 206) {
        const embedded = extractEmbeddedLyric(head.body)
        if (embedded) {
          lyricCachePut(cacheKey, embedded)
          return jsonResponse({ code: 0, data: { lyric: embedded, tlyric: '', rlyric: '', lxlyric: '' } })
        }
      }
      return fail('Lyric not found')
    } catch (e) {
      return fail(String((e as Error)?.message || e))
    }
  })
}
