import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'

const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com/'
const CDN_UPLOAD_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c/upload'
const ILINK_APP_ID = 'bot'
const ILINK_CLIENT_VERSION = (2 << 16) | (4 << 8) | 6
const TEXT_LIMIT = 1800

export const MEDIA_TYPE = {
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
}

export const ITEM_TYPE = {
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.heic', '.heif'])
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v'])

export function inferMediaKind(filePath, explicitKind) {
  if (explicitKind && ['image', 'file', 'video'].includes(explicitKind)) {
    return explicitKind
  }
  const ext = extname(filePath).toLowerCase()
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (VIDEO_EXTS.has(ext)) return 'video'
  return 'file'
}

export function encryptAesEcb(plaintext, keyBytes) {
  const cipher = createCipheriv('aes-128-ecb', keyBytes, null)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

export function decryptAesEcb(ciphertext, keyBytes) {
  const decipher = createDecipheriv('aes-128-ecb', keyBytes, null)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

export function encodeAesKeyForMedia(aesKeyHex) {
  // Matches WeChat iLink inbound/outbound convention: base64(utf8(32-char hex))
  return Buffer.from(String(aesKeyHex), 'utf8').toString('base64')
}

function randomUin() {
  return Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64')
}

function withSlash(url) {
  return `${String(url || DEFAULT_BASE_URL).replace(/\/+$/, '')}/`
}

function buildHeaders(token) {
  return {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(ILINK_CLIENT_VERSION),
    'content-type': 'application/json',
    'X-WECHAT-UIN': randomUin(),
    ...(token ? { authorization: `Bearer ${token}`, AuthorizationType: 'ilink_bot_token' } : {}),
  }
}

export async function ilinkPost({ baseUrl, token, endpoint, body, timeoutMs = 20_000, fetchImpl = globalThis.fetch }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
  timer.unref?.()
  let response
  let rawText
  try {
    response = await fetchImpl(`${withSlash(baseUrl)}ilink/bot/${endpoint}`, {
      method: 'POST',
      headers: buildHeaders(token),
      body: JSON.stringify({ ...body, base_info: { channel_version: 'ds-bot' } }),
      signal: controller.signal,
    })
    rawText = await response.text()
  } catch (err) {
    const cause = err?.cause?.code ?? err?.cause?.message ?? err?.message ?? String(err)
    throw new Error(`iLink ${endpoint} 网络失败: ${cause}`)
  } finally {
    clearTimeout(timer)
  }

  let parsed = {}
  if (rawText) {
    try { parsed = JSON.parse(rawText) } catch {
      throw new Error(`iLink ${endpoint} 返回了无法解析的响应 (HTTP ${response.status})`)
    }
  }
  if (!response.ok) {
    throw new Error(`iLink ${endpoint} HTTP ${response.status}: ${parsed?.errmsg ?? rawText.slice(0, 200)}`)
  }
  return parsed
}

export function classifySendError(answer) {
  const code = answer?.errcode ?? answer?.ret
  if (code === undefined || Number(code) === 0) return null
  const num = Number(code)
  if (num === -2) {
    return {
      code: -2,
      expiredContextToken: true,
      message: `微信拒发 (ret=-2: ${answer?.errmsg ?? 'context_token expired/invalid'})。需要对方先在微信给该机器人发任意一条消息以刷新 context_token 后再发。`,
    }
  }
  if (num === -14) {
    return {
      code: -14,
      sessionExpired: true,
      message: `微信会话已过期 (errcode=-14: ${answer?.errmsg ?? 'session timeout'})，需重新扫码登录。`,
    }
  }
  return {
    code: num,
    message: `微信拒发 (code=${num}, errmsg=${answer?.errmsg ?? 'unknown'})`,
  }
}

/**
 * Upload a local file to WeChat iLink CDN with AES-128-ECB encryption.
 */
export async function uploadMediaToCdn({
  baseUrl,
  token,
  toUserId,
  filePath,
  kind,
  fetchImpl = globalThis.fetch,
}) {
  const st = statSync(filePath)
  if (!st.isFile()) throw new Error(`路径不是普通文件: ${filePath}`)
  if (st.size === 0) throw new Error(`文件为空，无法发送: ${filePath}`)

  const rawBytes = readFileSync(filePath)
  const rawMd5 = createHash('md5').update(rawBytes).digest('hex')
  const aesKeyBytes = randomBytes(16)
  const aesKeyHex = aesKeyBytes.toString('hex')
  const encryptedBytes = encryptAesEcb(rawBytes, aesKeyBytes)
  const filekey = randomBytes(16).toString('hex')

  const mediaType = kind === 'image'
    ? MEDIA_TYPE.IMAGE
    : kind === 'video'
      ? MEDIA_TYPE.VIDEO
      : MEDIA_TYPE.FILE

  const uploadMeta = await ilinkPost({
    baseUrl,
    token,
    endpoint: 'getuploadurl',
    body: {
      filekey,
      media_type: mediaType,
      to_user_id: toUserId,
      rawsize: rawBytes.length,
      rawfilemd5: rawMd5,
      filesize: encryptedBytes.length,
      no_need_thumb: true,
      aeskey: aesKeyHex,
    },
    timeoutMs: 20_000,
    fetchImpl,
  })

  const metaErr = classifySendError(uploadMeta)
  if (metaErr) {
    const e = new Error(`getuploadurl 失败: ${metaErr.message}`)
    e.ilinkCode = metaErr.code
    throw e
  }

  const uploadUrl = uploadMeta.upload_full_url
    ? String(uploadMeta.upload_full_url)
    : uploadMeta.upload_param
      ? `${CDN_UPLOAD_BASE}?encrypted_query_param=${encodeURIComponent(String(uploadMeta.upload_param))}&filekey=${encodeURIComponent(filekey)}`
      : ''

  if (!uploadUrl) {
    throw new Error(`getuploadurl 未返回 upload_param/upload_full_url: ${JSON.stringify(uploadMeta).slice(0, 200)}`)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('CDN upload timeout')), 90_000)
  timer.unref?.()
  let cdnRes
  try {
    cdnRes = await fetchImpl(uploadUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(encryptedBytes.length),
      },
      body: encryptedBytes,
      signal: controller.signal,
    })
  } catch (err) {
    const cause = err?.cause?.code ?? err?.cause?.message ?? err?.message ?? String(err)
    throw new Error(`微信 CDN 上传失败: ${cause}`)
  } finally {
    clearTimeout(timer)
  }

  if (!cdnRes.ok) {
    const errText = await cdnRes.text().catch(() => '')
    throw new Error(`微信 CDN 上传返回 HTTP ${cdnRes.status}: ${errText.slice(0, 200)}`)
  }

  const downloadParam = cdnRes.headers.get('x-encrypted-param')
  if (!downloadParam) {
    throw new Error('微信 CDN 上传成功但响应头缺少 x-encrypted-param')
  }

  return {
    fileName: basename(filePath),
    rawSize: rawBytes.length,
    encryptedSize: encryptedBytes.length,
    rawMd5,
    aesKeyHex,
    aesKeyBase64: encodeAesKeyForMedia(aesKeyHex),
    downloadParam,
  }
}

