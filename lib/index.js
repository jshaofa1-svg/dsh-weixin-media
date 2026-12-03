import { WeixinContextStore } from './store.js'
import { WeixinAutoAck } from './auto-ack.js'
import { registerWeixinMediaTools } from './tools.js'

export const name = 'dsh-weixin-media'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  if (config?.enabled === false) return

  const logger = ctx.logger?.('dsh-weixin-media') ?? console
  const store = new WeixinContextStore({
    dshDir: config.dshDir,
    cachePath: config.cachePath,
  })
  const autoAck = new WeixinAutoAck({
    store,
    config: config.autoAck ?? {},
    configPath: config.autoAckConfigPath,
    logger,
  })

  const stopWatch = store.startWatching(logger, {
    onInboundContextToken: (ev) => autoAck.handleInbound(ev),
  })
  const unregisterTools = registerWeixinMediaTools(ctx, store, { autoAck })

  ctx.on?.('dispose', () => {
    stopWatch()
    unregisterTools()
  })

  logger.info?.(
    'dsh-weixin-media loaded (cache: %s, autoAck: %s)',
    store.cachePath,
    autoAck.getConfig().enabled ? 'on' : 'off',
  )
}

export default { name, inject, apply }
export { WeixinContextStore } from './store.js'
export { WeixinAutoAck } from './auto-ack.js'
export * from './ilink.js'
