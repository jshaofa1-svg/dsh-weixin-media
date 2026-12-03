import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { sendWeixinText, sendWeixinTyping } from './ilink.js'

const DEFAULT_CONFIG = {
  enabled: true,
  text: '收到，正在思考中…',
  sendTyping: true,
  cooldownMs: 15_000,
  excludeBots: [],
  excludeImIds: [],
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function normalizeAutoAckConfig(baseConfig = {}, fileConfig = {}) {
  const merged = {
    ...DEFAULT_CONFIG,
    ...(baseConfig && typeof baseConfig === 'object' ? baseConfig : {}),
    ...(fileConfig && typeof fileConfig === 'object' ? fileConfig : {}),
  }
  return {
    enabled: merged.enabled !== false,
    text: typeof merged.text === 'string' && merged.text.trim() ? merged.text.trim() : DEFAULT_CONFIG.text,
    sendTyping: merged.sendTyping !== false,
    cooldownMs: Number.isFinite(Number(merged.cooldownMs)) && Number(merged.cooldownMs) >= 0
      ? Number(merged.cooldownMs)
      : DEFAULT_CONFIG.cooldownMs,
    excludeBots: Array.isArray(merged.excludeBots) ? merged.excludeBots.map(String) : [],
    excludeImIds: Array.isArray(merged.excludeImIds) ? merged.excludeImIds.map(String) : [],
  }
}

export class WeixinAutoAck {
  constructor({ store, config = {}, configPath, fetchImpl = globalThis.fetch, logger = console } = {}) {
    this.store = store
    this.baseConfig = config
    this.configPath = configPath ?? join(store?.dshDir ?? join(homedir(), '.dsh'), 'weixin-media', 'auto-ack.json')
    this.fetchImpl = fetchImpl
    this.logger = logger
    this._lastAckAt = new Map()
  }

  getConfig() {
    const fileCfg = readJsonSafe(this.configPath)
    return normalizeAutoAckConfig(this.baseConfig, fileCfg?.autoAck ?? fileCfg ?? {})
  }

  saveConfig(patch = {}) {
    const next = normalizeAutoAckConfig(this.getConfig(), patch)
    mkdirSync(dirname(this.configPath), { recursive: true, mode: 0o700 })
    const tmp = `${this.configPath}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, this.configPath)
    return next
  }

  shouldAckConnection(conn, cfg = this.getConfig()) {
    if (!cfg.enabled) return { allowed: false, reason: 'disabled' }
    if (!conn?.enabled) return { allowed: false, reason: 'connection_disabled' }
    if (!conn.token) return { allowed: false, reason: 'missing_token' }
    if (cfg.excludeImIds.includes(conn.id)) return { allowed: false, reason: 'excluded_im_id' }
    if (conn.botName && cfg.excludeBots.includes(conn.botName)) return { allowed: false, reason: 'excluded_bot' }
    return { allowed: true }
  }

  async handleInbound({ imId, userId, contextToken }) {
    const cfg = this.getConfig()
    if (!cfg.enabled) return { sent: false, reason: 'disabled' }
    if (!imId || !userId || !contextToken) return { sent: false, reason: 'missing_fields' }

    const conn = this.store.listConnections().find(c => c.id === imId)
    if (!conn) return { sent: false, reason: 'unknown_connection' }

    const check = this.shouldAckConnection(conn, cfg)
    if (!check.allowed) return { sent: false, reason: check.reason }

    const key = `${imId}:${userId}`
    const now = Date.now()
    const prev = this._lastAckAt.get(key) ?? 0
    if (cfg.cooldownMs > 0 && now - prev < cfg.cooldownMs) {
      return { sent: false, reason: 'cooldown' }
    }
    this._lastAckAt.set(key, now)

    if (cfg.sendTyping) {
      await sendWeixinTyping({
        baseUrl: conn.baseUrl,
        token: conn.token,
        userId,
        status: 1,
        fetchImpl: this.fetchImpl,
      }).catch(() => {})
    }

    try {
      const results = await sendWeixinText({
        baseUrl: conn.baseUrl,
        token: conn.token,
        toUserId: userId,
        contextToken,
        text: cfg.text,
        fetchImpl: this.fetchImpl,
      })
      this.store.recordSendResult(imId, userId, { ret: 0 })
      this.logger?.info?.('dsh-weixin-media: auto-ack sent to %s (%s)', conn.botName || imId, userId)
      return { sent: true, messageIds: results.map(r => r.clientId), text: cfg.text }
    } catch (err) {
      if (err?.ilinkCode !== undefined) {
        this.store.recordSendResult(imId, userId, { errcode: err.ilinkCode })
      }
      this.logger?.warn?.('dsh-weixin-media: auto-ack failed for %s: %s', conn.botName || imId, err?.message ?? err)
      return { sent: false, reason: 'send_failed', error: err?.message ?? String(err) }
    }
  }
}
