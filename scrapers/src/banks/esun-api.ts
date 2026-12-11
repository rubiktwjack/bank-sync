import type { ScrapedDeposit, ScrapedForeignDeposit, ScrapedCreditCard } from '../types.js'

// ─── 新版個人網路銀行（2026-09-22 改版，Vue SPA，網址 /esb/）───
// 2026-12-11 由使用者本人登入後，從真實頁面的網路請求與前端 bundle 取得。
// 所有 API 都是 POST，回應格式 { resultCode, resultDescription, resultBody }。

/** API 路徑尾段（前面是 https://ebank.esunbank.com.tw/esb/mib-xxx-portal） */
export const ESUN_API = {
  /** 登入送出 */
  LOGIN: '/cpo08/cpo08001/home/doAction',
  /** 首頁自動呼叫：台幣活存帳戶 */
  TW_DEPOSITS: '/ctwB1/ctwB1001/home/queryTWDepositAccountDetail',
  /** 存款總覽 →「外幣」分頁：外幣帳戶各幣別餘額 */
  FR_DEPOSITS: '/ctw01/ctw01001/home/queryFrDepositAccountDetail',
  /** 首頁自動呼叫：本期帳單、是否已繳 */
  CARD_OVERVIEW: '/ccmB1/ccmB1001/home/getCardOverview',
  /** 首頁「信用卡」頁籤：額度 + 本期帳單 */
  CARD_SUMMARY: '/ccmA1/ccmA1001/home/getCardSummary',
} as const

export type EsunApiKey = keyof typeof ESUN_API

export const API_SUCCESS = '0000'

/** 登入 API 的 resultCode（取自前端 bundle 的 LoginResultCode） */
export const LOGIN_RESULT = {
  SUCCESS: API_SUCCESS,
  USER_NOT_FOUND: '9001',
  USERNAME_INCORRECT: '9002',
  PXSSWORD_INCORRECT: '9003',
  OVER_18_MONTHS: '9004',
  DUPLICATE_LOGIN: '9005',
  ERROR_POPUP: 'S003',
} as const

/** 頁面上的定位方式；欄位 id 每次載入都會變（esb-a11y-form-<時間戳>-N），只能用 name 與文字 */
export const ESUN_SELECTORS = {
  login: {
    idInput: 'input[name="id"]',             // 身分證字號/統一編號
    userNameInput: 'input[name="userName"]', // 使用者名稱
    passwordInput: 'input[name="pxssword"]', // 使用者密碼
    submitText: '登入',
    duplicateConfirmText: '確定登入',         //「重複登入提醒」對話框
  },
  /** 登入後可能跳出的提示中，按了不會改動任何設定的按鈕 */
  popupSafeButtons: ['繼續使用原密碼', '下次更新'],
  depositSummaryButton: '存款總覽',
  foreignTab: /外幣/,
  creditCardTab: /信用卡/,
  /**
   * 新版網銀的新手導覽（driver.js）：全螢幕 SVG 遮罩擋住所有點擊，全新瀏覽器每次登入都會出現。
   * 導覽本身不會改任何設定，按關閉或一路「下一步」到「完成」都安全。
   */
  guide: {
    overlay: '.driver-overlay',
    popover: '.driver-popover',
    activeBodyClass: 'driver-active',
    closeButton: '.driver-popover-close-btn',
    nextButton: '.driver-popover-next-btn',
    buttonText: /^(略過|跳過|關閉|結束導覽|完成|我知道了|下一步)$/,
  },
} as const

export interface EsunApiResponse<T = unknown> {
  resultCode?: string | null
  resultDescription?: string | null
  resultBody?: T | null
}

export type LoginOutcome =
  | { kind: 'success' }
  | { kind: 'duplicate' }
  | { kind: 'fatal'; message: string }

interface TwAccount {
  accountNo?: string | null
  accountType?: string | null
  accountAlias?: string | null
  realAmount?: string | null
}

export interface TwDepositBody {
  demandDeposits?: { accountList?: TwAccount[] | null } | null
  timeDeposits?: { totalTDAmount?: string | null } | null
}

interface FrAccount {
  accountNo?: string | null
  realAmountList?: { currency?: string | null; amount?: string | null }[] | null
}

export interface FrDepositBody {
  demandDeposits?: { accountList?: FrAccount[] | null } | null
}

interface Statement {
  currency?: string | null
  totalAmountDue?: string | null
  minimumAmountDue?: string | null
}

/** getCardSummary 與 getCardOverview 共用的欄位（overview 沒有額度） */
export interface CardBody {
  hasCreditCard?: boolean | null
  totalCreditLimit?: string | null
  creditCardFeePaid?: boolean | null
  currentStatement?: Statement[] | null
  currentStatementPaymentDueDate?: string | null
}

// 台幣帳戶類型對應
const ACCOUNT_TYPE_MAP: Record<string, ScrapedDeposit['accountType']> = {
  '活期存款': 'checking',
  '活期儲蓄': 'savings',
  '活儲': 'savings',
  '綜存': 'savings',
  '行員活儲': 'savings',
  '定期存款': 'fixed',
  '定存': 'fixed',
}

/** 依網址判斷是哪一支 API，不是就回傳 null */
export function matchApi(url: string): EsunApiKey | null {
  const path = url.split('?')[0]
  for (const [key, suffix] of Object.entries(ESUN_API)) {
    if (path.endsWith(suffix)) return key as EsunApiKey
  }
  return null
}

