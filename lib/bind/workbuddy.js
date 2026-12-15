#!/usr/bin/env node
/**
 * WorkBuddy(CodeBuddy)扫码绑定流程
 * 负责打开登录页、勾选协议、截取二维码并轮询登录结果,返回 cookie 串交给调用方落库
 * 使用共享浏览器实例,绑定上下文的生命周期由本模块管理
 */
'use strict'

const { getSharedBrowser } = require('../browser')

const WB_LOGIN_URL = 'https://www.codebuddy.cn/profile/usage'
// 二维码官方 5 分钟超时
const BIND_TIMEOUT = 5 * 60 * 1000
// 同时进行的绑定会话上限,避免连续点击拉起过多浏览器上下文
const MAX_BIND_SESSIONS = 2
// 轮询登录状态与二维码渲染的间隔
const POLL_INTERVAL_MS = 2000
const QR_WAIT_TIMEOUT_MS = 10000
// 二维码本身通常 100~300 CSS px;阈值过大会把外层白色卡片当成二维码,截出来的图又小又偏
const QR_MIN_SIZE = 100
// 过滤整块页面区域,避免取到外层容器
const QR_MAX_SIZE = 420

/**
 * 在截图中定位二维码图案本体的边界
 * 登录页的二维码常嵌在较大的白色卡片内且不居中,只按元素裁剪会留下大片白边
 * @param {import('playwright').Page} page
 * @param {{x: number, y: number, width: number, height: number}} clip 元素的页面位置(CSS px)
 * @returns {Promise<Buffer>} 二维码区域 PNG
 */
async function cropQrContent(page, clip) {
  const shot = await page.screenshot({ clip })
  const bbox = await page.evaluate(async (dataUrl) => {
    const img = new Image()
    img.src = dataUrl
    try {
      await img.decode()
    } catch {
      return null
    }
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)

    let minX = canvas.width
    let minY = canvas.height
    let maxX = -1
    let maxY = -1
    for (let y = 0; y < canvas.height; y++) {
      for (let x = 0; x < canvas.width; x++) {
        const i = (y * canvas.width + x) * 4
        // 二维码是深色模块,白底与浅灰边框会被自然忽略
        if (data[i] < 128 && data[i + 1] < 128 && data[i + 2] < 128) {
          if (x < minX) minX = x
          if (x > maxX) maxX = x
          if (y < minY) minY = y
          if (y > maxY) maxY = y
        }
      }
    }
    if (maxX < 0) return null
    return {
      x: minX,
      y: minY,
      width: maxX - minX + 1,
      height: maxY - minY + 1,
      imgW: canvas.width,
      imgH: canvas.height,
    }
  }, `data:image/png;base64,${shot.toString('base64')}`)

  if (!bbox) return shot

  // 截图是物理像素,裁剪坐标要换算回 CSS px
  const ratio = clip.width / bbox.imgW
  // 命中区域过小说明识别到的是图标/文字,回退为元素截图
  if (bbox.width * ratio < 60) return shot

  // 留出静默区,避免边缘裁掉导致无法识别
  const pad = 12
  return page.screenshot({
    type: 'png',
    clip: {
      x: Math.max(0, clip.x + bbox.x * ratio - pad),
      y: Math.max(0, clip.y + bbox.y * ratio - pad),
      width: bbox.width * ratio + pad * 2,
      height: bbox.height * ratio + pad * 2,
    },
  })
}

/**
 * 从微信登录 iframe 中直接取二维码原图
 * 页面截图中 iframe 常被底层噪点背景遮挡,截到的是无效图案;官方图片本身就是完整二维码
 * @param {import('playwright').Page} page
 * @returns {Promise<{base64: string, mime: string}|null>}
 */
async function fetchQrImage(page, session) {
  const deadline = Date.now() + QR_WAIT_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (session?.cancelled) return null
    const frame = page.frames().find((f) => f.url().includes('open.weixin.qq.com'))
    if (frame) {
      const src = await frame.evaluate(
        () => document.querySelector('.js_qrcode_img')?.src || '',
      ).catch(() => '')
      if (src) {
        try {
          const res = await page.request.get(src)
          if (res.ok()) {
            const body = await res.body()
            if (body.length > 1000) {
              const mime = String(res.headers()['content-type'] || 'image/png').split(';')[0]
              return { base64: body.toString('base64'), mime }
            }
          }
        } catch {
          // 下载失败时继续重试,超时后回退截图
        }
      }
    }
    await page.waitForTimeout(500)
  }
  return null
}

