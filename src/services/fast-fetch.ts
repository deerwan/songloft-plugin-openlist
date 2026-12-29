// 高速二进制 fetch 桥接 — 绕过宿主 polyfill 的 Response.arrayBuffer() 慢路径。
//
// 根因:宿主 polyfill.go 的 arrayBuffer() 是逐字节 hex.substr(i*2,2)+parseInt,
// 8MB 封面 = 800 万次字符串切片,在单线程 QuickJS 里耗时 20~30s,并阻塞同批所有
// 封面/歌词/播放请求。Go 侧 __go_fetch_async 的异步帧里本来就有 bodyHex,
// 本模块在 onInit 时挂接 __go_pop_async_result 取走 bodyHex,用查表一次性转换:
//   - hexToBytes:逐字节查表(~50x 快于 substr+parseInt)
//   - hexToBase64:每 3 字节 2 次查表,可直接交给 stream.write(b64,{base64:true}) 零编解码

export interface RawFetchResult {
  ok: boolean
  status: number
  headers: Record<string, string>
  body: string
  bodyHex: string
  error: string
}

const HEX_VAL = new Int8Array(256).fill(-1)
for (let i = 0; i < 10; i++) HEX_VAL[48 + i] = i
for (let i = 0; i < 6; i++) { HEX_VAL[65 + i] = 10 + i; HEX_VAL[97 + i] = 10 + i }

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
// 3 位十六进制(12bit) → 2 个 base64 字符
const HEX3_TO_B64: string[] = new Array(4096)
for (let v = 0; v < 4096; v++) {
  HEX3_TO_B64[v] = B64_CHARS[(v >>> 6) & 63] + B64_CHARS[v & 63]
}

/** hex 字符串转 Uint8Array(查表,无 substr/parseInt) */
export function hexToBytes(hex: string): Uint8Array {
  const len = hex.length >> 1
  const out = new Uint8Array(len)
  for (let i = 0, j = 0; i < len; i++, j += 2) {
    out[i] = (HEX_VAL[hex.charCodeAt(j)] << 4) | HEX_VAL[hex.charCodeAt(j + 1)]
  }
  return out
}

/** hex 字符串直接转 base64(无需先生成 Uint8Array 或二进制字符串) */
export function hexToBase64(hex: string): string {
  // 宿主注册了原生 __go_buffer_to_string(dataHex,'base64'):Go 侧 hex.Decode + base64.Encode,
  // 比在 QuickJS 里逐字节查表再快一个数量级;非宿主环境回退到查表实现
  const g = globalThis as any
  if (typeof g.__go_buffer_to_string === 'function') {
    try { return g.__go_buffer_to_string(hex, 'base64') } catch { /* 回退 */ }
  }
  const triples = Math.floor(hex.length / 6)
  let out = ''
  let chunk = ''
  for (let i = 0, j = 0; i < triples; i++, j += 6) {
    const a = (HEX_VAL[hex.charCodeAt(j)] << 8) | (HEX_VAL[hex.charCodeAt(j + 1)] << 4) | HEX_VAL[hex.charCodeAt(j + 2)]
    const b = (HEX_VAL[hex.charCodeAt(j + 3)] << 8) | (HEX_VAL[hex.charCodeAt(j + 4)] << 4) | HEX_VAL[hex.charCodeAt(j + 5)]
    chunk += HEX3_TO_B64[a] + HEX3_TO_B64[b]
    if ((i & 511) === 511) { out += chunk; chunk = '' }
  }
  const rem = hex.length - triples * 6
  const p = triples * 6
  if (rem === 2) {
    const a = (HEX_VAL[hex.charCodeAt(p)] << 4) | HEX_VAL[hex.charCodeAt(p + 1)]
    chunk += B64_CHARS[a >>> 2] + B64_CHARS[(a & 3) << 4] + '=='
  } else if (rem === 4) {
    const a = (HEX_VAL[hex.charCodeAt(p)] << 4) | HEX_VAL[hex.charCodeAt(p + 1)]
    const b = (HEX_VAL[hex.charCodeAt(p + 2)] << 4) | HEX_VAL[hex.charCodeAt(p + 3)]
    chunk += B64_CHARS[a >>> 2] + B64_CHARS[((a & 3) << 4) | (b >>> 4)] + B64_CHARS[(b & 15) << 2] + '='
  }
  return out + chunk
}

