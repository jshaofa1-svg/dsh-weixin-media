import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

import { WeixinContextStore } from '../lib/store.js'
import { WeixinAutoAck } from '../lib/auto-ack.js'
import {
  buildMediaItem,
  classifySendError,
  decryptAesEcb,
  encodeAesKeyForMedia,
  encryptAesEcb,
  inferMediaKind,
  sendWeixinItem,
  uploadMediaToCdn,
} from '../lib/ilink.js'

function makeFixtureDir() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-wxmedia-test-'))
  mkdirSync(join(root, 'bot', 'im'), { recursive: true })
  writeFileSync(
    join(root, 'bot', 'state.json'),
    JSON.stringify({
      bots: {
        'bot-waishi': {
          id: 'bot-waishi',
          name: '外事',
          sessionId: 'sess-waishi-cur',
          segments: [{ sessionId: 'sess-waishi-old' }],
        },
      },
      im: {
        connections: {
          im_41a5ff5f: {
            id: 'im_41a5ff5f',
            platform: 'weixin',
            botId: 'bot-waishi',
            enabled: true,
            account: { id: '44b25dd2d97d@im.bot', name: 'WeChat' },
            settings: { baseUrl: 'https://ilinkai.weixin.qq.com' },
            secrets: { token: 'IM_WEIXIN_41A5FF_TOKEN' },
            paired: [{ id: 'user_abc@im.wechat', name: 'user_abc@im.wechat' }],
          },
        },
      },
    }),
  )
  writeFileSync(
    join(root, 'bot', 'secrets.json'),
    JSON.stringify({
      version: 1,
      secrets: [{ name: 'IM_WEIXIN_41A5FF_TOKEN', value: 'test-bot-token-1234567890' }],
    }),
  )
  writeFileSync(
    join(root, 'bot', 'im', 'im_41a5ff5f.json'),
    JSON.stringify({
      runtime: {
        cursor: 'cur-1',
        contextTokens: {
          'user_abc@im.wechat': 'ct-v1-initial',
        },
      },
    }),
  )
  return root
}

test('AES-128-ECB encrypt/decrypt round-trip matches WeChat iLink key encoding', () => {
  const key = randomBytes(16)
  const keyHex = key.toString('hex')
  const encodedKey = encodeAesKeyForMedia(keyHex)
  const decodedHex = Buffer.from(encodedKey, 'base64').toString('utf8')
  assert.equal(decodedHex, keyHex)

  const sample = Buffer.from('Hello 微信 iLink 文件加密测试 1234567890', 'utf8')
  const enc = encryptAesEcb(sample, key)
  assert.notEqual(enc.toString('hex'), sample.toString('hex'))
  const dec = decryptAesEcb(enc, Buffer.from(decodedHex, 'hex'))
  assert.deepEqual(dec, sample)
})

test('inferMediaKind detects image, video, and generic file extensions', () => {
  assert.equal(inferMediaKind('/tmp/a.png'), 'image')
  assert.equal(inferMediaKind('/tmp/b.JPG'), 'image')
  assert.equal(inferMediaKind('/tmp/c.mp4'), 'video')
  assert.equal(inferMediaKind('/tmp/d.xlsx'), 'file')
  assert.equal(inferMediaKind('/tmp/d.xlsx', 'image'), 'image')
})

