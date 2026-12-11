import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  ESUN_API,
  classifyLoginResult,
  mapAccountType,
  matchApi,
  parseAmount,
  parseCreditCards,
  parseDate,
  parseForeignDeposits,
  parseTwDeposits,
  timeDepositTotal,
  type EsunApiResponse,
} from '../src/banks/esun-api.js'

const fixture = (name: string): EsunApiResponse<any> =>
  JSON.parse(readFileSync(new URL(`./fixtures/esun/${name}.json`, import.meta.url), 'utf-8'))

const ok = <T>(resultBody: T): EsunApiResponse<T> => ({ resultCode: '0000', resultDescription: '交易成功', resultBody })

describe('matchApi', () => {
  it('依路徑尾段辨識 API，忽略 query string', () => {
    const base = 'https://ebank.esunbank.com.tw/esb/mib-ctw-portal'
    assert.equal(matchApi(`${base}${ESUN_API.TW_DEPOSITS}`), 'TW_DEPOSITS')
    assert.equal(matchApi(`${base}${ESUN_API.FR_DEPOSITS}?t=1`), 'FR_DEPOSITS')
    assert.equal(matchApi('https://ebank.esunbank.com.tw/esb/mib-auth-portal/cpo08/cpo08001/home/doAction'), 'LOGIN')
  })

  it('不相關或相似的路徑回傳 null', () => {
    assert.equal(matchApi('https://ebank.esunbank.com.tw/esb/common/js/index.js'), null)
    assert.equal(matchApi('https://ebank.esunbank.com.tw/esb/mib-ctw-portal/ctw01/ctw01001/home/queryTwDepositAccountDetail'), null)
    assert.equal(matchApi('https://ebank.esunbank.com.tw/esb/mib-auth-portal/cpo08/cpo08001/auth/keepAlive'), null)
  })
})

describe('classifyLoginResult', () => {
  it('0000 成功、9005 重複登入', () => {
    assert.deepEqual(classifyLoginResult({ resultCode: '0000' }), { kind: 'success' })
    assert.deepEqual(classifyLoginResult({ resultCode: '9005' }), { kind: 'duplicate' })
  })

  it('帳密錯誤、錯誤彈窗、未知代碼都視為 fatal，並帶代碼與說明', () => {
    for (const code of ['9001', '9002', '9003', '9004', 'S003', '0499']) {
      const result = classifyLoginResult({ resultCode: code, resultDescription: '說明文字' })
      assert.equal(result.kind, 'fatal')
      assert.ok(result.kind === 'fatal' && result.message.includes(code) && result.message.includes('說明文字'))
    }
  })

  it('沒有回應或缺代碼也是 fatal', () => {
    for (const res of [null, undefined, {}]) {
      const result = classifyLoginResult(res)
      assert.equal(result.kind, 'fatal')
      assert.ok(result.kind === 'fatal' && result.message.includes('無回應代碼'))
    }
  })
})

describe('parseTwDeposits', () => {
  it('解析活存帳號、餘額、類型與別名', () => {
    assert.deepEqual(parseTwDeposits(fixture('tw-deposits')), [
      { accountNumber: '0000111100001', balance: 12345, currency: 'TWD', accountType: 'savings', nickname: '測試行儲' },
      { accountNumber: '0000222200002', balance: 67890, currency: 'TWD', accountType: 'savings', nickname: '測試數位' },
    ])
  })

  it('沒有帳戶、缺 demandDeposits 時回傳空陣列', () => {
    assert.deepEqual(parseTwDeposits(ok({ demandDeposits: { accountList: [] } })), [])
    assert.deepEqual(parseTwDeposits(ok({ demandDeposits: { accountList: null } })), [])
    assert.deepEqual(parseTwDeposits(ok({})), [])
  })

  it('略過沒有帳號的資料，餘額缺值或為 "-" 當 0，沒有別名就不帶 nickname', () => {
    const res = ok({
      demandDeposits: {
        accountList: [
          { accountNo: '', realAmount: '100' },
          { accountNo: ' 0000444400004 ', accountType: '活期存款', realAmount: '-' },
          { accountNo: '0000555500005', accountType: null, realAmount: null, accountAlias: null },
        ],
      },
    })
    assert.deepEqual(parseTwDeposits(res), [
      { accountNumber: '0000444400004', balance: 0, currency: 'TWD', accountType: 'checking' },
      { accountNumber: '0000555500005', balance: 0, currency: 'TWD', accountType: 'savings' },
    ])
  })

  it('API 失敗時丟錯，訊息帶代碼但不帶帳務資料', () => {
    assert.throws(() => parseTwDeposits({ resultCode: '0499', resultDescription: '請重新登入' }), /台幣存款 API 失敗: 0499 請重新登入/)
    assert.throws(() => parseTwDeposits(undefined), /台幣存款 API 沒有回應/)
    assert.throws(() => parseTwDeposits({ resultCode: '0000', resultBody: null }), /沒有 resultBody/)
  })
})

describe('timeDepositTotal', () => {
  it('讀取定存總額，缺值當 0', () => {
    assert.equal(timeDepositTotal(fixture('tw-deposits')), 0)
    assert.equal(timeDepositTotal(ok({ timeDeposits: { totalTDAmount: '50000' } })), 50000)
    assert.equal(timeDepositTotal(undefined), 0)
  })
})

