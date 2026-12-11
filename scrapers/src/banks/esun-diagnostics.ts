import type { ConsoleMessage, Page } from 'playwright'

/**
 * 爬蟲某一步失敗時，描述「頁面當下長什麼樣子」給 log 用。
 *
 * repo 是公開的，Actions log 任何人都看得到，所以只收集結構性資訊
 * （路徑、標題、分頁名稱、彈窗標題、事件次數），並把所有數字遮成 #，
 * 避免帳號、金額外洩。
 */
export interface PageSnapshot {
  path: string
  title: string
  sessionBlocked: boolean
  tabs: string[]
  dialogs: string[]
  hiddenContainers: number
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
    const snapshot = await snapshotPage(this.page).catch((error: unknown) => ({
      snapshotError: maskDigits(error instanceof Error ? error.message.split('\n')[0] : String(error)),
    }))
    return JSON.stringify({
      fullPageLoads: this.fullPageLoads,
      consoleErrors: this.errors.slice(0, 3),
      ...snapshot,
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
  return {
    path: location.pathname,
    title: document.title,
    sessionBlocked: /無法登入/.test(document.body ? document.body.innerText : ''),
    tabs: Array.from(document.querySelectorAll('[role="tab"]')).map((t) => short(t) + (isVisible(t) ? '' : '(hidden)')),
    dialogs: Array.from(document.querySelectorAll(dialogSelector)).filter(isVisible).map(short),
    hiddenContainers: document.querySelectorAll('[inert], [aria-hidden="true"]').length,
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
  }
}