let installed = false
const pending = new Map<string, (res: RawFetchResult) => void>()

/** 挂接宿主异步结果泵,截取 fetch 帧里的 bodyHex (仅拦截,不修改返回值) */
export function installFastFetch(): void {
  if (installed) return
  installed = true
  const g = globalThis as any
  const origPop = g.__go_pop_async_result
  const origFetch = g.__go_fetch_async
  if (typeof origPop !== 'function' || typeof origFetch !== 'function') return

  g.__go_pop_async_result = function (...args: any[]) {
    const frame = origPop.apply(this, args)
    if (typeof frame === 'string' && frame.length > 0) {
      const nl = frame.indexOf('\n')
      if (nl > 0) {
        const header = frame.substring(0, nl)
        const t1 = header.indexOf('\t')
        const t2 = header.indexOf('\t', t1 + 1)
        if (t1 > 0 && t2 > t1) {
          const id = header.substring(0, t1)
          const ok = header.charAt(t1 + 1) === '1'
          const type = header.substring(t2 + 1)
          const resolve = pending.get(id)
          if (resolve) {
            pending.delete(id)
            const data = frame.substring(nl + 1)
            let obj: any = null
            try { if (ok && type === 'fetch') obj = JSON.parse(data) } catch { /* ignore */ }
            resolve({
              ok: ok && !!obj && obj.status >= 200 && obj.status < 400,
              status: obj?.status || 0,
              headers: obj?.headers || {},
              body: obj?.body || '',
              bodyHex: obj?.bodyHex || '',
              error: obj?.error || (ok ? '' : data),
            })
            // 这条 fetch 由本模块直接发起,宿主 __asyncCallbacks 无对应回调;
            // 用空载荷替换原帧,省掉宿主 __pumpAsyncResults 对 2 倍体积 hex JSON 的二次 parse
            return header + '\n{}'
          }
        }
      }
    }
    return frame
  }
}

/** 与宿主 fetch 等价,但返回原始 bodyHex(避免 polyfill 逐字节 arrayBuffer 慢路径) */
export async function fastFetchRaw(url: string, headers: Record<string, string>, timeoutMs = 10000): Promise<RawFetchResult> {
  const g = globalThis as any
  if (!installed || typeof g.__go_fetch_async !== 'function') {
    // 非宿主环境(测试/降级):走标准 fetch
    try {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
      const resp = await fetch(url, { headers, ...(controller ? { signal: controller.signal } : {}) })
      if (timer) clearTimeout(timer)
      const buf = await resp.arrayBuffer()
      const bytes = new Uint8Array(buf)
      let hex = ''
      for (let i = 0; i < bytes.length; i++) hex += ('0' + bytes[i].toString(16)).slice(-2)
      return {
        ok: resp.ok || resp.status === 206,
        status: resp.status,
        headers: Object.fromEntries(resp.headers.entries()),
        body: '',
        bodyHex: hex,
        error: resp.ok || resp.status === 206 ? '' : `HTTP ${resp.status}`,
      }
    } catch (e) {
      return { ok: false, status: 0, headers: {}, body: '', bodyHex: '', error: String((e as Error)?.message || e) }
    }
  }

  let id = ''
  try {
    id = String(g.__go_fetch_async(String(url), 'GET', JSON.stringify(headers || {}), ''))
  } catch (e) {
    return { ok: false, status: 0, headers: {}, body: '', bodyHex: '', error: String((e as Error)?.message || e) }
  }
  return await new Promise<RawFetchResult>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve({ ok: false, status: 0, headers: {}, body: '', bodyHex: '', error: `fetch timeout ${timeoutMs}ms` })
    }, timeoutMs + 2000)
    pending.set(id, (res) => {
      clearTimeout(timer)
      resolve(res)
    })
  })
}
