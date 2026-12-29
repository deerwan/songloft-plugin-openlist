// 路由模块:封面与歌词代理
// 端点:GET /api/cover?configName=&path=  GET /api/lyric?configName=&path=
//
// 封面:优先 fs/get 返回的 thumb;thumb 为相对地址时按服务器根地址补全。
// 歌词:从 fs/get 的 related 字段(同级同前缀名文件)找同名 .lrc,读取内容返回。

import { jsonResponse, parseQuery } from '@songloft/plugin-sdk'
import type { Router } from '@songloft/plugin-sdk'
import { getConfig } from '../config'
import { getFile, listFiles } from '../services/openlist-client'
import { buildStreamRequest } from '../services/stream'
import { extractEmbeddedLyric } from '../services/embedded-lyrics'
import { stripExtension, joinPath } from '../types'
import type { OpenListConfig } from '../types'

const LYRIC_RANGE_BYTES = 256 * 1024
const MAX_REDIRECTS = 5

function resolveAbsoluteUrl(config: OpenListConfig, url: string): string {
  if (/^https?:\/\//i.test(url)) return url
  if (url.startsWith('/')) return config.url.replace(/\/+$/, '') + url
  return ''
}

/** 手动跟随重定向(X-Fetch-No-Redirect 模式下宿主不会自动跳转) */
async function fetchFollowRedirects(url: string, headers: Record<string, string>): Promise<Response> {
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const resp = await fetch(current, {
      headers: { ...headers, 'X-Fetch-No-Redirect': '1', 'X-Fetch-Timeout-Ms': '15000' },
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

async function readBytesViaServer(
  config: OpenListConfig,
  path: string,
  range?: string,
): Promise<{ status: number; contentType: string; body: Uint8Array }> {
  const request = await buildStreamRequest(config, path)
  const headers: Record<string, string> = { ...(request.headers || {}) }
  if (range) headers['Range'] = range
  const resp = await fetchFollowRedirects(request.url, headers)
  if (!resp.ok && resp.status !== 206) {
    return { status: resp.status, contentType: 'text/plain', body: new TextEncoder().encode(`Fetch failed: ${resp.status}`) }
  }
  const contentType = resp.headers.get('content-type') || 'application/octet-stream'
  const buf = await resp.arrayBuffer()
  return { status: 200, contentType, body: new Uint8Array(buf) }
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
      const info = await getFile(config, path)
      if (!info.thumb) {
        return jsonResponse({ error: 'No cover available' }, 404)
      }
      const thumbUrl = resolveAbsoluteUrl(config, info.thumb)
      if (!thumbUrl) {
        return jsonResponse({ error: 'Unsupported thumb url' }, 502)
      }
      const resp = await fetchFollowRedirects(thumbUrl, {})
      if (!resp.ok) {
        return jsonResponse({ error: `Cover fetch failed: ${resp.status}` }, 502)
      }
      const contentType = resp.headers.get('content-type') || 'image/jpeg'
      const buf = await resp.arrayBuffer()
      return { statusCode: 200, headers: { 'Content-Type': contentType }, body: new Uint8Array(buf) }
    } catch (e) {
      return jsonResponse({ error: String((e as Error)?.message || e) }, 502)
    }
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

    try {
      // 找同级 .lrc:优先用 fs/get 的 related;fs/get 失败或 related 为空时回退列目录
      const lastSlash = path.lastIndexOf('/')
      const parent = lastSlash <= 0 ? '/' : path.substring(0, lastSlash)
      const baseName = stripExtension(path.substring(lastSlash + 1))
      let related: string[] = []
      try {
        const info = await getFile(config, path)
        related = info.related || []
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
          if (text) return jsonResponse({ code: 0, data: { lyric: text, tlyric: '', rlyric: '', lxlyric: '' } })
        }
      }

      // 没有同名 .lrc 时,尝试从音频内嵌标签(USLT / FLAC VORBIS / MP4 ©lyr)读取歌词
      const head = await readBytesViaServer(config, path, `bytes=0-${LYRIC_RANGE_BYTES - 1}`)
      if (head.status === 200 || head.status === 206) {
        const embedded = extractEmbeddedLyric(head.body)
        if (embedded) {
          return jsonResponse({ code: 0, data: { lyric: embedded, tlyric: '', rlyric: '', lxlyric: '' } })
        }
      }
      return fail('Lyric not found')
    } catch (e) {
      return fail(String((e as Error)?.message || e))
    }
  })
}
