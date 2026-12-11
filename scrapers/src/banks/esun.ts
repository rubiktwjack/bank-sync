import type { Locator, Page, Response } from 'playwright'
import { BaseScraper } from '../base-scraper.js'
import type { BankCredentials, ScrapedDeposit, ScrapedForeignDeposit, ScrapedCreditCard } from '../types.js'
import { logger } from '../utils/logger.js'
import {
  ESUN_SELECTORS as SEL,
  type EsunApiKey,
  type EsunApiResponse,
  type LoginOutcome,
  classifyLoginResult,
  matchApi,
  parseCreditCards,
  parseForeignDeposits,
  parseTwDeposits,
  timeDepositTotal,
} from './esun-api.js'
import { PageDiagnostics, describePage, maskDigits, pointerInterceptor } from '../utils/page-diagnostics.js'

const LOGIN_TIMEOUT = 30000
const PAGE_TIMEOUT = 15000
const POPUP_APPEAR_TIMEOUT = 3000
const GUIDE_APPEAR_TIMEOUT = 1500
const GUIDE_CLOSE_TIMEOUT = 1000
const GUIDE_MAX_CLICKS = 15

/**
 * 頁面上是否有新手導覽：driver.js 的 class，或蓋滿畫面的 fixed SVG（class 改名時的備援）。
 * 寫成字串交給 page.evaluate，避免 tsx 替函式加上瀏覽器裡沒有的 __name。
 */
const GUIDE_PRESENT_SCRIPT = `(() => {
  const g = ${JSON.stringify({ overlay: SEL.guide.overlay, popover: SEL.guide.popover, body: SEL.guide.activeBodyClass })}
  if (document.querySelector(g.overlay + ', ' + g.popover) || document.body.classList.contains(g.body)) return true
  return Array.from(document.querySelectorAll('svg')).some((svg) => {
    const rect = svg.getBoundingClientRect()
    return getComputedStyle(svg).position === 'fixed' && rect.width >= innerWidth * 0.9 && rect.height >= innerHeight * 0.9
  })
})()`

/**
 * 玉山銀行爬蟲（2026-09-22 新版個人網路銀行）
 *
 * 新版是 Vue SPA，頁面資料都來自 JSON API，所以不解析 DOM，
 * 而是攔截頁面自己發出的 API 回應（endpoint 與格式見 esun-api.ts）：
 * 1. 登入：填身分證字號 / 使用者名稱 / 密碼 → 讀登入 API 結果；重複登入時按「確定登入」
 * 2. 首頁：自動載入台幣存款、信用卡總覽；關掉登入提示後點「信用卡」頁籤取得額度
 * 3. 外幣：點「存款總覽」→「外幣」分頁
 *
 * 注意事項：
 * - 使用者名稱錯 5 次會鎖帳號、密碼錯 5 次會停用：帳密錯誤一律不重試
 * - repo 是公開的，Actions log 只能印筆數與錯誤代碼，不能印帳號或金額
 * - 閒置約 5 分鐘自動登出
 *
 * 環境變數：
 *   BANK_ESUN_ENABLED=true
 *   BANK_ESUN_EXTRA_CUSTID=<身分證字號>
 *   BANK_ESUN_USERNAME=<使用者名稱>
 *   BANK_ESUN_PASSWORD=<密碼>
 */
export class EsunScraper extends BaseScraper {
  readonly bankId = 'esun'
  readonly bankName = '玉山銀行'
  readonly loginUrl = 'https://ebank.esunbank.com.tw/'
  // 存款頁是 micro-frontend，沙箱用 Proxy(document)；這項偽裝會讓 document.createElement 變成唯讀不可重設，
  // 沙箱一讀就丟 TypeError，存款頁整個載不出來（外幣抓不到）
  override readonly stealthEvasionsToSkip = ['iframe.contentWindow']

  /** 本次登入期間攔截到的 API 回應（同一支 API 只留最新一次） */
  private captured = new Map<EsunApiKey, EsunApiResponse<any>>()

