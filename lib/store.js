import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const DEFAULT_DSH_DIR = join(homedir(), '.dsh')

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) return fallback
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
  renameSync(tmp, filePath)
}

function buildSecretMap(secretsDoc) {
  const map = new Map()
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (typeof node.name === 'string' && typeof node.value === 'string') {
      map.set(node.name, node.value)
    }
    for (const [key, val] of Object.entries(node)) {
      if (typeof val === 'string' && key.startsWith('IM_')) {
        map.set(key, val)
      } else if (val && typeof val === 'object') {
        walk(val)
      }
    }
  }
  walk(secretsDoc)
  return map
}

export class WeixinContextStore {
  constructor(options = {}) {
    this.dshDir = options.dshDir ?? DEFAULT_DSH_DIR
    this.botDir = options.botDir ?? join(this.dshDir, 'bot')
    this.imDir = options.imDir ?? join(this.botDir, 'im')
    this.statePath = options.statePath ?? join(this.botDir, 'state.json')
    this.secretsPath = options.secretsPath ?? join(this.botDir, 'secrets.json')
    this.cachePath = options.cachePath ?? join(this.dshDir, 'weixin-media', 'context-tokens.json')
    this.cache = this._loadCache()
    this._watcher = null
    this._debounceTimer = null
  }

  _loadCache() {
    const raw = readJsonSafe(this.cachePath, null)
    if (raw && typeof raw === 'object' && raw.tokens && typeof raw.tokens === 'object') {
      return { version: 1, tokens: raw.tokens }
    }
    return { version: 1, tokens: {} }
  }

  _saveCache() {
    writeJsonAtomic(this.cachePath, this.cache)
  }

  /**
   * Read state.json + secrets.json and list all enabled/configured WeChat iLink connections.
   */
  listConnections() {
    const state = readJsonSafe(this.statePath, {}) ?? {}
    const bots = state.bots ?? {}
    const conns = state.im?.connections ?? {}
    const secretsDoc = readJsonSafe(this.secretsPath, {}) ?? {}
    const secretMap = buildSecretMap(secretsDoc)

    const result = []
    for (const [id, conn] of Object.entries(conns)) {
      if (conn?.platform !== 'weixin') continue
      const bot = bots[conn.botId] ?? {}
      const secretRef = conn.secrets?.token ?? ''
      const token = secretMap.get(secretRef) ?? (secretRef && !secretRef.startsWith('IM_') ? secretRef : '')
      const paired = Array.isArray(conn.paired) ? conn.paired : []
      const defaultUserId = paired[0]?.id ?? Object.keys(conn.chats ?? {})[0] ?? ''
      const baseUrl = String(conn.settings?.baseUrl || 'https://ilinkai.weixin.qq.com').replace(/\/+$/, '') + '/'

      const sessionIds = new Set()
      if (conn.botId) sessionIds.add(conn.botId)
      if (bot.sessionId) sessionIds.add(bot.sessionId)
      if (Array.isArray(bot.segments)) {
        for (const seg of bot.segments) {
          if (seg?.sessionId) sessionIds.add(seg.sessionId)
        }
      }

      result.push({
        id,
        botId: conn.botId ?? '',
        botName: bot.name ?? '',
        enabled: conn.enabled !== false,
        accountId: conn.account?.id ?? '',
        baseUrl,
        token,
        defaultUserId,
        pairedUserIds: paired.map(p => p?.id).filter(Boolean),
        sessionIds,
      })
    }
    return result
  }

  /**
   * Sync context_token entries from ds-bot's ~/.dsh/bot/im/<imId>.json into our persistent store.
   * Only updates updatedAt when a genuinely new context_token arrives.
   * Returns an array of refreshed events: [{ imId, userId, contextToken, updatedAt }].
   */
  syncFromImRuntime(imId) {
    const runtimePath = join(this.imDir, `${imId}.json`)
    if (!existsSync(runtimePath)) return []

    let mtimeMs = Date.now()
    try {
      mtimeMs = Math.round(statSync(runtimePath).mtimeMs)
    } catch { /* ignore */ }

    const doc = readJsonSafe(runtimePath, null)
    const contextTokens = doc?.runtime?.contextTokens
    if (!contextTokens || typeof contextTokens !== 'object') return []

    let changed = false
    const refreshed = []
    const bucket = (this.cache.tokens[imId] ??= {})
    for (const [userId, ct] of Object.entries(contextTokens)) {
      if (typeof ct !== 'string' || ct.trim() === '') continue
      const prev = bucket[userId]
      if (!prev || prev.contextToken !== ct) {
        const now = Date.now()
        const updatedAt = prev ? now : mtimeMs
        bucket[userId] = {
          contextToken: ct,
          firstSeenAt: prev?.firstSeenAt ?? now,
          updatedAt,
          sourceFileMtime: mtimeMs,
          lastUsedAt: prev?.lastUsedAt ?? null,
          lastSendRet: null,
          lastSendAt: prev?.lastSendAt ?? null,
          expiredAt: null,
        }
        changed = true
        refreshed.push({ imId, userId, contextToken: ct, updatedAt })
      } else if (prev.sourceFileMtime !== mtimeMs) {
        prev.sourceFileMtime = mtimeMs
        changed = true
      }
    }

    if (changed) this._saveCache()
    return refreshed
  }

  syncAll() {
    const allRefreshed = []
    const conns = this.listConnections()
    for (const conn of conns) {
      allRefreshed.push(...this.syncFromImRuntime(conn.id))
    }
    // Also scan any im_*.json files in imDir that hold @im.wechat keys
    try {
      if (existsSync(this.imDir)) {
        for (const file of readdirSync(this.imDir)) {
          if (!file.startsWith('im_') || !file.endsWith('.json')) continue
          const imId = file.slice(0, -5)
          if (conns.some(c => c.id === imId)) continue
          const doc = readJsonSafe(join(this.imDir, file), null)
          const cts = doc?.runtime?.contextTokens
          if (cts && Object.keys(cts).some(k => k.endsWith('@im.wechat'))) {
            allRefreshed.push(...this.syncFromImRuntime(imId))
          }
        }
      }
    } catch { /* ignore */ }
    return allRefreshed
  }