test('WeixinContextStore tracks fresh inbound context_token and survives runtime wipe', () => {
  const root = makeFixtureDir()
  try {
    const store = new WeixinContextStore({ dshDir: root })
    const conn = store.resolveConnection({ sessionId: 'sess-waishi-cur' })
    assert.equal(conn.id, 'im_41a5ff5f')
    assert.equal(conn.botName, '外事')
    assert.equal(conn.token, 'test-bot-token-1234567890')

    // Initial sync captures ct-v1-initial
    const ct1 = store.getFreshContextToken('im_41a5ff5f', 'user_abc@im.wechat')
    assert.equal(ct1.contextToken, 'ct-v1-initial')
    assert.equal(ct1.expiredAt, null)

    // Simulate ret=-2 marking ct-v1 as expired
    store.recordSendResult('im_41a5ff5f', 'user_abc@im.wechat', { ret: -2 })
    const ctExpired = store.getFreshContextToken('im_41a5ff5f', 'user_abc@im.wechat')
    assert.ok(ctExpired.expiredAt > 0)

    // Simulate new inbound message updating im_41a5ff5f.json with a fresh context_token
    writeFileSync(
      join(root, 'bot', 'im', 'im_41a5ff5f.json'),
      JSON.stringify({
        runtime: {
          cursor: 'cur-2',
          contextTokens: {
            'user_abc@im.wechat': 'ct-v2-fresh-from-inbound',
          },
        },
      }),
    )
    const ct2 = store.getFreshContextToken('im_41a5ff5f', 'user_abc@im.wechat')
    assert.equal(ct2.contextToken, 'ct-v2-fresh-from-inbound')
    assert.equal(ct2.expiredAt, null)

    // Simulate ds-bot upgrade wiping im_41a5ff5f.json -> persistent cache still retains ct-v2
    rmSync(join(root, 'bot', 'im', 'im_41a5ff5f.json'))
    const storeReloaded = new WeixinContextStore({ dshDir: root })
    const ctFallback = storeReloaded.getFreshContextToken('im_41a5ff5f', 'user_abc@im.wechat')
    assert.equal(ctFallback.contextToken, 'ct-v2-fresh-from-inbound')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('uploadMediaToCdn + sendWeixinItem follows iLink image and file protocol with fresh context_token', async () => {
  const root = makeFixtureDir()
  try {
    const imgPath = join(root, 'chart.png')
    const xlsxPath = join(root, 'quote.xlsx')
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]))
    writeFileSync(xlsxPath, Buffer.from('PK\x03\x04dummy-excel-content'))

    const calls = []
    const mockFetch = async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body })
      if (url.endsWith('/ilink/bot/getuploadurl')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ret: 0, upload_param: 'UP_PARAM_XYZ' }),
        }
      }
      if (url.includes('novac2c.cdn.weixin.qq.com/c2c/upload')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-encrypted-param': 'DL_PARAM_999' }),
          text: async () => '',
        }
      }
      if (url.endsWith('/ilink/bot/sendmessage')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ret: 0 }),
        }
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    // 1. Send image
    const uploadedImg = await uploadMediaToCdn({
      baseUrl: 'https://ilinkai.weixin.qq.com',
      token: 'tok-123',
      toUserId: 'user_abc@im.wechat',
      filePath: imgPath,
      kind: 'image',
      fetchImpl: mockFetch,
    })
    assert.equal(uploadedImg.downloadParam, 'DL_PARAM_999')
    const imgItem = buildMediaItem('image', uploadedImg)
    assert.equal(imgItem.type, 2)
    assert.equal(imgItem.image_item.media.encrypt_type, 1)
    assert.equal(imgItem.image_item.media.encrypt_query_param, 'DL_PARAM_999')

    const imgSendRes = await sendWeixinItem({
      baseUrl: 'https://ilinkai.weixin.qq.com',
      token: 'tok-123',
      toUserId: 'user_abc@im.wechat',
      contextToken: 'ct-fresh-888',
      item: imgItem,
      fetchImpl: mockFetch,
    })
    assert.equal(classifySendError(imgSendRes.answer), null)
    const sentPayload = JSON.parse(calls[2].body)
    assert.equal(sentPayload.msg.context_token, 'ct-fresh-888')
    assert.equal(sentPayload.msg.item_list[0].type, 2)

    // 2. Send file
    const uploadedFile = await uploadMediaToCdn({
      baseUrl: 'https://ilinkai.weixin.qq.com',
      token: 'tok-123',
      toUserId: 'user_abc@im.wechat',
      filePath: xlsxPath,
      kind: 'file',
      fetchImpl: mockFetch,
    })
    const fileItem = buildMediaItem('file', uploadedFile)
    assert.equal(fileItem.type, 4)
    assert.equal(fileItem.file_item.file_name, 'quote.xlsx')
    assert.equal(fileItem.file_item.len, String(uploadedFile.rawSize))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('classifySendError explains ret=-2 and errcode=-14 clearly', () => {
  const e2 = classifySendError({ ret: -2, errmsg: 'prepare failed' })
  assert.equal(e2.code, -2)
  assert.equal(e2.expiredContextToken, true)
  assert.match(e2.message, /context_token/)

  const e14 = classifySendError({ errcode: -14, errmsg: 'session timeout' })
  assert.equal(e14.code, -14)
  assert.equal(e14.sessionExpired, true)
  assert.match(e14.message, /扫码/)
})

test('WeixinAutoAck sends typing + status reply on fresh inbound message, respects cooldown and exclusions', async () => {
  const root = makeFixtureDir()
  try {
    const store = new WeixinContextStore({ dshDir: root })
    store.syncAll()

    const calls = []
    const mockFetch = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) })
      if (url.endsWith('/ilink/bot/getconfig')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ret: 0, typing_ticket: 'tkt-1' }) }
      }
      if (url.endsWith('/ilink/bot/sendtyping')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ret: 0 }) }
      }
      if (url.endsWith('/ilink/bot/sendmessage')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ret: 0 }) }
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const ack = new WeixinAutoAck({
      store,
      config: { enabled: true, text: '收到，正在思考中…', sendTyping: true, cooldownMs: 15_000, excludeBots: [] },
      fetchImpl: mockFetch,
      logger: { info() {}, warn() {} },
    })

    // 1. First inbound message -> triggers getconfig + sendtyping + sendmessage
    const r1 = await ack.handleInbound({
      imId: 'im_41a5ff5f',
      userId: 'user_abc@im.wechat',
      contextToken: 'ct-fresh-1',
    })
    assert.equal(r1.sent, true)
    assert.equal(r1.text, '收到，正在思考中…')
    assert.equal(calls.length, 3)
    assert.equal(calls[2].body.msg.context_token, 'ct-fresh-1')
    assert.equal(calls[2].body.msg.item_list[0].text_item.text, '收到，正在思考中…')

    // 2. Rapid second message within cooldown -> skipped
    const r2 = await ack.handleInbound({
      imId: 'im_41a5ff5f',
      userId: 'user_abc@im.wechat',
      contextToken: 'ct-fresh-2',
    })
    assert.equal(r2.sent, false)
    assert.equal(r2.reason, 'cooldown')
    assert.equal(calls.length, 3)

    // 3. Excluded bot -> never sends
    ack.saveConfig({ excludeBots: ['外事'], cooldownMs: 0 })
    const r3 = await ack.handleInbound({
      imId: 'im_41a5ff5f',
      userId: 'user_abc@im.wechat',
      contextToken: 'ct-fresh-3',
    })
    assert.equal(r3.sent, false)
    assert.equal(r3.reason, 'excluded_bot')
    assert.equal(calls.length, 3)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