  async login(page: Page, credentials: BankCredentials): Promise<boolean> {
    const custid = credentials.extra?.custid
    if (!custid) {
      logger.error('[玉山銀行] 缺少身分證字號 (BANK_ESUN_EXTRA_CUSTID)')
      return false
    }

    this.captured.clear()
    page.on('response', (res) => { void this.capture(res) })

    const idInput = page.locator(SEL.login.idInput)
    await idInput.waitFor({ state: 'visible', timeout: LOGIN_TIMEOUT })
    await idInput.fill(custid)
    await page.locator(SEL.login.userNameInput).fill(credentials.username)
    await page.locator(SEL.login.passwordInput).fill(credentials.password)

    const outcome = await this.submitLogin(page)
    if (outcome.kind !== 'success') {
      logger.error(`[玉山銀行] 登入失敗: ${outcome.kind === 'fatal' ? outcome.message : outcome.kind}`)
      return false
    }

    if (!(await this.waitForCaptured('TW_DEPOSITS', LOGIN_TIMEOUT))) {
      logger.error('[玉山銀行] 登入後首頁沒有載入存款資料')
      return false
    }
    logger.info('[玉山銀行] 登入成功，首頁已載入')
    await this.loadHomeExtras(page)
    return true
  }

  async scrapeDeposits(): Promise<ScrapedDeposit[]> {
    try {
      const res = this.captured.get('TW_DEPOSITS')
      if (timeDepositTotal(res) > 0) {
        logger.warn('[玉山銀行] 帳戶有台幣定存，目前尚未解析定存明細')
      }
      return parseTwDeposits(res)
    } catch (error) {
      logger.warn(`[玉山銀行] 台幣存款解析失敗: ${errorMessage(error)}`)
      return []
    }
  }

  async scrapeForeignDeposits(page: Page): Promise<ScrapedForeignDeposit[]> {
    const diagnostics = new PageDiagnostics(page)
    try {
      await this.openDepositSummary(page)
      // 用 [role=tab] + 文字找，不依賴無障礙名稱（aria-label 是「未選取 外幣」）
      const tab = page.locator('[role="tab"]').filter({ hasText: SEL.foreignTab }).first()
      await tab.waitFor({ timeout: PAGE_TIMEOUT })
      await this.clickForApi(page, tab, 'FR_DEPOSITS')
      return parseForeignDeposits(await this.waitForCaptured('FR_DEPOSITS', PAGE_TIMEOUT))
    } catch (error) {
      logger.warn(`[玉山銀行] 外幣存款爬取失敗: ${errorMessage(error)}`)
      logger.warn(`[玉山銀行] 外幣頁診斷: ${await diagnostics.describe()}`)
      return []
    } finally {
      diagnostics.dispose()
    }
  }

  async scrapeCreditCards(): Promise<ScrapedCreditCard[]> {
    try {
      const overview = this.captured.get('CARD_OVERVIEW')
      const summary = this.captured.get('CARD_SUMMARY')
      if (!summary) {
        logger.warn('[玉山銀行] 沒有取得信用卡頁籤資料，改用首頁總覽（沒有額度）')
      }
      return parseCreditCards(summary ?? overview, overview)
    } catch (error) {
      logger.warn(`[玉山銀行] 信用卡解析失敗: ${errorMessage(error)}`)
      return []
    }
  }

