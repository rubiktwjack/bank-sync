import type { ConsoleMessage, Page } from 'playwright'

/**
 * 爬蟲某一步失敗時，描述「頁面當下長什麼樣子」給 log 用。
 *
 * repo 是公開的，Actions log 任何人都看得到，所以只收集結構性資訊
 * （路徑、標題、分頁名稱、彈窗標題、事件次數），並把所有數字遮成 #，
 * 避免帳號、金額外洩。
 */
/**
 * 頁面上可能出現、且有助於判斷狀況的已知字句。只回報「出現了哪些」，
 * 不輸出頁面上的自由文字（可能有姓名、帳號）。
 */
export const KNOWN_NOTICES = [
  '無法登入', '系統進行維護中', '請稍候再試', '重新登入', '逾時',
  'Access Denied', 'Just a moment', 'Checking your browser', 'captcha',
] as const

export interface PageSnapshot {
  path: string
  title: string
  /** KNOWN_NOTICES 中出現在頁面上的字句 */
  notices: string[]
  tabs: string[]
  dialogs: string[]
  hiddenContainers: number
  /** 畫面正中央最上層的元素，以及它最外層的 position:fixed 祖先（遮罩）與裡面的按鈕 */
  centerOverlay: { hit: string | null; overlay: string | null; text: string | null; buttons: string[] }
  /** 看得到的 iframe（host + path 前段） */
  iframes: string[]
}

export class PageDiagnostics {
  private fullPageLoads = 0
  private errors: string[] = []

  private readonly onLoad = () => { this.fullPageLoads++ }
  private readonly onConsole = (msg: ConsoleMessage) => {
    if (msg.type() === 'error') this.errors.push(maskDigits(msg.text()).slice(0, 100))
  }
  private readonly onPageError = (error: Error) => {
    this.errors.push(`pageerror: ${maskDigits(error.message).slice(0, 100)}`)
  }

  constructor(private readonly page: Page) {
    page.on('load', this.onLoad)
    page.on('console', this.onConsole)
    page.on('pageerror', this.onPageError)
  }

  dispose(): void {
    this.page.off('load', this.onLoad)
    this.page.off('console', this.onConsole)
    this.page.off('pageerror', this.onPageError)
  }

  /** 一行 JSON：開始觀察後的整頁載入次數、console 錯誤、頁面快照 */
  async describe(): Promise<string> {
    return JSON.stringify({
      fullPageLoads: this.fullPageLoads,
      consoleErrors: this.errors.slice(0, 3),
      ...(await safeSnapshot(this.page)),
    })
  }
}

export function maskDigits(text: string): string {
  return text.replace(/\d/g, '#')
}

/**
 * 在瀏覽器裡執行的快照程式。刻意寫成字串：tsx/esbuild 會替具名函式加上 __name() 包裝，
 * 但瀏覽器裡沒有 __name，直接傳函式給 page.evaluate 會 ReferenceError。
 */
const SNAPSHOT_SCRIPT = `(() => {
  const isVisible = (el) => {
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden'
  }
  const short = (el) => (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 30)
  const dialogSelector = '[role="dialog"], [role="alertdialog"], [aria-modal="true"]'
  const describeEl = (el) => {
    if (!el) return null
    const cls = (el.getAttribute('class') || '').trim().split(/\\s+/).filter(Boolean).slice(0, 3).join('.')
    return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (cls ? '.' + cls : '')
  }
  const overlayAt = (x, y) => {
    const hit = document.elementFromPoint(x, y)
    let fixed = null
    for (let n = hit; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      if (getComputedStyle(n).position === 'fixed') fixed = n
    }
    return {
      hit: describeEl(hit),
      overlay: describeEl(fixed),
      text: fixed ? short(fixed) : null,
      buttons: fixed ? Array.from(fixed.querySelectorAll('button, [role="button"], a')).filter(isVisible).map(short).filter(Boolean).slice(0, 8) : [],
    }
  }
  const frameSource = (f) => {
    try { const u = new URL(f.src || 'about:blank', location.href); return u.host + u.pathname.slice(0, 40) } catch (e) { return '?' }
  }
  return {
    path: location.pathname,
    title: document.title,
    notices: ${JSON.stringify(KNOWN_NOTICES)}.filter((n) => (document.body ? document.body.innerText : '').includes(n)),
    tabs: Array.from(document.querySelectorAll('[role="tab"]')).map((t) => short(t) + (isVisible(t) ? '' : '(hidden)')),
    dialogs: Array.from(document.querySelectorAll(dialogSelector)).filter(isVisible).map(short),
    hiddenContainers: document.querySelectorAll('[inert], [aria-hidden="true"]').length,
    centerOverlay: overlayAt(innerWidth / 2, innerHeight / 2),
    iframes: Array.from(document.querySelectorAll('iframe')).filter(isVisible).map(frameSource),
  }
})()`

/** 在頁面裡收集結構資訊；所有文字都遮掉數字並截短 */
export async function snapshotPage(page: Page): Promise<PageSnapshot> {
  const raw = await page.evaluate<PageSnapshot>(SNAPSHOT_SCRIPT)
  return {
    ...raw,
    path: maskDigits(raw.path),
    title: maskDigits(raw.title),
    tabs: raw.tabs.map(maskDigits),
    dialogs: raw.dialogs.map(maskDigits),
    centerOverlay: {
      hit: maskNullable(raw.centerOverlay.hit),
      overlay: maskNullable(raw.centerOverlay.overlay),
      text: maskNullable(raw.centerOverlay.text),
      buttons: raw.centerOverlay.buttons.map(maskDigits),
    },
    iframes: raw.iframes.map(maskDigits),
  }
}

function maskNullable(text: string | null): string | null {
  return text === null ? null : maskDigits(text)
}

/** 頁面快照的一行 JSON；拿不到快照時回報錯誤而不是丟錯 */
export async function describePage(page: Page): Promise<string> {
  return JSON.stringify(await safeSnapshot(page))
}

async function safeSnapshot(page: Page): Promise<PageSnapshot | { snapshotError: string }> {
  return snapshotPage(page).catch((error: unknown) => ({
    snapshotError: maskDigits(error instanceof Error ? error.message.split('\n')[0] : String(error)),
  }))
}

/**
 * 從 Playwright 點擊逾時的 call log 找出「誰擋住了點擊」那一行，例如
 * `<div class="mask">…</div> intercepts pointer events`；找不到回傳 null。數字一律遮蔽。
 */
export function pointerInterceptor(error: unknown): string | null {
  if (!(error instanceof Error)) return null
  const line = error.message.split('\n').find((l) => l.includes('intercepts pointer events'))
  if (!line) return null
  // call log 帶有 ANSI 色碼（例如 \x1B[2m），先拿掉
  const plain = line.replace(/\x1B\[[0-9;]*m/g, '').trim().replace(/^-\s*/, '')
  return maskDigits(plain).slice(0, 200)
}
