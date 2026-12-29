// OpenList/AList REST 客户端 — 登录、token 缓存、fs/list、fs/get、fs/search
//
// 协议要点:
// - POST /api/auth/login 返回 { code, message, data: { token } }
// - 后续请求 Authorization 头直接放 token(不带 Bearer 前缀)
// - token 失效(HTTP 401)时自动重新登录并重试一次

import type { OpenListConfig, OpenListFileItem, OpenListFileInfo } from '../types'

interface TokenEntry {
  token: string
  expiresAt: number
}

// token 内存缓存:key = `${name}|${url}`
const tokenCache = new Map<string, TokenEntry>()

// 缓存有效期 6 小时(OpenList 默认 JWT 过期 48 小时,留足余量)
const TOKEN_TTL_MS = 6 * 60 * 60 * 1000

function cacheKey(config: OpenListConfig): string {
  return `${config.name}|${config.url}`
}

function baseUrl(config: OpenListConfig): string {
  return config.url.replace(/\/+$/, '')
}

/** OpenList 统一响应包装 */
interface ApiEnvelope<T> {
  code: number
  message: string
  data: T
}

/** 弱网:单次 API 请求给足 10s 预算,网络异常/5xx 自动重试一次(内部头不会转发到上游) */
const API_FETCH_TIMEOUT_MS = '10000'
const MAX_TRANSIENT_RETRIES = 1

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function errMsg(e: unknown): string {
  return String((e as Error)?.message || e)
}

async function postJson(url: string, body: Record<string, unknown>, token: string): Promise<Response> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Fetch-Timeout-Ms': API_FETCH_TIMEOUT_MS,
  }
  if (token) headers['Authorization'] = token
  return await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

async function parseEnvelope<T>(resp: Response): Promise<ApiEnvelope<T>> {
  const text = await resp.text()
  let json: ApiEnvelope<T>
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`Invalid JSON response (HTTP ${resp.status})`)
  }
  if (!json || typeof json.code !== 'number') {
    throw new Error(`Unexpected response format (HTTP ${resp.status})`)
  }
  return json
}

/** 登录获取 token。游客模式(无用户名)返回空 token */
export async function login(config: OpenListConfig): Promise<string> {
  if (!config.username) return ''
  const resp = await postJson(`${baseUrl(config)}/api/auth/login`, {
    username: config.username,
    password: config.password || '',
  }, '')
  const json = await parseEnvelope<{ token: string }>(resp)
  if (json.code !== 200 || !json.data || !json.data.token) {
    throw new Error(json.message || 'Login failed')
  }
  return json.data.token
}

async function getToken(config: OpenListConfig, force = false): Promise<string> {
  const key = cacheKey(config)
  const cached = tokenCache.get(key)
  if (!force && cached && cached.expiresAt > Date.now()) {
    return cached.token
  }
  const token = await login(config)
  tokenCache.set(key, { token, expiresAt: Date.now() + TOKEN_TTL_MS })
  return token
}

/** 配置删除后清理 token 缓存 */
export function clearToken(name: string): void {
  for (const key of Array.from(tokenCache.keys())) {
    if (key.startsWith(`${name}|`)) tokenCache.delete(key)
  }
}

/**
 * 带认证的 API 调用。
 * 注意:OpenList 的认证失败有两种形态,都要触发重登重试:
 *   1. HTTP 401
 *   2. HTTP 200 + envelope code 401(如 "Guest user is disabled" / token 过期)
 * 重试一次后仍失败则抛错。
 */
async function apiCall<T>(config: OpenListConfig, path: string, body: Record<string, unknown>): Promise<T> {
  const doCall = async (token: string): Promise<{ status: number; envelope: ApiEnvelope<T> | null; raw: string }> => {
    const resp = await postJson(`${baseUrl(config)}${path}`, body, token)
    const text = await resp.text()
    let envelope: ApiEnvelope<T> | null = null
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed.code === 'number') envelope = parsed
    } catch { /* 非 JSON,保留原始文本用于报错 */ }
    return { status: resp.status, envelope, raw: text }
  }

  type CallResult = Awaited<ReturnType<typeof doCall>>
  const isAuthError = (r: CallResult) => r.status === 401 || r.envelope?.code === 401
  // SMB 对含空格路径返回的 500 "object not found" 是确定性错误,
  // 不重试,直接让上层走 fs/list + /p/ 代理前缀回退,避免每次播放多等两轮
  const isDeterministicNotFound = (r: CallResult) =>
    r.envelope !== null && r.envelope.code === 500 && /object not found/i.test(r.envelope.message || '')
  const isTransient = (r: CallResult) =>
    !isDeterministicNotFound(r) && (r.status === 0 || r.status >= 500 || (r.envelope !== null && r.envelope.code >= 500))

  let token = await getToken(config)
  let authRetries = 0
  let transientRetries = 0
  let result: CallResult = { status: 0, envelope: null, raw: '' }

  while (true) {
    try {
      result = await doCall(token)
    } catch (e) {
      result = { status: 0, envelope: null, raw: errMsg(e) }
    }
    if (isAuthError(result) && authRetries < 1) {
      authRetries++
      tokenCache.delete(cacheKey(config))
      token = await getToken(config, true)
      continue
    }
    if (isTransient(result) && transientRetries < MAX_TRANSIENT_RETRIES) {
      transientRetries++
      await sleep(150 * transientRetries)
      continue
    }
    break
  }

  if (isAuthError(result)) {
    throw new Error(result.envelope?.message || 'Authentication failed (401)')
  }
  if (result.status === 0) {
    throw new Error(result.raw || 'Network error')
  }
  if (!result.envelope) {
    throw new Error(`Invalid JSON response (HTTP ${result.status})`)
  }
  if (result.envelope.code !== 200) {
    throw new Error(result.envelope.message || `API error code ${result.envelope.code}`)
  }
  return result.envelope.data
}

