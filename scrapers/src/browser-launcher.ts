import { chromium as vanillaChromium } from 'playwright'
import { addExtra } from 'playwright-extra'
import StealthPlugin from 'puppeteer-extra-plugin-stealth'

/**
 * 建立帶 stealth plugin 的 Chromium launcher（每次呼叫都是獨立實例，互不影響）。
 *
 * skipEvasions：這家銀行要關掉的 stealth 偽裝。例如 `iframe.contentWindow` 會在 document 上
 * 定義唯讀、不可重設的 createElement，用 Proxy(document) 當沙箱的 micro-frontend 一讀就丟
 * TypeError（玉山新版網銀的存款頁就是這樣壞掉的）。
 */
export function createStealthChromium(skipEvasions: readonly string[] = []) {
  const stealth = StealthPlugin()
  for (const name of skipEvasions) {
    if (!stealth.availableEvasions.has(name)) {
      throw new Error(`未知的 stealth 偽裝：${name}`)
    }
    stealth.enabledEvasions.delete(name)
  }
  return addExtra(vanillaChromium).use(stealth)
}