describe('parseForeignDeposits', () => {
  it('每個幣別各一筆，含小數', () => {
    assert.deepEqual(parseForeignDeposits(fixture('fr-deposits')), [
      { accountNumber: '0000333300003', currency: 'USD', balance: 10.5 },
      { accountNumber: '0000333300003', currency: 'JPY', balance: 1000 },
      { accountNumber: '0000333300003', currency: 'CNY', balance: 0.01 },
    ])
  })

  it('沒有帳戶或幣別清單時回傳空陣列，缺幣別的資料略過', () => {
    assert.deepEqual(parseForeignDeposits(ok({ demandDeposits: { accountList: [] } })), [])
    assert.deepEqual(parseForeignDeposits(ok({ demandDeposits: { accountList: [{ accountNo: '1', realAmountList: null }] } })), [])
    const res = ok({ demandDeposits: { accountList: [{ accountNo: '1', realAmountList: [{ currency: '', amount: '5' }, { currency: 'usd', amount: '5' }] }] } })
    assert.deepEqual(parseForeignDeposits(res), [{ accountNumber: '1', currency: 'USD', balance: 5 }])
  })

  it('API 失敗時丟錯', () => {
    assert.throws(() => parseForeignDeposits({ resultCode: 'S003', resultDescription: '系統忙碌' }), /外幣存款 API 失敗: S003/)
  })
})

describe('parseCreditCards', () => {
  it('從信用卡頁籤資料取額度、本期應繳、最低應繳、截止日', () => {
    assert.deepEqual(parseCreditCards(fixture('card-summary'), fixture('card-overview')), [{
      cardNumber: '',
      cardName: '玉山信用卡',
      creditLimit: 100000,
      currentBalance: 5000,
      minimumPayment: 500,
      dueDate: '2026-12-21',
    }])
  })

  it('本期已繳清時應繳金額為 0', () => {
    const overview = fixture('card-overview')
    overview.resultBody.creditCardFeePaid = true
    const [card] = parseCreditCards(fixture('card-summary'), overview)
    assert.equal(card.currentBalance, 0)
    assert.equal(card.minimumPayment, 0)
    assert.equal(card.creditLimit, 100000)
  })

  it('沒有 overview 或 overview 失敗時不影響解析', () => {
    const [card] = parseCreditCards(fixture('card-summary'))
    assert.equal(card.currentBalance, 5000)
    const [card2] = parseCreditCards(fixture('card-summary'), { resultCode: 'S003', resultBody: { creditCardFeePaid: true } })
    assert.equal(card2.currentBalance, 5000)
  })

  it('拿不到信用卡頁籤時用 overview 代替，額度為 0', () => {
    const [card] = parseCreditCards(fixture('card-overview'), fixture('card-overview'))
    assert.equal(card.creditLimit, 0)
    assert.equal(card.currentBalance, 5000)
  })

  it('沒有信用卡時回傳空陣列', () => {
    assert.deepEqual(parseCreditCards(ok({ hasCreditCard: false, currentStatement: [] })), [])
  })

  it('只有日圓帳單、金額為 "-"、缺截止日時都當 0 且不帶 dueDate', () => {
    const res = ok({
      hasCreditCard: true,
      totalCreditLimit: '30000',
      currentStatement: [{ currency: 'JPY', totalAmountDue: '1200', minimumAmountDue: '120' }],
      currentStatementPaymentDueDate: null,
    })
    assert.deepEqual(parseCreditCards(res), [{
      cardNumber: '', cardName: '玉山信用卡', creditLimit: 30000, currentBalance: 0, minimumPayment: 0,
    }])
    const dash = ok({ hasCreditCard: true, currentStatement: [{ currency: 'TWD', totalAmountDue: '-', minimumAmountDue: '-' }] })
    assert.equal(parseCreditCards(dash)[0].currentBalance, 0)
  })

  it('API 失敗時丟錯', () => {
    assert.throws(() => parseCreditCards(undefined), /信用卡 API 沒有回應/)
  })
})

describe('parseAmount / parseDate / mapAccountType', () => {
  it('parseAmount 處理逗號、貨幣符號、括號負數與無效值', () => {
    assert.equal(parseAmount('1,234.50'), 1234.5)
    assert.equal(parseAmount('NT$ 2,000'), 2000)
    assert.equal(parseAmount('TWD 300'), 300)
    assert.equal(parseAmount('(500)'), -500)
    assert.equal(parseAmount('-'), 0)
    assert.equal(parseAmount(''), 0)
    assert.equal(parseAmount(null), 0)
  })

  it('parseDate 支援西元與民國年，無效時回傳 undefined', () => {
    assert.equal(parseDate('2026/12/21'), '2026-12-21')
    assert.equal(parseDate('2027-1-5'), '2027-01-05')
    assert.equal(parseDate('115/02/25'), '2026-02-25')
    assert.equal(parseDate('2026/12'), undefined)
    assert.equal(parseDate('--'), undefined)
    assert.equal(parseDate(null), undefined)
  })

  it('mapAccountType 對應新版帳戶名稱', () => {
    assert.equal(mapAccountType('臺幣綜存'), 'savings')
    assert.equal(mapAccountType('行員活儲'), 'savings')
    assert.equal(mapAccountType('活期存款'), 'checking')
    assert.equal(mapAccountType('定期存款'), 'fixed')
    assert.equal(mapAccountType('其他帳戶'), 'savings')
    assert.equal(mapAccountType(null), 'savings')
  })
})
