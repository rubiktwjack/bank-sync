import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { Browser, Page } from 'playwright'
import { createStealthChromium } from '../src/browser-launcher.js'
import { EsunScraper } from '../src/banks/esun.js'
import { ESUN_SELECTORS, matchApi, type EsunApiKey } from '../src/banks/esun-api.js'
import type { BankCredentials } from '../src/types.js'

// 用 page.route 把玉山網址導到本機的 fake-site.html 與假資料 API，不連真的網銀
const fixtureText = (file: string) => readFileSync(new URL(`./fixtures/esun/${file}`, import.meta.url), 'utf-8')
const FAKE_SITE = fixtureText('fake-site.html')
const API_FIXTURES: Partial<Record<EsunApiKey, string>> = {
  TW_DEPOSITS: fixtureText('tw-deposits.json'),
  FR_DEPOSITS: fixtureText('fr-deposits.json'),
  CARD_OVERVIEW: fixtureText('card-overview.json'),
  CARD_SUMMARY: fixtureText('card-summary.json'),
}

const CREDENTIALS: BankCredentials = { username: 'fakeuser', password: 'fakepass', extra: { custid: 'A100000000' } }

interface FakeSite {
  loginBodies: Array<{ isForceLogin?: boolean }>
  apiCalls: EsunApiKey[]
}

/**
 * 開啟 fake 網銀；loginCodes 依序是每次登入 API 回的 resultCode（用完就重複最後一個）
 * variant 會注入成 window.__variant，例如 'kill-session' 模擬點存款總覽後 session 被作廢
 */
async function openFakeSite(page: Page, loginCodes: string[], variant?: string): Promise<FakeSite> {
  const site: FakeSite = { loginBodies: [], apiCalls: [] }
  const html = variant
    ? FAKE_SITE.replace('<script>', `<script>window.__variant = ${JSON.stringify(variant)}</script>\n<script>`)
    : FAKE_SITE
  await page.route('https://ebank.esunbank.com.tw/**', async (route) => {
    const request = route.request()
    const key = request.method() === 'POST' ? matchApi(request.url()) : null
    if (!key) {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html })
    }
    site.apiCalls.push(key)
    if (key === 'LOGIN') {
      site.loginBodies.push(JSON.parse(request.postData() ?? '{}'))
      const code = loginCodes[Math.min(site.loginBodies.length, loginCodes.length) - 1]
      const description = code === '0000' ? '交易成功' : '使用者密碼錯誤'
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ resultCode: code, resultDescription: description }) })
    }
    return route.fulfill({ contentType: 'application/json', body: API_FIXTURES[key] ?? '{}' })
  })
  await page.goto('https://ebank.esunbank.com.tw/')
  return site
}

/** 執行 fn 期間攔截 console.warn（logger.warn 走這裡），回傳收到的訊息 */
async function captureWarnings(fn: () => Promise<void>): Promise<string[]> {
  const warnings: string[] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')) }
  try {
    await fn()
  } finally {
    console.warn = originalWarn
  }
  return warnings
}