/** fs/list 响应中的单个对象 */
interface FsListObj {
  name: string
  size?: number
  is_dir?: boolean
  thumb?: string
  sign?: string
}

/** 列出目录内容(自动翻页;默认最多 5 页防止超大目录拖垮浏览请求,扫描任务可传更大值) */
const MAX_LIST_PAGES = 5
export async function listFiles(
  config: OpenListConfig,
  path: string,
  maxPages = MAX_LIST_PAGES,
): Promise<OpenListFileItem[]> {
  const perPage = 1000
  const all: FsListObj[] = []
  for (let page = 1; page <= maxPages; page++) {
    const data = await apiCall<{ content: FsListObj[] | null; total?: number }>(config, '/api/fs/list', {
      path: path || '/',
      page,
      per_page: perPage,
      refresh: false,
    })
    const content = data.content || []
    all.push(...content)
    if (content.length === 0) break
    // 部分实现会把 per_page 压到更小:有 total 时以 total 判断是否翻完,否则按页长度判断
    if (typeof data.total === 'number') {
      if (all.length >= data.total) break
    } else if (content.length < perPage) {
      break
    }
  }
  const parent = (path || '/').replace(/\/+$/, '') || '/'
  return all.map(o => ({
    path: parent === '/' ? `/${o.name}` : `${parent}/${o.name}`,
    name: o.name,
    size: o.size || 0,
    isDir: !!o.is_dir,
    thumb: o.thumb || '',
    sign: o.sign || '',
  }))
}

/** fs/search 响应中的单个节点 */
interface FsSearchNode {
  parent: string
  name: string
  is_dir?: boolean
  size?: number
}

/** 全局搜索(需服务端已建立索引;scope=2 仅搜文件) */
export async function searchFiles(
  config: OpenListConfig,
  keywords: string,
  page = 1,
  perPage = 100,
): Promise<OpenListFileItem[]> {
  const data = await apiCall<{ content: FsSearchNode[] | null }>(config, '/api/fs/search', {
    parent: '/',
    keywords,
    scope: 2,
    page,
    per_page: perPage,
  })
  return (data.content || []).map(n => ({
    path: (n.parent || '/').replace(/\/+$/, '') + `/${n.name}`,
    name: n.name,
    size: n.size || 0,
    isDir: !!n.is_dir,
  }))
}

/**
 * fs/search 不可用时的兜底搜索:服务端默认不启用搜索索引("none"),
 * 此时 /api/fs/search 报错。改用 fs/list 从根目录 BFS 递归遍历,
 * 客户端按文件名包含关键词过滤。节点数与命中数设上限保护,
 * 超大目录配合外层调用方的超时兜底,只返回已找到的部分。
 */
export async function walkSearchFiles(
  config: OpenListConfig,
  keyword: string,
  maxVisited = 30000,
  maxMatches = 50,
  deadlineMs = 5000,
): Promise<OpenListFileItem[]> {
  const kw = keyword.toLowerCase()
  const matches: OpenListFileItem[] = []
  const queue: string[] = ['/']
  const startedAt = Date.now()
  let visited = 0
  // 4 路并发列目录 + 时间预算:目录树很大(数千目录)时也保证在宿主 30s 调用超时内返回
  while (queue.length > 0 && visited < maxVisited && matches.length < maxMatches && Date.now() - startedAt < deadlineMs) {
    const batch = queue.splice(0, 4)
    const lists = await Promise.all(batch.map(async dir => {
      try {
        return await listFiles(config, dir)
      } catch (e) {
        songloft.log.warn(`[OpenList] walk search list failed at ${dir} on ${config.name}: ${String((e as Error)?.message || e)}`)
        return [] as OpenListFileItem[]
      }
    }))
    for (const items of lists) {
      visited += items.length
      for (const item of items) {
        if (item.isDir) {
          queue.push(item.path)
        } else if (item.name.toLowerCase().includes(kw)) {
          matches.push(item)
          if (matches.length >= maxMatches) break
        }
      }
      if (matches.length >= maxMatches) break
    }
  }
  return matches
}

