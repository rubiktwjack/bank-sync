import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { chromium, type Browser, type Page } from 'playwright'
import { PageDiagnostics, describePage, maskDigits, pointerInterceptor, snapshotPage } from '../src/utils/page-diagnostics.js'

const PAGE = `<!DOCTYPE html><html><head><title>存款總覽 2026</title></head><body>
  <div role="tablist">
    <div role="tab" aria-label=" 臺幣">臺幣</div>
    <div role="tab" aria-label="未選取 外幣">外幣</div>
    <div role="tab" style="display:none">定存 3 筆</div>
  </div>
  <div role="dialog"><p>變更密碼提醒</p><p>帳號 0000111100001 餘額 12,345</p></div>
  <div role="dialog" style="display:none">隱藏的彈窗</div>
  <p>帳戶總額 98,765</p>
</body></html>`

describe('page-diagnostics', () => {
  let browser: Browser
  let page: Page

  before(async () => {
    browser = await chromium.launch()
    page = await browser.newPage()
  })
  after(async () => { await browser.close() })

  it('maskDigits 把所有數字遮成 #', () => {
    assert.equal(maskDigits('帳號 0000111100001 餘額 12,345'), '帳號 ############# 餘額 ##,###')
    assert.equal(maskDigits('沒有數字'), '沒有數字')
  })

  it('snapshotPage 列出分頁（標記隱藏）、只列看得到的彈窗，且數字都被遮掉', async () => {
    await page.setContent(PAGE)
    const snapshot = await snapshotPage(page)
    assert.equal(snapshot.title, '存款總覽 ####')
    assert.deepEqual(snapshot.notices, [])
    assert.deepEqual(snapshot.tabs, ['臺幣', '外幣', '定存 # 筆(hidden)'])
    assert.equal(snapshot.dialogs.length, 1)
    assert.ok(snapshot.dialogs[0].startsWith('變更密碼提醒'))
    const texts = [snapshot.path, snapshot.title, ...snapshot.tabs, ...snapshot.dialogs]
    assert.doesNotMatch(texts.join('|'), /\d/, '快照的文字欄位不能有任何數字')
    assert.equal(typeof snapshot.hiddenContainers, 'number')
  })

  it('snapshotPage 找出蓋在畫面中央的 fixed 遮罩、裡面的按鈕，以及看得到的 iframe（數字遮蔽）', async () => {
    await page.setContent(`<p>首頁</p>
      <div class="tour-mask step2" style="position:fixed;inset:0;z-index:99">
        <div class="tour-card"><p>新版導覽 2/5</p><button>下一步</button><button>略過</button><button style="display:none">隱藏</button></div>
      </div>
      <iframe src="https://ads.example.com/banner/123?id=9" style="width:50px;height:50px"></iframe>
      <iframe src="https://hidden.example.com/x" style="display:none"></iframe>`)
    const { centerOverlay, iframes } = await snapshotPage(page)
    assert.equal(centerOverlay.overlay, 'div.tour-mask.step#')
    assert.ok(centerOverlay.hit?.startsWith('div.tour-mask'), `hit=${centerOverlay.hit}`)
    assert.ok(centerOverlay.text?.startsWith('新版導覽 #/#'))
    assert.deepEqual(centerOverlay.buttons, ['下一步', '略過'])
    assert.deepEqual(iframes, ['ads.example.com/banner/###'])
  })

  it('snapshotPage 沒有遮罩時 overlay 為 null', async () => {
    await page.setContent('<p style="height:100vh">一般頁面</p>')
    const { centerOverlay } = await snapshotPage(page)
    assert.equal(centerOverlay.overlay, null)
    assert.deepEqual(centerOverlay.buttons, [])
  })

  it('pointerInterceptor 從 Playwright call log 取出擋住點擊的那行（數字遮蔽），沒有就回 null', () => {
    const error = new Error([
      'locator.click: Timeout 15000ms exceeded.',
      'Call log:',
      '  - waiting for getByRole(\'tab\', { name: /信用卡/ }).first()',
      '    - <div class="mask-2026">導覽 1/5</div> intercepts pointer events',
      '  - retrying click action',
    ].join('\n'))
    assert.equal(pointerInterceptor(error), '<div class="mask-####">導覽 #/#</div> intercepts pointer events')
    const colored = new Error('locator.click: Timeout\nCall log:\n\x1B[2m    - <svg class="driver-overlay">…</svg> intercepts pointer events\x1B[22m')
    assert.equal(pointerInterceptor(colored), '<svg class="driver-overlay">…</svg> intercepts pointer events', '要拿掉 ANSI 色碼')
    assert.equal(pointerInterceptor(new Error('page.waitForURL: Timeout 15000ms exceeded.')), null)
    assert.equal(pointerInterceptor('not an error'), null)
  })

  it('describePage 頁面已關閉時回報 snapshotError 而不是丟錯', async () => {
    const closing = await browser.newPage()
    await closing.close()
    assert.ok(JSON.parse(await describePage(closing)).snapshotError)
  })

  it('snapshotPage 只回報出現的已知字句（無法登入、維護頁、擋爬蟲頁），不帶其他內文', async () => {
    await page.setContent('<p>您的網路銀行無法登入</p>')
    assert.deepEqual((await snapshotPage(page)).notices, ['無法登入'])

    await page.setContent('<p>系統進行維護中</p><p>很抱歉，目前無法提供服務，請稍候再試。王小明 您好</p>')
    const maintenance = await snapshotPage(page)
    assert.deepEqual(maintenance.notices, ['系統進行維護中', '請稍候再試'])
    assert.doesNotMatch(JSON.stringify(maintenance), /王小明/, '不能帶出頁面上的其他文字')

    await page.setContent('<title>Just a moment...</title><p>Checking your browser before accessing</p>')
    assert.deepEqual((await snapshotPage(page)).notices, ['Checking your browser'])
  })

  it('PageDiagnostics 記錄觀察期間的整頁載入與 console 錯誤（遮數字、只留前 3 筆），dispose 後停止記錄', async () => {
    const diagnostics = new PageDiagnostics(page)
    await page.setContent(PAGE)
    await page.reload()
    await page.evaluate(() => {
      for (let i = 1; i <= 5; i++) console.error(`載入失敗 ${i}`)
    })
    const report = JSON.parse(await diagnostics.describe())
    assert.ok(report.fullPageLoads >= 1, `fullPageLoads=${report.fullPageLoads}`)
    assert.deepEqual(report.consoleErrors, ['載入失敗 #', '載入失敗 #', '載入失敗 #'])

    diagnostics.dispose()
    const loadsBefore = report.fullPageLoads
    await page.reload()
    assert.equal(JSON.parse(await diagnostics.describe()).fullPageLoads, loadsBefore)
  })

  it('頁面已關閉時 describe 不會丟錯，改回報 snapshotError', async () => {
    const closing = await browser.newPage()
    const diagnostics = new PageDiagnostics(closing)
    await closing.close()
    const report = JSON.parse(await diagnostics.describe())
    assert.ok(report.snapshotError)
  })
})
