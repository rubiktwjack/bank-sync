import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { Browser, Page } from 'playwright'
import { createStealthChromium } from '../src/browser-launcher.js'
import { LinebankScraper, parseBalance } from '../src/banks/linebank.js'
import type { BankCredentials } from '../src/types.js'

// 用 page.route 把 LINE Bank 網址導到本機的 fake-site.html，不連真的網銀
const FAKE_SITE = readFileSync(new URL('./fixtures/linebank/fake-site.html', import.meta.url), 'utf-8')
const CREDENTIALS: BankCredentials = { username: 'fakeuser', password: 'fakepass', extra: { custid: 'A100000000' } }
const FAKE_ACCOUNT = '000011112222'

/** 開 fake 網銀並像 BaseScraper.run() 一樣先用 load 開登入頁；回傳輪詢請求計數 */
async function openFakeSite(page: Page, variant?: string): Promise<{ pings: number }> {
  const state = { pings: 0 }
  const html = variant
    ? FAKE_SITE.replace('<script>', `<script>window.__variant = ${JSON.stringify(variant)}</script>\n<script>`)
    : FAKE_SITE
  await page.route('https://accessibility.linebank.com.tw/**', (route) => {
    if (new URL(route.request().url()).pathname === '/api/ping') {
      state.pings++
      return route.fulfill({ json: {} })
    }
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html })
  })
  await page.goto(new LinebankScraper().loginUrl, { waitUntil: 'load' })
  return state
}

/** 等待上限調短，讓失敗情境的測試不用等 20 秒 */
function fastScraper(): LinebankScraper {
  const scraper = new LinebankScraper()
  Object.assign(scraper.timeouts, { loginForm: 2000, navigation: 2000, page: 5000, modal: 1500 })
  return scraper
}

/** 執行 fn 期間攔截 logger（console.log / warn / error）的訊息 */
async function captureLogs(fn: () => Promise<void>): Promise<string[]> {
  const messages: string[] = []
  const methods = ['log', 'warn', 'error'] as const
  const originals = methods.map((m) => [m, console[m]] as const)
  for (const m of methods) console[m] = (...args: unknown[]) => { messages.push(args.join(' ')) }
  try {
    await fn()
  } finally {
    for (const [m, original] of originals) console[m] = original
  }
  return messages
}

describe('LINE Bank 爬蟲（fake site）', () => {
  let browser: Browser

  before(async () => { browser = await createStealthChromium(new LinebankScraper().stealthEvasionsToSkip).launch() })
  after(async () => { await browser.close() })

  async function newPage(): Promise<Page> {
    const context = await browser.newContext({ locale: 'zh-TW' })
    return context.newPage()
  }

  it('Bug 再現：頁面持續輪詢時，舊寫法的 goto(networkidle) 永遠等不到而 timeout', async () => {
    const page = await newPage()
    const site = await openFakeSite(page)
    await assert.rejects(
      page.goto(new LinebankScraper().loginUrl, { waitUntil: 'networkidle', timeout: 2000 }),
      /Timeout 2000ms exceeded/,
    )
    assert.ok(site.pings > 0, '頁面確實在輪詢')
    await page.context().close()
  })

  it('完整流程：不依賴 networkidle 也能登入、查詢（整頁重新載入）並取得餘額，log 不含帳號金額', async () => {
    const page = await newPage()
    await openFakeSite(page)
    const scraper = new LinebankScraper()
    let deposits: Awaited<ReturnType<LinebankScraper['scrapeDeposits']>> = []

    const logs = await captureLogs(async () => {
      assert.equal(await scraper.login(page, CREDENTIALS), true)
      deposits = await scraper.scrapeDeposits(page)
    })

    assert.deepEqual(deposits, [{ accountNumber: FAKE_ACCOUNT, balance: 12345, currency: 'TWD', accountType: 'savings' }])
    const joined = logs.join('\n')
    assert.doesNotMatch(joined, /0000-?1111-?2222|12,?345/, 'log 不能出現帳號或餘額')
    await page.context().close()
  })

  it('登入後跳出確定彈窗：按確定後繼續', async () => {
    const page = await newPage()
    await openFakeSite(page, 'modal')
    const logs = await captureLogs(async () => {
      assert.equal(await fastScraper().login(page, CREDENTIALS), true)
    })
    assert.ok(logs.some((l) => l.includes('偵測到彈窗，按確定')))
    assert.equal(await page.locator('#modal').count(), 0)
    await page.context().close()
  })

  it('維護頁：馬上回傳 false 並說明維護中，不等到 timeout', async () => {
    const page = await newPage()
    await openFakeSite(page, 'maintenance')
    const scraper = new LinebankScraper() // 用正式的 20 秒上限，證明不是靠 timeout
    const started = Date.now()
    const logs = await captureLogs(async () => {
      assert.equal(await scraper.login(page, CREDENTIALS), false)
    })
    assert.ok(Date.now() - started < 5000, `花了 ${Date.now() - started}ms`)
    assert.ok(logs.some((l) => l.includes('友善網銀系統維護中')), logs.join('\n'))
    await page.context().close()
  })

  it('找不到登入表單（擋爬蟲頁）：回傳 false，診斷只有已知字句，不帶頁面內文', async () => {
    const page = await newPage()
    await openFakeSite(page, 'challenge')
    const logs = await captureLogs(async () => {
      assert.equal(await fastScraper().login(page, CREDENTIALS), false)
    })
    const diagnostic = logs.find((l) => l.includes('找不到登入表單')) ?? ''
    assert.match(diagnostic, /"notices":\["Checking your browser"\]/)
    assert.match(diagnostic, /"title":"Just a moment..."/)
    assert.doesNotMatch(diagnostic, /1234567890|Ray ID/, '頁面上的其他文字（含數字）不能出現在診斷')
    await page.context().close()
  })

  it('帳密錯誤（停在登入頁）：回傳 false', async () => {
    const page = await newPage()
    await openFakeSite(page)
    const logs = await captureLogs(async () => {
      assert.equal(await fastScraper().login(page, { ...CREDENTIALS, password: 'wrongpass' }), false)
    })
    assert.ok(logs.some((l) => l.includes('登入失敗，仍在登入頁')))
    await page.context().close()
  })
})

describe('parseBalance', () => {
  it('優先用餘額那行的 NT$ 金額，其次那行的數字', () => {
    assert.equal(parseBalance({ balLine: '可用餘額 : NT$12,345', ntAmounts: ['NT$999'] }), 12345)
    assert.equal(parseBalance({ balLine: '可用餘額 8,000 元', ntAmounts: [] }), 8000)
  })

  it('那行沒有數字時用第一個 NT$ 金額；都沒有回傳 null', () => {
    assert.equal(parseBalance({ balLine: '可用餘額', ntAmounts: ['NT$ 1,234', 'NT$5'] }), 1234)
    assert.equal(parseBalance({ balLine: '', ntAmounts: [] }), null)
  })

  it('只有逗號不算數字（舊寫法會得到 NaN）', () => {
    assert.equal(parseBalance({ balLine: '可用餘額,', ntAmounts: [] }), null)
    assert.equal(parseBalance({ balLine: '可用餘額 0', ntAmounts: [] }), 0)
  })
})