function encodePathSegments(path: string): string {
  return path.split('/').map(s => (s ? encodeURIComponent(s) : '')).join('/')
}

function prefixKey(config: OpenListConfig): string {
  return `${config.name}|${config.url.replace(/\/+$/, '')}`
}

/**
 * 记录 OpenList 代理前缀(/p/<storageId>/<mountPath>/)。
 * 部分 SMB 存储对 fs/get 路径含空格的文件报 "object not found",
 * 但 fs/list 能给出 sign,配合这里记下的代理前缀即可拼出可下载的直链。
 */
interface ProxyPrefix {
  origin: string
  relPrefix: string
}
const proxyPrefixes = new Map<string, ProxyPrefix>()

function rememberProxyPrefix(config: OpenListConfig, path: string, rawUrl: string): void {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return
  let target: URL
  let base: URL
  try {
    target = new URL(rawUrl)
    base = new URL(config.url)
  } catch { return }
  if (target.origin !== base.origin) return
  const enc = encodePathSegments(path)
  if (!enc || !target.pathname.endsWith(enc)) return
  let relPrefix = target.pathname.slice(0, target.pathname.length - enc.length)
  if (relPrefix.startsWith('/p/')) {
    if (!relPrefix.endsWith('/')) relPrefix += '/'
    proxyPrefixes.set(prefixKey(config), { origin: target.origin, relPrefix })
  }
}

/** 已记录过的 /p/ 代理前缀(用于同目录批量预热,避免逐首 fs/get) */
export function getCachedProxyPrefix(config: OpenListConfig): { origin: string; relPrefix: string } | null {
  const hit = proxyPrefixes.get(prefixKey(config))
  return hit ? { origin: hit.origin, relPrefix: hit.relPrefix } : null
}

/** 从根目录开始找一个 fs/get 可用的无空格文件,采样出代理前缀(仅回退时执行) */
async function warmProxyPrefix(config: OpenListConfig): Promise<ProxyPrefix | null> {
  const key = prefixKey(config)
  const cached = proxyPrefixes.get(key)
  if (cached) return cached
  try {
    const roots = await listFiles(config, '/', 100)
    for (const dir of roots.filter(x => x.isDir).slice(0, 12)) {
      const items = await listFiles(config, dir.path, 100)
      for (const f of items) {
        if (f.isDir || /[\s?#]/.test(f.path)) continue
        try { await getFile(config, f.path) } catch { /* 继续找下一个样本 */ }
        const found = proxyPrefixes.get(key)
        if (found) return found
      }
    }
  } catch { /* 采样失败时退回普通流程 */ }
  return null
}

/** fs/get 对文件报 object not found 时,用 fs/list 的 sign + 代理前缀构造直链 */
export async function resolveSignedUrl(config: OpenListConfig, path: string): Promise<string> {
  const lastSlash = path.lastIndexOf('/')
  const parent = lastSlash <= 0 ? '/' : path.substring(0, lastSlash)
  const name = path.substring(lastSlash + 1)
  const items = await listFiles(config, parent, 100)
  const item = items.find(x => x.name === name)
  const prefix = await warmProxyPrefix(config)
  if (!item || !prefix) throw new Error(`object not found: ${path}`)
  const url = `${prefix.origin}${prefix.relPrefix}${encodePathSegments(path.replace(/^\/+/, ''))}`
  return item.sign ? `${url}?sign=${encodeURIComponent(item.sign)}` : url
}

/** fs/get 获取文件详情 + 直链(related 为同级同前缀名文件,含同名 .lrc 歌词) */
export async function getFile(config: OpenListConfig, path: string): Promise<OpenListFileInfo> {
  const data = await apiCall<{ raw_url?: string; sign?: string; thumb?: string; name?: string; related?: { name: string }[] }>(
    config, '/api/fs/get', { path },
  )
  rememberProxyPrefix(config, path, data.raw_url || '')
  return {
    rawUrl: data.raw_url || '',
    sign: data.sign || '',
    thumb: data.thumb || '',
    name: data.name || '',
    related: (data.related || []).map(o => o.name),
  }
}

/** 测试连接:登录 + 列根目录,返回根目录条目数 */
export async function testConnection(config: OpenListConfig): Promise<number> {
  const items = await listFiles(config, '/')
  return items.length
}