/**
 * 截取登录页二维码区域
 * 整页截图缩放到弹窗后二维码过小,微信识别不了,因此只截二维码本身
 * @param {import('playwright').Page} page
 * @returns {Promise<Buffer>} PNG 数据
 */
async function screenshotQrCode(page) {
  // 二维码是异步渲染的,先等它变成 >=100px 的正方形再裁剪
  await page.waitForFunction((minSize) => [...document.querySelectorAll('div, img, canvas')]
    .some((el) => {
      const r = el.getBoundingClientRect()
      return r.width >= minSize && Math.abs(r.width - r.height) <= 6
    }), QR_MIN_SIZE, { timeout: QR_WAIT_TIMEOUT_MS }).catch(() => {})

  const pageBox = await page.evaluate(({ minSize, maxSize }) => {
    const nodes = [...document.querySelectorAll('img, canvas, div')]
    const candidates = nodes
      .map((el) => ({ tag: el.tagName, rect: el.getBoundingClientRect() }))
      .filter(({ rect }) => rect.width >= minSize && rect.width <= maxSize
        && Math.abs(rect.width - rect.height) <= 6 && rect.top >= 0)
      .sort((a, b) => {
        // 二维码通常是 img/canvas,优先于外层容器 div;同类元素取最小(最内层)
        const rank = (item) => (item.tag === 'DIV' ? 1 : 0)
        return rank(a) - rank(b) || a.rect.width - b.rect.width
      })
    if (!candidates.length) return null
    const rect = candidates[0].rect
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
  }, { minSize: QR_MIN_SIZE, maxSize: QR_MAX_SIZE })

  if (!pageBox) {
    // 没定位到二维码时退回整页截图
    return page.screenshot({ type: 'png' })
  }

  return cropQrContent(page, pageBox)
}

/**
 * 执行一次扫码绑定会话
 * @param {{status: string, qrImage: string|null, error: string|null, cancelled: boolean, context: object|null}} session
 * @returns {Promise<string|null>} 登录成功返回 cookie 串;超时或取消返回 null
 */
async function runBindSession(session) {
  const browser = await getSharedBrowser()
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 2,
  })
  session.context = ctx

  try {
    const page = await ctx.newPage()
    await page.goto(WB_LOGIN_URL, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(1500)

    // 登录页需先勾选协议并点「同意」,二维码才会出现
    await page.evaluate(() => {
      const checkbox = document.querySelector('input[type="checkbox"]')
      if (checkbox && !checkbox.checked) checkbox.click()
    })
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button, div, span')]
        .find((el) => el.textContent.trim() === '同意' && el.getBoundingClientRect().width > 120)
      if (btn) btn.click()
    })

    await page.waitForTimeout(2000)
    if (session.cancelled) return null

    // 优先直接下载官方二维码原图;取不到时回退页面截图
    const qr = await fetchQrImage(page, session)
    if (qr) {
      session.qrImage = qr.base64
      session.qrMime = qr.mime
    } else {
      session.qrImage = (await screenshotQrCode(page)).toString('base64')
      session.qrMime = 'image/png'
    }
    session.status = 'qr_ready'

    const deadline = Date.now() + BIND_TIMEOUT
    while (Date.now() < deadline) {
      if (session.cancelled) return null
      if (!page.url().includes('/login')) {
        await page.waitForTimeout(1000)
        const cookies = await ctx.cookies()
        return cookies
          .filter((c) => c.domain.includes('codebuddy.cn'))
          .map((c) => `${c.name}=${c.value}`)
          .join('; ')
      }
      await page.waitForTimeout(POLL_INTERVAL_MS)
    }

    session.status = 'timeout'
    session.error = '扫码超时(5 分钟),请重新发起绑定'
    return null
  } finally {
    session.context = null
    // 只关上下文,共享浏览器留给后续签到/绑定复用
    await ctx.close().catch(() => {})
  }
}

module.exports = {
  WB_LOGIN_URL,
  BIND_TIMEOUT,
  MAX_BIND_SESSIONS,
  screenshotQrCode,
  runBindSession,
}
