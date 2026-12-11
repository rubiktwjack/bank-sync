import type { Page } from 'playwright'
import { BaseScraper } from '../base-scraper.js'
import type { BankCredentials, ScrapedDeposit, ScrapedForeignDeposit, ScrapedCreditCard } from '../types.js'
import { logger } from '../utils/logger.js'
import { describePage } from '../utils/page-diagnostics.js'

const BASE_URL = 'https://accessibility.linebank.com.tw'

export const LINEBANK_SELECTORS = {
  nationalId: '#nationalId',
  userId: '#userId',
  password: '#pw',
  submit: 'button[aria-label="登入友善網路銀行"]',
  modalConfirm: 'button[aria-label="確定"]',
  accountDropdown: '#account-dropdown',
  maintenanceText: '系統進行維護中',
} as const
const SEL = LINEBANK_SELECTORS

/** 查詢結果頁裡找餘額：「可用餘額」等關鍵字所在的那行，以及頁面上的 NT$ 金額（不回傳其他內文） */
const BALANCE_SCRIPT = String.raw`(function () {
  var bodyText = document.body ? document.body.innerText : '';
  var keywords = ['可用餘額', '帳戶餘額', '帳戶結餘', '存款餘額', '結餘', '餘額'];
  var balLine = '';
  for (var k = 0; k < keywords.length && !balLine; k++) {
    var m = bodyText.match(new RegExp(keywords[k] + '[^\\n]*'));
    if (m) balLine = m[0];
  }
  return { balLine: balLine, ntAmounts: (bodyText.match(/NT\$\s*[\d,]+/g) || []).slice(0, 5) };
})()`

const ACCOUNT_OPTIONS_SCRIPT = `(function () {
  var sel = document.getElementById('account-dropdown');
  if (!sel) return [];
  return Array.from(sel.options).map(function (o) { return { value: o.value, text: (o.textContent || '').trim() }; });
})()`

const CLICK_QUERY_SCRIPT = `(function () {
  var btns = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]'));
  for (var i = 0; i < btns.length; i++) {
    var t = (btns[i].textContent || btns[i].getAttribute('aria-label') || btns[i].value || '').trim();
    if (/^查詢$/.test(t)) { btns[i].click(); return true; }
  }
  return false;
})()`

export interface BalanceProbe {
  balLine: string
  ntAmounts: string[]
}

/** 從餘額那行或第一個 NT$ 金額解析餘額；找不到數字回傳 null */
export function parseBalance(probe: BalanceProbe): number | null {
  const fromLine = probe.balLine.match(/NT\$\s*(\d[\d,]*)/) ?? probe.balLine.match(/(\d[\d,]*)/)
  const match = fromLine ?? probe.ntAmounts[0]?.match(/(\d[\d,]*)/)
  return match ? parseFloat(match[1].replace(/,/g, '')) : null
}

/**
 * LINE Bank 爬蟲（使用無障礙版網銀）
 * 登入：https://accessibility.linebank.com.tw/login
 * 帳戶明細：https://accessibility.linebank.com.tw/transaction
 *
 * LINE Bank 為純網銀，僅有一個台幣主帳戶，無外幣、無信用卡。
 * 頁面會持續發出請求，不能用 networkidle 等待（永遠等不到），一律改等特定元素或文字出現。
 * repo 公開、Actions log 任何人都看得到：log 不印帳號、金額或頁面內文。
 */
export class LinebankScraper extends BaseScraper {
  readonly bankId = 'linebank'
  readonly bankName = 'LINE Bank'
  readonly loginUrl = `${BASE_URL}/login`

  /** 各步驟等待上限（ms），測試可調短 */
  readonly timeouts = { loginForm: 20000, navigation: 20000, page: 15000, modal: 3000 }