describe('玉山爬蟲（新版網銀 fake site）', () => {
  let browser: Browser

  // 與正式執行相同：stealth 開著，只關掉玉山指定的偽裝
  before(async () => { browser = await createStealthChromium(new EsunScraper().stealthEvasionsToSkip).launch() })
  after(async () => { await browser.close() })

  async function newPage(): Promise<Page> {
    const context = await browser.newContext({ locale: 'zh-TW' })
    return context.newPage()
  }

  it('Bug 再現：舊版選擇器（iframe1 內的 #loginform:custid）在新版頁面找不到，會 timeout', async () => {
    const page = await newPage()
    await openFakeSite(page, ['0000'])
    const oldCustid = page.frameLocator('iframe[name="iframe1"]').locator('#loginform\\:custid')
    await assert.rejects(oldCustid.waitFor({ timeout: 1000 }), /Timeout 1000ms exceeded/)
    await page.context().close()
  })

  it('新版選擇器找得到三個欄位與登入按鈕，且不會誤抓 QR Code 按鈕', async () => {
    const page = await newPage()
    await openFakeSite(page, ['0000'])
    const { login } = ESUN_SELECTORS
    for (const selector of [login.idInput, login.userNameInput, login.passwordInput]) {
      assert.equal(await page.locator(selector).count(), 1, selector)
    }
    assert.equal(await page.getByRole('button', { name: login.submitText, exact: true }).count(), 1)
    await page.context().close()
  })

  it('完整流程：重複登入 → 確定登入 → 關閉變更密碼提示 → 取得台幣、外幣、信用卡', async () => {
    const page = await newPage()
    const site = await openFakeSite(page, ['9005', '0000'])
    const scraper = new EsunScraper()

    assert.equal(await scraper.login(page, CREDENTIALS), true)
    assert.deepEqual(site.loginBodies.map((b) => b.isForceLogin), [false, true])

    // 與 BaseScraper.run() 相同順序
    const deposits = await scraper.scrapeDeposits()
    const foreign = await scraper.scrapeForeignDeposits(page)
    const cards = await scraper.scrapeCreditCards()

    assert.deepEqual(deposits.map((d) => [d.accountNumber, d.balance]), [['0000111100001', 12345], ['0000222200002', 67890]])
    assert.deepEqual(foreign.map((f) => [f.currency, f.balance]), [['USD', 10.5], ['JPY', 1000], ['CNY', 0.01]])
    assert.equal(cards.length, 1)
    assert.equal(cards[0].creditLimit, 100000, '有額度代表變更密碼提示已關閉、信用卡頁籤點得到')
    assert.equal(cards[0].currentBalance, 5000)
    await page.context().close()
  })

  it('進存款頁後跳出蓋住分頁的提示窗：按「下次更新」關掉後仍取得外幣', async () => {
    const page = await newPage()
    const site = await openFakeSite(page, ['0000'], 'deposit-popup')
    const scraper = new EsunScraper()
    assert.equal(await scraper.login(page, CREDENTIALS), true)

    const foreign = await scraper.scrapeForeignDeposits(page)
    assert.deepEqual(foreign.map((f) => f.currency), ['USD', 'JPY', 'CNY'])
    assert.equal(await page.locator('#deposit-popup').isHidden(), true, '提示窗應該已被關掉')
    assert.equal(site.apiCalls.filter((k) => k === 'FR_DEPOSITS').length, 1)
    assert.match(page.url(), /\/deposit-summary\/fr$/)
    await page.context().close()
  })

  it('Bug 再現：stealth 全開時存款頁的 Proxy(document) 沙箱丟錯，外幣抓不到，診斷記下錯誤與停留路徑', async () => {
    const fullStealth = await createStealthChromium().launch()
    try {
      const page = await (await fullStealth.newContext({ locale: 'zh-TW' })).newPage()
      await openFakeSite(page, ['0000'])
      const scraper = new EsunScraper()
      assert.equal(await scraper.login(page, CREDENTIALS), true)

      const warnings = await captureWarnings(async () => {
        assert.deepEqual(await scraper.scrapeForeignDeposits(page), [])
      })
      const diagnostic = warnings.find((w) => w.includes('外幣頁診斷')) ?? ''
      assert.match(diagnostic, /createElement/)
      assert.match(diagnostic, /"path":"\/esb\/deposit"/)
      assert.ok(warnings.some((w) => w.includes('waitForURL')), '應該卡在等存款總覽頁網址')
    } finally {
      await fullStealth.close()
    }
  })

  it('首頁被非 dialog 的遮罩蓋住：log 指出擋住點擊的元素與遮罩按鈕，不會整個登入失敗', async () => {
    const page = await newPage()
    await openFakeSite(page, ['0000'], 'home-overlay')
    const scraper = new EsunScraper()

    const warnings = await captureWarnings(async () => {
      assert.equal(await scraper.login(page, CREDENTIALS), true, '台幣已到手，登入仍算成功')
    })
    const cardTab = warnings.find((w) => w.includes('無法開啟信用卡頁籤')) ?? ''
    assert.match(cardTab, /被擋住：.*guide-mask.*intercepts pointer events/, '要看到是誰擋住，而不是等 API 逾時')
    const homeDiagnostic = warnings.find((w) => w.includes('首頁診斷')) ?? ''
    assert.match(homeDiagnostic, /"overlay":"div#guide-mask\.overlay\.guide-mask"/)
    assert.match(homeDiagnostic, /"buttons":\["下一步","略過"\]/)
    assert.match(homeDiagnostic, /歡迎使用新版網銀 #\/#/, '遮罩文字的數字要遮蔽')
    assert.equal((await scraper.scrapeDeposits()).length, 2)
    await page.context().close()
  })

  it('外幣頁失敗（session 被作廢）：回傳空陣列，log 診斷資訊且不含金額', async () => {
    const page = await newPage()
    await openFakeSite(page, ['0000'], 'kill-session')
    const scraper = new EsunScraper()
    assert.equal(await scraper.login(page, CREDENTIALS), true)

    const warnings = await captureWarnings(async () => {
      assert.deepEqual(await scraper.scrapeForeignDeposits(page), [])
    })

    const diagnostic = warnings.find((w) => w.includes('外幣頁診斷'))
    assert.ok(diagnostic, '應該印出外幣頁診斷')
    assert.match(diagnostic, /"sessionBlocked":true/)
    assert.match(diagnostic, /"path":"\/"/)
    assert.doesNotMatch(diagnostic, /12,?345/, '診斷不能帶出頁面上的金額')
    // 與 BaseScraper.run() 相同：外幣失敗不影響已取得的台幣與信用卡
    assert.equal((await scraper.scrapeDeposits()).length, 2)
    assert.equal((await scraper.scrapeCreditCards())[0].creditLimit, 100000)
    await page.context().close()
  })

  it('沒有重複登入時只送一次登入', async () => {
    const page = await newPage()
    const site = await openFakeSite(page, ['0000'])
    assert.equal(await new EsunScraper().login(page, CREDENTIALS), true)
    assert.equal(site.loginBodies.length, 1)
    await page.context().close()
  })

  it('密碼錯誤 (9003)：回傳 false，只送一次登入、不重試，也不載入首頁', async () => {
    const page = await newPage()
    const site = await openFakeSite(page, ['9003'])
    assert.equal(await new EsunScraper().login(page, CREDENTIALS), false)
    assert.equal(site.loginBodies.length, 1)
    assert.ok(!site.apiCalls.includes('TW_DEPOSITS'))
    await page.context().close()
  })

  it('重複登入確認後仍回 9005：回傳 false，不會無限重送', async () => {
    const page = await newPage()
    const site = await openFakeSite(page, ['9005'])
    assert.equal(await new EsunScraper().login(page, CREDENTIALS), false)
    assert.equal(site.loginBodies.length, 2)
    await page.context().close()
  })

  it('缺身分證字號：回傳 false，完全不送登入', async () => {
    const page = await newPage()
    const site = await openFakeSite(page, ['0000'])
    const noCustid: BankCredentials = { username: 'fakeuser', password: 'fakepass' }
    assert.equal(await new EsunScraper().login(page, noCustid), false)
    assert.equal(site.loginBodies.length, 0)
    await page.context().close()
  })
})