  /** 點首頁看得到的「存款總覽」，並確認網址進到存款總覽頁（SPA 內切換，不能整頁重載，否則 session 會被作廢） */
  private async openDepositSummary(page: Page): Promise<void> {
    const button = page.getByRole('button', { name: SEL.depositSummaryButton, exact: true })
      .filter({ visible: true }).first()
    const buttonClass = await button.evaluate((el) => el.className, undefined, { timeout: PAGE_TIMEOUT }).catch(() => '?')
    logger.info(`[玉山銀行] 點擊存款總覽（class="${buttonClass}"）`)
    await button.click({ timeout: PAGE_TIMEOUT })
    await page.waitForURL(/\/deposit-summary\//, { timeout: PAGE_TIMEOUT })
    // 全新瀏覽器（CI）進到存款頁可能另有提示窗或導覽
    await this.dismissOverlays(page)
  }

  // ─── 登入流程 ───

  /** 按「登入」；遇到重複登入就按「確定登入」再送一次 */
  private async submitLogin(page: Page): Promise<LoginOutcome> {
    const submit = page.getByRole('button', { name: SEL.login.submitText, exact: true })
    let outcome = await this.clickAndReadLogin(page, () => submit.click())

    if (outcome.kind === 'duplicate') {
      logger.info('[玉山銀行] 偵測到重複登入，點擊「確定登入」...')
      const confirm = page.getByRole('button', { name: SEL.login.duplicateConfirmText, exact: true })
      outcome = await this.clickAndReadLogin(page, () => confirm.click())
    }
    if (outcome.kind === 'duplicate') {
      return { kind: 'fatal', message: '按下確定登入後仍回報重複登入' }
    }
    return outcome
  }

  private async clickAndReadLogin(page: Page, click: () => Promise<void>): Promise<LoginOutcome> {
    const [res] = await Promise.all([this.waitForApi(page, 'LOGIN', LOGIN_TIMEOUT), click()])
    const json = (await res.json().catch(() => null)) as EsunApiResponse | null
    return classifyLoginResult(json)
  }

  /** 關掉登入提示，再點首頁「信用卡」頁籤取得額度（失敗不影響其他資料） */
  private async loadHomeExtras(page: Page): Promise<void> {
    await this.dismissOverlays(page)
    try {
      const tab = page.getByRole('tab', { name: SEL.creditCardTab }).first()
      await tab.waitFor({ timeout: PAGE_TIMEOUT })
      await this.clickForApi(page, tab, 'CARD_SUMMARY')
      await this.waitForCaptured('CARD_SUMMARY', PAGE_TIMEOUT)
    } catch (error) {
      logger.warn(`[玉山銀行] 無法開啟信用卡頁籤: ${errorMessage(error)}`)
      logger.warn(`[玉山銀行] 首頁診斷: ${await describePage(page)}`)
    }
  }

  /** 只按已知安全的按鈕（繼續使用原密碼、下次更新）；其他彈窗只記錄，不亂按 */
  /** 關掉已知的提示窗與新手導覽；未知的只記錄 */
  private async dismissOverlays(page: Page): Promise<void> {
    await this.dismissLoginPopups(page)
    await this.dismissGuideTour(page)
  }

  /** 新手導覽：先按 Escape，關不掉再按關閉／下一步直到結束（有上限，不會無限點） */
  private async dismissGuideTour(page: Page): Promise<void> {
    if (!(await this.waitForGuide(page, true, GUIDE_APPEAR_TIMEOUT))) return
    await page.keyboard.press('Escape')
    let clicks = 0
    while (!(await this.waitForGuide(page, false, GUIDE_CLOSE_TIMEOUT)) && clicks < GUIDE_MAX_CLICKS) {
      const button = this.guideButton(page)
      if (!(await button.isVisible().catch(() => false))) break
      await button.click({ timeout: GUIDE_CLOSE_TIMEOUT }).catch(() => {})
      clicks++
    }
    if (await this.waitForGuide(page, false, GUIDE_CLOSE_TIMEOUT)) {
      logger.info(`[玉山銀行] 關閉新手導覽（${clicks === 0 ? 'Escape' : `按了 ${clicks} 次按鈕`}）`)
    } else {
      logger.warn(`[玉山銀行] 新手導覽關不掉（按了 ${clicks} 次）：${await this.guideText(page)}｜${await describePage(page)}`)
    }
  }

  /** 導覽框的文字（含按鈕），數字遮蔽 */
  private async guideText(page: Page): Promise<string> {
    const text = await page.locator(SEL.guide.popover).first().innerText({ timeout: GUIDE_CLOSE_TIMEOUT }).catch(() => '')
    return maskDigits(text.replace(/\s+/g, ' ').trim()).slice(0, 80) || '（沒有導覽框文字）'
  }

  private guideButton(page: Page): Locator {
    const guide = SEL.guide
    return page.locator(guide.closeButton)
      .or(page.locator(guide.nextButton))
      .or(page.getByRole('button', { name: guide.buttonText }))
      .filter({ visible: true })
      .first()
  }

  /** 輪詢直到導覽出現（present=true）或消失（present=false）；driver.js 有淡入淡出動畫 */
  private async waitForGuide(page: Page, present: boolean, timeout: number): Promise<boolean> {
    const deadline = Date.now() + timeout
    for (;;) {
      if ((await page.evaluate<boolean>(GUIDE_PRESENT_SCRIPT).catch(() => false)) === present) return true
      if (Date.now() >= deadline) return false
      await page.waitForTimeout(200)
    }
  }

  private async dismissLoginPopups(page: Page): Promise<void> {
    const anySafeButton = page.getByRole('button', { name: new RegExp(SEL.popupSafeButtons.join('|')) })
    await anySafeButton.first().waitFor({ timeout: POPUP_APPEAR_TIMEOUT }).catch(() => {})

    for (let round = 0; round < 4; round++) {
      const clicked = await this.clickFirstVisible(page, SEL.popupSafeButtons)
      if (!clicked) break
      logger.info(`[玉山銀行] 關閉登入提示：按「${clicked}」`)
      await page.waitForTimeout(500)
    }
    await this.logUnknownDialogs(page)
  }

  private async clickFirstVisible(page: Page, names: readonly string[]): Promise<string | null> {
    for (const name of names) {
      const button = page.getByRole('button', { name, exact: true }).filter({ visible: true }).first()
      if (await button.isVisible().catch(() => false)) {
        await button.click()
        return name
      }
    }
    return null
  }

  private async logUnknownDialogs(page: Page): Promise<void> {
    const dialogs = page.locator('[role="dialog"], [role="alertdialog"]').filter({ visible: true })
    const count = await dialogs.count().catch(() => 0)
    for (let i = 0; i < count; i++) {
      const firstLine = (await dialogs.nth(i).innerText().catch(() => '')).trim().split('\n')[0]
      logger.warn(`[玉山銀行] 有未處理的彈窗：${maskDigits(firstLine).slice(0, 40)}`)
    }
  }

  // ─── API 攔截 ───

  private async capture(res: Response): Promise<void> {
    const key = matchApi(res.url())
    if (!key) return
    try {
      this.captured.set(key, await res.json())
    } catch {
      // 不是 JSON（例如被導到錯誤頁），忽略
    }
  }

  /**
   * 點擊並等指定 API 回應。先等點擊完成：點不到時丟出的是點擊錯誤（含被誰擋住），
   * 而不是等 API 的逾時，才看得出原因。
   */
  private async clickForApi(page: Page, target: Locator, key: EsunApiKey): Promise<void> {
    const response = this.waitForApi(page, key)
    response.catch(() => {}) // 點擊失敗時不留下 unhandled rejection
    await target.click({ timeout: PAGE_TIMEOUT })
    await response
  }

  private waitForApi(page: Page, key: EsunApiKey, timeout = PAGE_TIMEOUT): Promise<Response> {
    return page.waitForResponse(
      (res) => res.request().method() === 'POST' && matchApi(res.url()) === key,
      { timeout },
    )
  }

  /** 等 capture() 把回應存進來（waitForResponse 回來時 JSON 可能還在讀） */
  private async waitForCaptured(key: EsunApiKey, timeout: number): Promise<EsunApiResponse<any> | undefined> {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const value = this.captured.get(key)
      if (value) return value
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    return this.captured.get(key)
  }
}

/** 錯誤訊息只取第一行；點擊被擋住時附上擋住的元素 */
function errorMessage(error: unknown): string {
  const first = error instanceof Error ? error.message.split('\n')[0] : String(error)
  const interceptor = pointerInterceptor(error)
  return interceptor ? `${first}（被擋住：${interceptor}）` : first
}
