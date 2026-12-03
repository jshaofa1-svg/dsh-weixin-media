import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  buildMediaItem,
  classifySendError,
  inferMediaKind,
  probeWeixinConfig,
  sendWeixinItem,
  sendWeixinText,
  uploadMediaToCdn,
} from './ilink.js'

/**
 * Symlinked (`link:`) DSH plugins live outside the profile's node_modules tree, so a static
 * ESM import of `@deepseek-ai/dsh-tools` fails with ERR_MODULE_NOT_FOUND. Resolve it via
 * createRequire from the running DSH host / desktop profile instead.
 */
function loadDefineTool() {
  const candidates = []
  const add = (p) => {
    if (!p) return
    const norm = String(p).replace(/\\/g, '/')
    if (!candidates.includes(norm)) candidates.push(norm)
  }

  try {
    const mod = createRequire(import.meta.url)('@deepseek-ai/dsh-tools')
    const fn = mod?.defineTool ?? mod?.default?.defineTool
    if (typeof fn === 'function') return fn
  } catch { /* scan host paths */ }

  for (const bin of [process.argv[1], process.execPath]) {
    if (!bin) continue
    let resolved = String(bin)
    try { resolved = realpathSync(bin) } catch { /* ignore */ }
    const norm = resolved.replace(/\\/g, '/')
    const nm = norm.lastIndexOf('/node_modules/')
    if (nm >= 0) add(join(norm.slice(0, nm), 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
    const dir = dirname(norm)
    add(join(dir, '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
    add(join(dir, '..', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  }

  const homes = [process.env.DSH_HOME, join(homedir(), '.dsh')].filter(Boolean)
  for (const home of homes) {
    add(join(home, 'package.json'))
    for (const profile of ['desktop', 'web', 'default']) {
      add(join(home, 'profiles', profile, 'package.json'))
      add(join(home, 'profiles', profile, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
    }
  }

  const resources = process.resourcesPath || ''
  const appRoots = [
    resources,
    '/Applications/DeepSeek Harness.app/Contents/Resources',
  ].filter(Boolean)
  for (const root of appRoots) {
    add(join(root, 'app', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
    add(join(root, 'app.asar.unpacked', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
    add(join(root, 'app.asar', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  }

  for (const pkg of candidates) {
    try {
      if (!existsSync(pkg)) continue
      const mod = createRequire(pkg)('@deepseek-ai/dsh-tools')
      const fn = mod?.defineTool ?? mod?.default?.defineTool
      if (typeof fn === 'function') return fn
    } catch { /* try next */ }
  }

  // Fallback compatible with DSH's ToolDefinition schema (including additionalProperties: false).
  return (def) => {
    const properties = {}
    const required = []
    for (const [key, spec] of Object.entries(def.parameters ?? {})) {
      const { required: isReq, ...rest } = spec ?? {}
      properties[key] = rest
      if (isReq) required.push(key)
    }
    return {
      ...def,
      parameters: {
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
        additionalProperties: false,
      },
    }
  }
}

const output = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}

function fmtAge(ts) {
  if (!ts) return '未知'
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (diffSec < 60) return `${diffSec} 秒前`
  if (diffSec < 3600) return `${Math.round(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${(diffSec / 3600).toFixed(1)} 小时前`
  return `${(diffSec / 86400).toFixed(1)} 天前`
}

function fmtIso(ts) {
  if (!ts) return null
  return new Date(ts).toISOString()
}

function extractSessionId(exec) {
  return exec?.session?.id ?? exec?.sessionId ?? exec?.session?.header?.id ?? ''
}

export function registerWeixinMediaTools(ctx, store, { fetchImpl = globalThis.fetch, defineTool: defineToolImpl, autoAck } = {}) {
  const defineTool = defineToolImpl ?? loadDefineTool()
  const sendTool = defineTool({
    name: 'weixin_send_media',
    description:
      '通过微信 iLink 通道发送图片、任意文件（Excel/PDF/Word/压缩包等）、视频或文字消息。自动读取并带上对方最近入站消息刷新的新鲜 context_token。'
      + '外事/股票教员等已绑定微信的岗位可直接调用（无需传 im_id），其他岗位可传 bot_name 或 im_id 指定通道。',
    parameters: {
      file_path: {
        type: 'string',
        description: '要发送的本地文件/图片/视频的绝对路径（如只发文字可省略）',
      },
      media_type: {
        type: 'string',
        enum: ['auto', 'image', 'file', 'video'],
        description: '媒体类型：auto（默认，按扩展名识别）、image、file 或 video',
      },
      file_name: {
        type: 'string',
        description: '发送文件时的自定义显示文件名（可选，默认取原文件名）',
      },
      caption: {
        type: 'string',
        description: '附带的文字说明（可选；若未提供 file_path，则仅发送此文字）',
      },
      im_id: {
        type: 'string',
        description: '微信连接 ID（如 im_41a5ff5f；省略时自动匹配当前岗位绑定的微信连接）',
      },
      bot_name: {
        type: 'string',
        description: '按岗位名选择微信连接（如「外事」「股票教员」「辉外事员」）',
      },
      to_user_id: {
        type: 'string',
        description: '接收方微信 ID（可选，默认发给该连接已配对的主用户）',
      },
    },
    output,
    async execute(args, exec) {
      const filePath = typeof args.file_path === 'string' ? args.file_path.trim() : ''
      const caption = typeof args.caption === 'string' ? args.caption.trim() : ''
      if (!filePath && !caption) {
        return JSON.stringify({ ok: false, error: 'file_path 和 caption 不能同时为空' }, null, 2)
      }
      if (filePath && !existsSync(filePath)) {
        return JSON.stringify({ ok: false, error: `文件不存在: ${filePath}` }, null, 2)
      }

      let conn
      try {
        conn = store.resolveConnection({
          imId: args.im_id,
          botName: args.bot_name,
          sessionId: extractSessionId(exec),
        })
      } catch (err) {
        return JSON.stringify({ ok: false, error: err.message }, null, 2)
      }

      if (!conn.enabled) {
        return JSON.stringify({ ok: false, error: `微信连接 ${conn.botName}(${conn.id}) 当前已禁用` }, null, 2)
      }
      if (!conn.token) {
        return JSON.stringify({ ok: false, error: `微信连接 ${conn.botName}(${conn.id}) 缺少有效 bot_token` }, null, 2)
      }

      const toUserId = (typeof args.to_user_id === 'string' && args.to_user_id.trim()) || conn.defaultUserId
      if (!toUserId) {
        return JSON.stringify({ ok: false, error: `微信连接 ${conn.botName}(${conn.id}) 没有已配对的接收用户，请传入 to_user_id` }, null, 2)
      }

      const ctEntry = store.getFreshContextToken(conn.id, toUserId)
      if (!ctEntry?.contextToken) {
        return JSON.stringify({
          ok: false,
          code: 'NO_CONTEXT_TOKEN',
          connection: { id: conn.id, botName: conn.botName, toUserId },
          error: '尚未捕获到该用户的 context_token。请先让对方在微信里给该机器人发任意一条消息，刷新 context_token 后再发送。',
        }, null, 2)
      }

      const sent = {
        ok: true,
        connection: { id: conn.id, botName: conn.botName, toUserId },
        contextTokenAge: fmtAge(ctEntry.updatedAt),
        contextTokenUpdatedAt: fmtIso(ctEntry.updatedAt),
      }

      try {
        if (caption) {
          const textRes = await sendWeixinText({
            baseUrl: conn.baseUrl,
            token: conn.token,
            toUserId,
            contextToken: ctEntry.contextToken,
            text: caption,
            fetchImpl,
          })
          sent.captionMessageIds = textRes.map(r => r.clientId)
        }

        if (filePath) {
          const kind = inferMediaKind(filePath, args.media_type === 'auto' ? undefined : args.media_type)
          const uploaded = await uploadMediaToCdn({
            baseUrl: conn.baseUrl,
            token: conn.token,
            toUserId,
            filePath,
            kind,
            fetchImpl,
          })
          const item = buildMediaItem(kind, uploaded, args.file_name)
          const res = await sendWeixinItem({
            baseUrl: conn.baseUrl,
            token: conn.token,
            toUserId,
            contextToken: ctEntry.contextToken,
            item,
            fetchImpl,
          })
          const err = classifySendError(res.answer)
          if (err) {
            store.recordSendResult(conn.id, toUserId, { ret: res.answer?.ret, errcode: res.answer?.errcode })
            return JSON.stringify({
              ok: false,
              code: err.code,
              expiredContextToken: Boolean(err.expiredContextToken),
              connection: sent.connection,
              contextTokenAge: sent.contextTokenAge,
              error: err.message,
            }, null, 2)
          }
          sent.media = {
            kind,
            fileName: args.file_name || uploaded.fileName,
            rawSize: uploaded.rawSize,
            encryptedSize: uploaded.encryptedSize,
            messageId: res.clientId,
          }
        }

        store.recordSendResult(conn.id, toUserId, { ret: 0 })
        return JSON.stringify(sent, null, 2)
      } catch (err) {
        if (err?.ilinkCode !== undefined) {
          store.recordSendResult(conn.id, toUserId, { errcode: err.ilinkCode })
        }
        return JSON.stringify({
          ok: false,
          code: err?.ilinkCode ?? 'SEND_FAILED',
          connection: sent.connection,
          contextTokenAge: sent.contextTokenAge,
          error: err?.message ?? String(err),
        }, null, 2)
      }
    },
  })

  const statusTool = defineTool({
    name: 'weixin_im_status',
    description:
      '查看 DSHBot 所有微信 iLink 连接的状态、各用户已捕获的新鲜 context_token 刷新时间与健康度，可选只读探活（getconfig）。',
    parameters: {
      probe: {
        type: 'boolean',
        description: '是否对微信服务端执行只读 getconfig 探活（默认 false）',
      },
    },
    output,
    async execute(args) {
      store.syncAll()
      const conns = store.listConnections()
      const ackCfg = autoAck?.getConfig?.() ?? null
      const rows = []
      for (const conn of conns) {
        const userId = conn.defaultUserId
        const ct = userId ? store.getFreshContextToken(conn.id, userId) : null
        const ackCheck = autoAck?.shouldAckConnection?.(conn, ackCfg) ?? null
        const row = {
          id: conn.id,
          botName: conn.botName,
          enabled: conn.enabled,
          accountId: conn.accountId,
          defaultUserId: userId,
          hasToken: Boolean(conn.token),
          ...(ackCheck ? { autoAckActive: ackCheck.allowed, ...(ackCheck.reason ? { autoAckReason: ackCheck.reason } : {}) } : {}),
          contextToken: ct
            ? {
                present: true,
                updatedAt: fmtIso(ct.updatedAt),
                age: fmtAge(ct.updatedAt),
                lastSendRet: ct.lastSendRet,
                lastSendAt: fmtIso(ct.lastSendAt),
                markedExpired: Boolean(ct.expiredAt),
              }
            : { present: false },
        }
        if (args.probe && conn.token && userId) {
          try {
            const ans = await probeWeixinConfig({
              baseUrl: conn.baseUrl,
              token: conn.token,
              userId,
              fetchImpl,
            })
            row.probe = {
              ok: (ans.errcode ?? ans.ret ?? 0) === 0,
              ret: ans.ret ?? null,
              errcode: ans.errcode ?? null,
              errmsg: ans.errmsg ?? null,
              hasTypingTicket: Boolean(ans.typing_ticket),
            }
          } catch (err) {
            row.probe = { ok: false, error: err?.message ?? String(err) }
          }
        }
        rows.push(row)
      }
      return JSON.stringify({
        ok: true,
        cachePath: store.cachePath,
        ...(ackCfg ? { autoAck: { ...ackCfg, configPath: autoAck.configPath } } : {}),
        connections: rows,
      }, null, 2)
    },
  })

  const d1 = ctx.tools.register(sendTool)
  const d2 = ctx.tools.register(statusTool)
  return () => {
    try { d1?.() } catch { /* ignore */ }
    try { d2?.() } catch { /* ignore */ }
  }
}