export function buildMediaItem(kind, uploaded, fileNameOverride) {
  const media = {
    encrypt_query_param: uploaded.downloadParam,
    aes_key: uploaded.aesKeyBase64,
    encrypt_type: 1,
  }

  if (kind === 'image') {
    return {
      type: ITEM_TYPE.IMAGE,
      image_item: {
        media,
        mid_size: uploaded.encryptedSize,
      },
    }
  }
  if (kind === 'video') {
    return {
      type: ITEM_TYPE.VIDEO,
      video_item: {
        media,
        video_size: uploaded.encryptedSize,
      },
    }
  }
  return {
    type: ITEM_TYPE.FILE,
    file_item: {
      media,
      file_name: fileNameOverride || uploaded.fileName,
      md5: uploaded.rawMd5,
      len: String(uploaded.rawSize),
    },
  }
}

export async function sendWeixinItem({
  baseUrl,
  token,
  toUserId,
  contextToken,
  item,
  fetchImpl = globalThis.fetch,
}) {
  const clientId = `dsh-wxmedia-${randomBytes(8).toString('hex')}`
  const answer = await ilinkPost({
    baseUrl,
    token,
    endpoint: 'sendmessage',
    body: {
      msg: {
        from_user_id: '',
        to_user_id: toUserId,
        client_id: clientId,
        message_type: 2,
        message_state: 2,
        item_list: [item],
        ...(contextToken ? { context_token: contextToken } : {}),
      },
    },
    timeoutMs: 20_000,
    fetchImpl,
  })
  return { clientId, answer }
}

export async function sendWeixinText({
  baseUrl,
  token,
  toUserId,
  contextToken,
  text,
  fetchImpl = globalThis.fetch,
}) {
  const str = String(text ?? '').trim()
  if (!str) return []
  const results = []
  for (let i = 0; i < str.length; i += TEXT_LIMIT) {
    const chunk = str.slice(i, i + TEXT_LIMIT)
    const res = await sendWeixinItem({
      baseUrl,
      token,
      toUserId,
      contextToken,
      item: { type: ITEM_TYPE.TEXT, text_item: { text: chunk } },
      fetchImpl,
    })
    results.push(res)
    const err = classifySendError(res.answer)
    if (err) {
      const e = new Error(err.message)
      e.ilinkCode = err.code
      e.ilinkAnswer = res.answer
      throw e
    }
  }
  return results
}

export async function probeWeixinConfig({ baseUrl, token, userId, fetchImpl = globalThis.fetch }) {
  return ilinkPost({
    baseUrl,
    token,
    endpoint: 'getconfig',
    body: { ilink_user_id: userId },
    timeoutMs: 10_000,
    fetchImpl,
  })
}

export async function sendWeixinTyping({ baseUrl, token, userId, status = 1, fetchImpl = globalThis.fetch }) {
  const cfg = await probeWeixinConfig({ baseUrl, token, userId, fetchImpl }).catch(() => null)
  const ticket = String(cfg?.typing_ticket ?? '')
  if (!ticket) return false
  await ilinkPost({
    baseUrl,
    token,
    endpoint: 'sendtyping',
    body: { ilink_user_id: userId, typing_ticket: ticket, status },
    timeoutMs: 8_000,
    fetchImpl,
  }).catch(() => {})
  return true
}
