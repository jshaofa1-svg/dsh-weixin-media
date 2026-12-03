import { WeixinContextStore } from './store.js'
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

  const stopWatch = store.startWatching(logger)
  const unregisterTools = registerWeixinMediaTools(ctx, store)

  ctx.on?.('dispose', () => {
    stopWatch()
    unregisterTools()
  })

  logger.info?.('dsh-weixin-media loaded (cache: %s)', store.cachePath)
}

export default { name, inject, apply }
export { WeixinContextStore } from './store.js'
export * from './ilink.js'
