// 从音频头部识别/提取内嵌封面(FLAC PICTURE、MP3 ID3v2 APIC、MP4/M4A covr)。
// 只解析头部拿到「图片起始偏移 + 大小」,再用一次精准 Range 只取图片字节,
// 兼容 1MB~8MB 超大内嵌封面,避免拉取整段音频前缀。
// QuickJS 兼容:不使用 Buffer,仅用 Uint8Array 与 TextDecoder。

export interface CoverHint {
  mime: string
  offset: number
  dataLength: number
}

export interface EmbeddedCover {
  mime: string
  data: Uint8Array
}

function u32be(b: Uint8Array, i: number): number {
  return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0
}

function synchsafe32(b: Uint8Array, i: number): number {
  return ((b[i] & 0x7f) << 21) | ((b[i + 1] & 0x7f) << 14) | ((b[i + 2] & 0x7f) << 7) | (b[i + 3] & 0x7f)
}

function ascii(b: Uint8Array, start: number, end: number): string {
  let s = ''
  for (let i = start; i < end && i < b.length; i++) s += String.fromCharCode(b[i])
  return s
}

function nullTerminatedLatin1(b: Uint8Array, start: number, end: number): { text: string; next: number } {
  let p = start
  while (p < end && b[p] !== 0) p++
  return { text: ascii(b, start, p), next: Math.min(end, p + 1) }
}

function skipDesc(b: Uint8Array, start: number, end: number, encoding: number): number {
  if (encoding === 1 || encoding === 2) {
    let p = start
    while (p + 1 < end && !(b[p] === 0 && b[p + 1] === 0)) p += 2
    return Math.min(end, p + 2)
  }
  let p = start
  while (p < end && b[p] !== 0) p++
  return Math.min(end, p + 1)
}

function inspectFlac(b: Uint8Array): CoverHint | null {
  let pos = 4
  while (pos + 4 <= b.length) {
    const header = b[pos]
    const blockType = header & 0x7f
    const len = ((b[pos + 1] << 16) | (b[pos + 2] << 8) | b[pos + 3])
    const start = pos + 4
    const end = Math.min(b.length, start + len)
    if (blockType === 6 && start + 32 <= end) {
      const mimeLen = u32be(b, start + 4)
      if (start + 8 + mimeLen > end) return null
      const mime = ascii(b, start + 8, start + 8 + mimeLen).trim() || 'image/jpeg'
      let q = start + 8 + mimeLen
      if (q + 4 > end) return null
      const descLen = u32be(b, q)
      q += 4 + descLen + 16 // desc + width/height/depth/colors
      if (q + 4 > end) return null
      const dataLength = u32be(b, q)
      q += 4
      if (dataLength <= 0) return null
      return { mime, offset: q, dataLength }
    }
    if (header & 0x80) break
    if (len <= 0) break
    pos = end
  }
  return null
}

function inspectId3(b: Uint8Array): CoverHint | null {
  if (b.length < 10) return null
  const major = b[3]
  const end = Math.min(b.length, 10 + synchsafe32(b, 6))
  let pos = 10
  while (pos + 10 <= end) {
    const id = ascii(b, pos, pos + 4)
    if (!/^[A-Z0-9]{4}$/.test(id)) break
    const size = major >= 4 ? synchsafe32(b, pos + 4) : u32be(b, pos + 4)
    const start = pos + 10
    const stop = Math.min(end, start + size)
    if (size <= 0 || stop <= start) break
    if (id === 'APIC' && start + 3 <= stop) {
      const encoding = b[start]
      const mimePart = nullTerminatedLatin1(b, start + 1, stop)
      const afterType = Math.min(stop, mimePart.next + 1)
      const dataStart = skipDesc(b, afterType, stop, encoding)
      const dataLength = stop - dataStart
      if (dataLength <= 0) return null
      return { mime: mimePart.text.trim() || 'image/jpeg', offset: dataStart, dataLength }
    }
    pos = stop
  }
  return null
}

function inspectMp4(b: Uint8Array): CoverHint | null {
  for (let i = 0; i + 24 < b.length; i++) {
    if (ascii(b, i, i + 4) !== 'covr') continue
    if (ascii(b, i + 8, i + 12) === 'data') {
      const boxSize = u32be(b, i + 4)
      const payloadStart = i + 20
      const boxEnd = Math.min(b.length, i + 4 + boxSize)
      if (boxEnd <= payloadStart) continue
      const kind = b[i + 15]
      const mime = kind === 14 ? 'image/png' : 'image/jpeg'
      return { mime, offset: payloadStart, dataLength: boxEnd - payloadStart }
    }
  }
  return null
}

/** 仅解析封面位置与大小,不拷贝图片数据 */
export function inspectEmbeddedCover(bytes: Uint8Array): CoverHint | null {
  if (!bytes || bytes.length < 12) return null
  const id3 = ascii(bytes, 0, 3)
  const head = ascii(bytes, 0, 4)
  if (id3 === 'ID3') return inspectId3(bytes)
  if (head === 'fLaC') return inspectFlac(bytes)
  if (ascii(bytes, 4, 8) === 'ftyp' || head === 'moov') return inspectMp4(bytes)
  return null
}

/** 提取完整内嵌封面;数据未读全时返回 null */
export function extractEmbeddedCover(bytes: Uint8Array): EmbeddedCover | null {
  const hint = inspectEmbeddedCover(bytes)
  if (!hint) return null
  const end = hint.offset + hint.dataLength
  if (end > bytes.length) return null
  const data = new Uint8Array(hint.dataLength)
  data.set(bytes.subarray(hint.offset, end))
  return { mime: hint.mime, data }
}