/** 解讀登入 API 回應：成功、重複登入（需按確定登入），或其他一律視為失敗、不重試以免鎖帳號 */
export function classifyLoginResult(res: EsunApiResponse | null | undefined): LoginOutcome {
  const code = res?.resultCode
  if (code === LOGIN_RESULT.SUCCESS) return { kind: 'success' }
  if (code === LOGIN_RESULT.DUPLICATE_LOGIN) return { kind: 'duplicate' }
  const description = res?.resultDescription || '未知錯誤'
  return { kind: 'fatal', message: `${code ?? '無回應代碼'} ${description}` }
}

/** 取出 resultBody；API 失敗時丟錯（只帶代碼與說明，不帶帳務資料） */
function bodyOf<T>(res: EsunApiResponse<T> | null | undefined, label: string): T {
  if (!res) throw new Error(`${label} API 沒有回應`)
  if (res.resultCode !== API_SUCCESS) {
    throw new Error(`${label} API 失敗: ${res.resultCode ?? '無代碼'} ${res.resultDescription ?? ''}`.trim())
  }
  if (!res.resultBody) throw new Error(`${label} API 沒有 resultBody`)
  return res.resultBody
}

/** 台幣活存 */
export function parseTwDeposits(res: EsunApiResponse<TwDepositBody> | null | undefined): ScrapedDeposit[] {
  const accounts = bodyOf(res, '台幣存款').demandDeposits?.accountList ?? []
  const deposits: ScrapedDeposit[] = []
  for (const account of accounts) {
    const accountNumber = account.accountNo?.trim()
    if (!accountNumber) continue
    deposits.push({
      accountNumber,
      balance: parseAmount(account.realAmount),
      currency: 'TWD',
      accountType: mapAccountType(account.accountType),
      ...(account.accountAlias ? { nickname: account.accountAlias } : {}),
    })
  }
  return deposits
}

/** 台幣定存總額（明細格式未知，只用來提示） */
export function timeDepositTotal(res: EsunApiResponse<TwDepositBody> | null | undefined): number {
  return parseAmount(res?.resultBody?.timeDeposits?.totalTDAmount)
}

/** 外幣活存：每個帳戶的每個幣別各一筆 */
export function parseForeignDeposits(res: EsunApiResponse<FrDepositBody> | null | undefined): ScrapedForeignDeposit[] {
  const accounts = bodyOf(res, '外幣存款').demandDeposits?.accountList ?? []
  const deposits: ScrapedForeignDeposit[] = []
  for (const account of accounts) {
    const accountNumber = account.accountNo?.trim()
    if (!accountNumber) continue
    for (const item of account.realAmountList ?? []) {
      const currency = item.currency?.trim().toUpperCase()
      if (!currency) continue
      deposits.push({ accountNumber, currency, balance: parseAmount(item.amount) })
    }
  }
  return deposits
}

/**
 * 信用卡（歸戶合併成一筆，只看臺幣帳單）
 * @param summary getCardSummary（有額度）；拿不到時可傳 getCardOverview，額度會是 0
 * @param overview getCardOverview，用來判斷本期是否已繳
 */
export function parseCreditCards(
  summary: EsunApiResponse<CardBody> | null | undefined,
  overview?: EsunApiResponse<CardBody> | null,
): ScrapedCreditCard[] {
  const body = bodyOf(summary, '信用卡')
  if (body.hasCreditCard === false) return []

  const twd = body.currentStatement?.find((s) => s.currency?.toUpperCase() === 'TWD')
  const paid = overview?.resultCode === API_SUCCESS && overview.resultBody?.creditCardFeePaid === true
  const dueDate = parseDate(body.currentStatementPaymentDueDate)

  return [{
    cardNumber: '',
    cardName: '玉山信用卡',
    creditLimit: parseAmount(body.totalCreditLimit),
    currentBalance: paid ? 0 : parseAmount(twd?.totalAmountDue),
    minimumPayment: paid ? 0 : parseAmount(twd?.minimumAmountDue),
    ...(dueDate ? { dueDate } : {}),
  }]
}

/** 金額字串 → 數字；"-"、空值、無法解析都當 0，括號表示負數 */
export function parseAmount(text: string | null | undefined): number {
  if (text == null) return 0
  let cleaned = text.replace(/TWD|NT\$|[$＄,\s]/gi, '')
  if (cleaned.startsWith('(') && cleaned.endsWith(')')) {
    cleaned = '-' + cleaned.slice(1, -1)
  }
  const num = Number.parseFloat(cleaned)
  return Number.isNaN(num) ? 0 : num
}

/** 日期字串 → ISO 日期；支援西元 (2026/12/21) 與民國 (115/02/25) */
export function parseDate(text: string | null | undefined): string | undefined {
  const cleaned = text?.trim()
  if (!cleaned) return undefined
  const match = cleaned.match(/^(\d{2,4})[/\-.](\d{1,2})[/\-.](\d{1,2})$/)
  if (!match) return undefined
  const rawYear = Number.parseInt(match[1], 10)
  const year = rawYear < 200 ? rawYear + 1911 : rawYear
  if (year < 1900) return undefined
  return `${year}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`
}

/** 中文帳戶類型 → 標準類型，未知時當活儲 */
export function mapAccountType(text: string | null | undefined): ScrapedDeposit['accountType'] {
  const trimmed = text?.trim()
  if (!trimmed) return 'savings'
  for (const [key, value] of Object.entries(ACCOUNT_TYPE_MAP)) {
    if (trimmed.includes(key)) return value
  }
  return 'savings'
}
