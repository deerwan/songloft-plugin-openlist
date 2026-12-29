// 播放直链组装 — 把 source_data(configName + path)解析成可播放 URL
//
// 策略:
// 1. fs/get 返回的 raw_url 指向 OpenList 服务器自身(代理/本地路径,
//    如 /p/ 或 DownProxyURL)→ 稳定链接,直接使用
// 2. raw_url 指向第三方网盘 CDN → 是调用时刻的一次性快照,可能很快过期
//    (暂停久了/切后台恢复时失效),弃用,改走下载路由实时解析
// 3. 其余情况(含 raw_url 为空)统一回退到 OpenList 下载路由
//    /d/<path>?sign=<sign>:每次请求重新解析新直链并 302,不受快照过期影响
// 无论哪种方式都保留 sign 签名参数,避免开启 sign_all 的服务器拒绝访问。

import type { OpenListConfig, OpenListFileInfo } from '../types'
import { isAudioFile } from '../types'
import { getPublicHost } from '../config'
import { getFile, resolveSignedUrl, listFiles, getCachedProxyPrefix } from './openlist-client'

/** 拉取音频头部字节(供标签/歌词解析),带 Range 限制避免整首下载 */
export async function readAudioHead(config: OpenListConfig, path: string, bytes = 128 * 1024): Promise<Uint8Array> {
  let url: string
  try {
    url = (await getCachedStreamRequest(config, path)).url
  } catch (err) {
    if (/object not found/i.test(String((err as Error)?.message || err))) {
      url = await resolveSignedUrl(config, path)
    } else {
      throw err
    }
  }
  const resp = await fetch(url, {
    headers: { Range: `bytes=0-${bytes - 1}`, 'X-Fetch-Timeout-Ms': '10000' },
  })
  if (!resp.ok && resp.status !== 206) {
    throw new Error(`Audio head fetch failed: ${resp.status}`)
  }
  return new Uint8Array(await resp.arrayBuffer())
}

export interface StreamRequest {
  url: string
  headers?: Record<string, string>
  info?: OpenListFileInfo
}

function encodePathSegments(path: string): string {
  return path.split('/').map(s => (s ? encodeURIComponent(s) : '')).join('/')
}

/** 取 URL 的 scheme://host[:port] 前缀,用于判断是否指向同一服务器 */
function originOf(url: string): string {
  const m = url.match(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]+/i)
  return m ? m[0].toLowerCase() : ''
}

/**
 * 解析播放直链。失败抛错,由 createMusicUrlHandler 统一转成 404。
 * 返回 { url },headers 目前不需要(raw_url 通常自带 CDN 签名)。
 */
export async function buildStreamRequest(
  config: OpenListConfig,
  path: string,
): Promise<StreamRequest> {
  if (!path || !path.startsWith('/')) {
    throw new Error('Invalid OpenList file path')
  }

  // SMB 对含空格路径的 fs/get 会稳定返回 object not found,记住后直接走 /p/ 回退,
  // 避免每首含空格歌曲每次冷解析都白打一次失败请求
  const key = `${config.name}|${path}`
  if (spacePathFallback.has(key)) {
    try {
      return { url: await resolveSignedUrl(config, path) }
    } catch {
      spacePathFallback.delete(key)
    }
  }

  let info: Awaited<ReturnType<typeof getFile>>
  try {
    info = await getFile(config, path)
  } catch (err) {
    // 部分 SMB 存储对路径含空格的文件在 fs/get 上报 object not found,
    // 回退到 fs/list 的 sign + /p/ 代理前缀,仍可实时拿到可播放直链
    if (/object not found/i.test(String((err as Error)?.message || err))) {
      if (path.indexOf(' ') >= 0) spacePathFallback.add(key)
      return { url: await resolveSignedUrl(config, path) }
    }
    throw err
  }
  const base = config.url.replace(/\/+$/, '')

  if (info.rawUrl) {
    let url = info.rawUrl
    // 个别驱动返回相对路径,补全为服务器绝对地址
    if (url.startsWith('/')) {
      url = base + url
    }
    // 指向 OpenList 服务器自身的链接(代理/本地)是稳定的,直接使用
    if (originOf(url) === originOf(config.url)) {
      if (info.sign && !/[?&]sign=/.test(url)) {
        url += (url.includes('?') ? '&' : '?') + `sign=${encodeURIComponent(info.sign)}`
      }
      return { url, info }
    }
    // 第三方 CDN 直链是快照,可能已过期 → 落入下方 /d 路由实时解析
  }

  // 下载路由:每次请求重新解析新直链,天然新鲜
  let url = `${base}/d${encodePathSegments(path)}`
  if (info.sign) {
    url += `?sign=${encodeURIComponent(info.sign)}`
  }
  return { url, info }
}