  async login(page: Page, credentials: BankCredentials): Promise<boolean> {
    // BaseScraper.run() 已經開好登入頁，這裡只等表單出現
    if (!(await this.waitForLoginForm(page))) return false

    await page.fill(SEL.nationalId, credentials.extra?.custid ?? '')
    await page.fill(SEL.userId, credentials.username)
    await page.fill(SEL.password, credentials.password)
    logger.info('[LINE Bank] 已填入帳密，點擊登入')
    await page.click(SEL.submit)

    const leftLoginPage = await page
      .waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: this.timeouts.navigation })
      .then(() => true, () => false)
    if (!leftLoginPage) {
      logger.error('[LINE Bank] 登入失敗，仍在登入頁')
      return false
    }

    await this.confirmModal(page)
    logger.info('[LINE Bank] 登入成功')
    return true
  }

  async scrapeDeposits(page: Page): Promise<ScrapedDeposit[]> {
    try {
      await page.goto(`${BASE_URL}/transaction`, { waitUntil: 'load', timeout: this.timeouts.page })
      await page.locator(SEL.accountDropdown).waitFor({ state: 'attached', timeout: this.timeouts.page })

      const accountNumber = await this.selectAccountAndQuery(page)
      if (!accountNumber) {
        logger.warn('[LINE Bank] 帳戶 dropdown 沒有可選帳戶')
        return []
      }
      const balance = await this.extractBalance(page)
      return [{ accountNumber, balance, currency: 'TWD', accountType: 'savings' }]
    } catch (error) {
      logger.error(`[LINE Bank] 爬取存款失敗: ${errorMessage(error)}`)
      logger.warn(`[LINE Bank] 交易頁診斷: ${await describePage(page)}`)
      return []
    }
  }

  async scrapeForeignDeposits(_page: Page): Promise<ScrapedForeignDeposit[]> {
    // LINE Bank 無外幣帳戶
    return []
  }

  async scrapeCreditCards(_page: Page): Promise<ScrapedCreditCard[]> {
    // LINE Bank 無信用卡
    return []
  }

  /** 等登入表單或維護頁先出現；維護中直接略過，兩者都沒有就印診斷 */
  private async waitForLoginForm(page: Page): Promise<boolean> {
    const form = page.locator(SEL.nationalId)
    const maintenance = page.getByText(SEL.maintenanceText)
    await form.or(maintenance).first().waitFor({ timeout: this.timeouts.loginForm }).catch(() => {})

    if (await form.isVisible().catch(() => false)) return true
    if (await maintenance.first().isVisible().catch(() => false)) {
      logger.warn('[LINE Bank] 友善網銀系統維護中，這次略過')
    } else {
      logger.warn(`[LINE Bank] 找不到登入表單，頁面診斷: ${await describePage(page)}`)
    }
    return false
  }

  /** 登入後可能跳出的彈窗（重複登入等），按確定 */
  private async confirmModal(page: Page): Promise<void> {
    const button = page.locator(SEL.modalConfirm).first()
    const appeared = await button
      .waitFor({ state: 'visible', timeout: this.timeouts.modal })
      .then(() => true, () => false)
    if (!appeared) return
    logger.info('[LINE Bank] 偵測到彈窗，按確定')
    await button.click()
    await button.waitFor({ state: 'hidden', timeout: this.timeouts.modal }).catch(() => {})
  }

  /** 選第一個帳戶、點查詢，回傳帳號（去除 dash）；沒有帳戶回傳空字串 */
  private async selectAccountAndQuery(page: Page): Promise<string> {
    const options = await page.evaluate<Array<{ value: string; text: string }>>(ACCOUNT_OPTIONS_SCRIPT)
    const firstReal = options.find((o) => o.value.trim().length > 0)
    if (!firstReal) return ''

    await page.selectOption(SEL.accountDropdown, firstReal.value)
    if (!(await page.evaluate<boolean>(CLICK_QUERY_SCRIPT))) {
      throw new Error('找不到「查詢」按鈕')
    }
    return firstReal.value.replace(/-/g, '')
  }

  /** 輪詢查詢結果的餘額；查詢可能整頁重新載入，evaluate 失敗就下一輪再試 */
  private async extractBalance(page: Page): Promise<number> {
    const deadline = Date.now() + this.timeouts.page
    let probe: BalanceProbe | null = null
    for (;;) {
      probe = await page.evaluate<BalanceProbe>(BALANCE_SCRIPT).catch(() => null)
      const balance = probe ? parseBalance(probe) : null
      if (balance !== null) return balance
      if (Date.now() >= deadline) break
      await page.waitForTimeout(500)
    }
    logger.warn(`[LINE Bank] 餘額解析失敗（NT$ 候選 ${probe?.ntAmounts.length ?? 0} 個）: ${await describePage(page)}`)
    return 0
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.split('\n')[0] : String(error)
}
