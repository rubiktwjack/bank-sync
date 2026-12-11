import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createExchange, getAvailableExchanges } from '../src/exchanges/index.js'

describe('交易所註冊表', () => {
  it('只有 BingX 與 OKX；Binance、Bybit 已移除（GitHub Actions 在美國，被兩家地區封鎖：HTTP 451 / 403）', () => {
    assert.deepEqual(getAvailableExchanges(), ['bingx', 'okx'])
  })

  it('指定已移除的交易所會直接丟錯，並列出可用的', () => {
    assert.throws(() => createExchange('binance'), /未知的交易所: binance，可用: bingx, okx/)
    assert.throws(() => createExchange('bybit'), /未知的交易所: bybit/)
  })

  it('可用的交易所都建立得起來，id 與註冊名稱一致', () => {
    for (const id of getAvailableExchanges()) {
      assert.equal(createExchange(id).exchangeId, id)
    }
  })
})