  /**
   * Manually record or refresh a context_token (e.g. from inbound hook or explicit update).
   */
  recordContextToken(imId, userId, contextToken) {
    if (!imId || !userId || !contextToken) return false
    const bucket = (this.cache.tokens[imId] ??= {})
    const prev = bucket[userId]
    const now = Date.now()
    if (prev?.contextToken === contextToken && !prev.expiredAt) return false
    bucket[userId] = {
      contextToken: String(contextToken),
      firstSeenAt: prev?.firstSeenAt ?? now,
      updatedAt: now,
      sourceFileMtime: now,
      lastUsedAt: prev?.lastUsedAt ?? null,
      lastSendRet: null,
      lastSendAt: prev?.lastSendAt ?? null,
      expiredAt: null,
    }
    this._saveCache()
    return true
  }

  /**
   * Get the freshest available context_token for (imId, userId).
   * Always syncs from ds-bot's runtime file first so newly arrived inbound messages are picked up immediately.
   */
  getFreshContextToken(imId, userId) {
    this.syncFromImRuntime(imId)
    const entry = this.cache.tokens[imId]?.[userId]
    return entry ? { ...entry } : null
  }

  /**
   * Record the outcome of an outbound send so status queries reflect whether ct is healthy or expired (-2).
   */
  recordSendResult(imId, userId, { ret, errcode } = {}) {
    const bucket = this.cache.tokens[imId]
    const entry = bucket?.[userId]
    if (!entry) return
    const now = Date.now()
    const code = errcode ?? ret ?? 0
    entry.lastUsedAt = now
    entry.lastSendAt = now
    entry.lastSendRet = Number(code)
    if (Number(code) === -2) {
      entry.expiredAt = now
    } else if (Number(code) === 0) {
      entry.expiredAt = null
    }
    this._saveCache()
  }

  /**
   * Resolve a WeChat connection by explicit imId, botName, or caller's current sessionId.
   */
  resolveConnection({ imId, botName, sessionId } = {}) {
    const conns = this.listConnections()
    if (imId) {
      const hit = conns.find(c => c.id === imId)
      if (!hit) throw new Error(`未找到微信连接 ${imId}（当前可用：${conns.map(c => `${c.botName}(${c.id})`).join(', ') || '无'}）`)
      return hit
    }
    if (botName) {
      const hit = conns.find(c => c.botName === botName)
      if (!hit) throw new Error(`未找到名为「${botName}」的微信连接（当前可用：${conns.map(c => `${c.botName}(${c.id})`).join(', ') || '无'}）`)
      return hit
    }
    if (sessionId) {
      const hit = conns.find(c => c.sessionIds.has(sessionId))
      if (hit) return hit
    }
    const enabled = conns.filter(c => c.enabled)
    if (enabled.length === 1) return enabled[0]
    throw new Error(
      `当前会话未直接绑定微信连接，请显式传入 im_id 或 bot_name。当前可用微信连接：${
        conns.map(c => `${c.botName}(${c.id})`).join(', ') || '无'
      }`
    )
  }

  /**
   * Watch ~/.dsh/bot/im/ so whenever ds-bot receives an inbound WeChat message and updates
   * runtime.contextTokens, we immediately persist the fresh context_token with timestamp
   * and notify `onInboundContextToken(event)` (never fired for baseline tokens on startup).
   */
  startWatching(logger, { onInboundContextToken } = {}) {
    // Baseline sync on startup — intentionally does not trigger inbound callbacks.
    this.syncAll()
    if (this._watcher || !existsSync(this.imDir)) return () => {}
    this._debounceTimers = new Map()
    try {
      this._watcher = watch(this.imDir, (_eventType, filename) => {
        if (filename && (!filename.startsWith('im_') || !filename.endsWith('.json'))) return
        const key = filename || '__all__'
        const prevTimer = this._debounceTimers.get(key)
        if (prevTimer) clearTimeout(prevTimer)
        const timer = setTimeout(() => {
          this._debounceTimers.delete(key)
          try {
            const refreshed = filename
              ? this.syncFromImRuntime(filename.slice(0, -5))
              : this.syncAll()
            for (const ev of refreshed) {
              logger?.info?.('dsh-weixin-media: captured fresh context_token for %s (%s)', ev.imId, ev.userId)
              if (typeof onInboundContextToken === 'function') {
                Promise.resolve(onInboundContextToken(ev)).catch((err) => {
                  logger?.warn?.('dsh-weixin-media: inbound handler error for %s: %s', ev.imId, err?.message ?? err)
                })
              }
            }
          } catch (err) {
            logger?.warn?.('dsh-weixin-media: sync error: %s', err?.message ?? err)
          }
        }, 150)
        timer.unref?.()
        this._debounceTimers.set(key, timer)
      })
      this._watcher.unref?.()
    } catch (err) {
      logger?.warn?.('dsh-weixin-media: unable to watch %s: %s', this.imDir, err?.message ?? err)
    }
    return () => this.stopWatching()
  }

  stopWatching() {
    if (this._debounceTimers) {
      for (const timer of this._debounceTimers.values()) clearTimeout(timer)
      this._debounceTimers.clear()
    }
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer)
      this._debounceTimer = null
    }
    if (this._watcher) {
      try { this._watcher.close() } catch { /* ignore */ }
      this._watcher = null
    }
  }
}