// ===== 直链解析缓存(播放 / 封面 / 歌词共用) =====
// 每次 fs/get 都是一次 OpenList API 往返。列表并发渲染时一首歌可能触发
// 直链 + 封面 + 歌词多条请求,共享这一层缓存可把每首的 API 调用压到 1 次。

const URL_CACHE_MAX_ENTRIES = 600
const URL_TTL_MS = 2 * 60 * 60 * 1000

interface CachedUrl {
  request: StreamRequest
  expiresAt: number
}

const urlCache = new Map<string, CachedUrl>()
/** 已确认 fs/get 报 object not found 的含空格路径,后续直接走 /p/ 签名回退 */
const spacePathFallback = new Set<string>()
const siblingWarmInFlight = new Set<string>()

function urlCacheKey(configName: string, path: string): string {
  return `${configName}|${path}`
}

function putUrlCache(key: string, request: StreamRequest): void {
  urlCache.delete(key)
  urlCache.set(key, { request, expiresAt: Date.now() + URL_TTL_MS })
  while (urlCache.size > URL_CACHE_MAX_ENTRIES) {
    const oldest = urlCache.keys().next().value
    if (oldest === undefined) break
    urlCache.delete(oldest)
  }
}

/**
 * 同目录兄弟歌曲直链预热:一次 fs/list 拿到同目录全部文件 sign,
 * 结合已记录的 /p/ 代理前缀直接构造直链,让「下一首」解析零上游请求。
 * 后台异步执行,失败静默忽略。
 */
async function warmSiblingUrls(config: OpenListConfig, path: string): Promise<void> {
  const lastSlash = path.lastIndexOf('/')
  if (lastSlash < 0) return
  const parent = lastSlash <= 0 ? '/' : path.substring(0, lastSlash)
  const warmKey = `${config.name}|${parent}`
  if (siblingWarmInFlight.has(warmKey)) return
  siblingWarmInFlight.add(warmKey)
  try {
    const prefix = getCachedProxyPrefix(config)
    if (!prefix) return
    const items = await listFiles(config, parent, 100)
    const base = `${prefix.origin}${prefix.relPrefix}`
    for (const item of items) {
      if (item.isDir || !isAudioFile(item.name)) continue
      const p = parent === '/' ? `/${item.name}` : `${parent}/${item.name}`
      const key = urlCacheKey(config.name, p)
      if (urlCache.has(key)) continue
      let url = base + encodePathSegments(p.replace(/^\/+/, ''))
      if (item.sign) url += `?sign=${encodeURIComponent(item.sign)}`
      putUrlCache(key, { url })
    }
  } catch { /* 预热失败不影响主流程 */ } finally {
    siblingWarmInFlight.delete(warmKey)
  }
}

/** 命中缓存时零上游请求;未命中则实时解析并缓存 OpenList 自身稳定直链 */
export async function getCachedStreamRequest(config: OpenListConfig, path: string): Promise<StreamRequest> {
  const key = urlCacheKey(config.name, path)
  const hit = urlCache.get(key)
  if (hit) {
    if (hit.expiresAt > Date.now()) {
      urlCache.delete(key)
      urlCache.set(key, hit)
      return hit.request
    }
    urlCache.delete(key)
  }
  const request = await buildStreamRequest(config, path)
  const base = config.url.replace(/\/+$/, '')
  // 第三方 CDN 快照会过期,不缓存;只缓存 OpenList 自身 /p/ 或相对直链
  if (!/^https?:\/\//i.test(request.url) || request.url.indexOf(base) === 0) {
    putUrlCache(key, request)
    // 音频直链解析后,后台预热同目录兄弟歌曲(列表/专辑顺序播放时下一首直接命中)
    if (isAudioFile(path)) setTimeout(() => { void warmSiblingUrls(config, path) }, 0)
  }
  return request
}

