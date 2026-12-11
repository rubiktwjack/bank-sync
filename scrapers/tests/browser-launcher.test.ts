import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createStealthChromium } from '../src/browser-launcher.js'
import { EsunScraper } from '../src/banks/esun.js'
import { CtbcScraper } from '../src/banks/ctbc.js'

// 在頁面裡檢查 stealth 偽裝的效果；寫成字串避免 tsx 替函式加 __name 包裝
const PROBE = `(() => {
  const own = Object.getOwnPropertyDescriptor(document, 'createElement')
  let proxyError = null
  try {
    const sandbox = new Proxy(document, { get: (t, k) => { const v = Reflect.get(t, k); return typeof v === 'function' ? v.bind(t) : v } })
    sandbox.createElement('div')
  } catch (e) { proxyError = String(e.message) }
  return { ownCreateElement: own ? { configurable: own.configurable, writable: own.writable } : null, proxyError, webdriver: navigator.webdriver }
})()`

type Probe = { ownCreateElement: { configurable: boolean; writable: boolean } | null; proxyError: string | null; webdriver: boolean | undefined }

async function probe(skip: readonly string[]): Promise<Probe> {
  const browser = await createStealthChromium(skip).launch()
  try {
    const page = await browser.newPage()
    await page.setContent('<p>probe</p>')
    return await page.evaluate<Probe>(PROBE)
  } finally {
    await browser.close()
  }
}

describe('createStealthChromium', () => {
  it('Bug 再現：預設全開時 document.createElement 被定義成唯讀不可重設，Proxy(document) 沙箱一讀就丟錯', async () => {
    const result = await probe([])
    assert.deepEqual(result.ownCreateElement, { configurable: false, writable: false })
    assert.match(result.proxyError ?? '', /createElement/)
  })

  it('玉山的設定：關掉 iframe.contentWindow 後沙箱正常，其他偽裝（navigator.webdriver）仍然有效', async () => {
    const result = await probe(new EsunScraper().stealthEvasionsToSkip)
    assert.equal(result.ownCreateElement, null)
    assert.equal(result.proxyError, null)
    assert.ok(!result.webdriver, 'stealth 其他偽裝應該還在')
  })

  it('其他銀行預設不跳過任何偽裝', () => {
    assert.deepEqual(new CtbcScraper().stealthEvasionsToSkip, [])
  })

  it('打錯偽裝名稱時直接丟錯，不會默默全開', () => {
    assert.throws(() => createStealthChromium(['iframe.contentWindw']), /未知的 stealth 偽裝/)
  })

  it('每次建立的 launcher 互相獨立：玉山關掉的偽裝不影響之後建立的預設 launcher', async () => {
    await probe(new EsunScraper().stealthEvasionsToSkip)
    const result = await probe([])
    assert.ok(result.ownCreateElement, '預設 launcher 應該仍有 iframe.contentWindow 偽裝')
  })
})