export function clearStreamUrlCache(configName: string): void {
  for (const key of Array.from(urlCache.keys())) {
    if (key.startsWith(`${configName}|`)) urlCache.delete(key)
  }
  for (const key of Array.from(spacePathFallback)) {
    if (key.startsWith(`${configName}|`)) spacePathFallback.delete(key)
  }
}

export function streamUrlCacheStats(): { urls: number; maxUrls: number } {
  return { urls: urlCache.size, maxUrls: URL_CACHE_MAX_ENTRIES }
}

// ===== 对外流 token(供音箱直连的 /stream/:token 与 topone 直推) =====
//
// token = base64url(JSON{ configName, path })。token 本身无状态、永不过期,
// 每次访问 /stream/:token 才实时解析新直链并 302,因此这个 URL 可安全持久化。
// QuickJS 无 Buffer,用 TextEncoder/TextDecoder + btoa/atob 实现 UTF-8 安全编解码。

export interface StreamTokenData {
  configName: string
  path: string
}

export function encodeStreamToken(data: StreamTokenData): string {
  const bytes = new TextEncoder().encode(JSON.stringify(data))
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function decodeStreamToken(token: string): StreamTokenData {
  const b64 = token.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  const data = JSON.parse(new TextDecoder('utf-8').decode(bytes))
  if (!data || typeof data.configName !== 'string' || typeof data.path !== 'string') {
    throw new Error('invalid stream token payload')
  }
  return data as StreamTokenData
}

function isLoopbackUrl(url: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|::1)(:|\/|$)/i.test(url)
}

/**
 * 构造音箱可直连的对外流 URL(指向本插件 /stream/:token,publicPaths 免鉴权)。
 * 对外地址推导优先级:手动配置的 publicHost → 宿主地址非回环 → 网卡 LAN 地址。
 * Docker 部署时后两者均不可用(容器网卡 172.x 被宿主过滤),必须配置 publicHost。
 * 推导不出音箱可达地址时返回空串 → 上层置空 url,回退入库播放。
 */
export async function buildPublicStreamUrl(data: StreamTokenData): Promise<string> {
  try {
    // 1. 手动配置的对外地址优先(最可靠,可覆盖 Docker/反代场景)
    const publicHost = await getPublicHost()
    if (publicHost && !isLoopbackUrl(publicHost)) {
      return `${publicHost}/api/v1/jsplugin/openlist/stream/${encodeURIComponent(encodeStreamToken(data))}`
    }

    // 2. 宿主地址非回环直接用;回环则取网卡 LAN 地址替换主机(保留端口)
    let base = ''
    let hostUrl = ''
    try {
      hostUrl = (await songloft.plugin.getHostUrl()) || ''
      if (hostUrl) {
        const u = new URL(hostUrl)
        base = `${u.protocol}//${u.host}`
      }
    } catch { /* ignore */ }

    if (!base || isLoopbackUrl(base)) {
      const addrs = await songloft.plugin.getNetworkAddresses()
      const lan = addrs && addrs[0]
      if (lan) {
        let port = ''
        try { port = new URL(hostUrl).port } catch { /* ignore */ }
        base = `http://${lan}${port ? ':' + port : ''}`
      }
    }

    if (!base || isLoopbackUrl(base)) {
      songloft.log.info('[OpenList] stream url: no reachable host (loopback only), fallback to import-only')
      return ''
    }
    return `${base.replace(/\/+$/, '')}/api/v1/jsplugin/openlist/stream/${encodeURIComponent(encodeStreamToken(data))}`
  } catch (e) {
    songloft.log.warn(`[OpenList] buildPublicStreamUrl failed: ${String((e as Error)?.message || e)}`)
    return ''
  }
}
