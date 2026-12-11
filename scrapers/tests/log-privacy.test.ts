import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * repo 是公開的，GitHub Actions 的 log 任何人都看得到。
 * 這個測試掃描 src/ 所有 logger 呼叫，不准把帳號、金額、頁面內文內插進 log。
 * 例外：只取筆數（xxx.length）可以。
 */
const SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))
const SENSITIVE = /balance|total|twdVal|accountNumber|snippet|amount|ntAmounts|creditLimit|bodyText|innerText/i

/** 取出每個 logger.xxx( … ) 的參數原始碼（以括號配對，支援跨行） */
function loggerCalls(source: string): string[] {
  const calls: string[] = []
  const start = /logger\.(info|warn|error|debug)\(/g
  for (let m = start.exec(source); m; m = start.exec(source)) {
    let depth = 1
    let i = start.lastIndex
    for (; i < source.length && depth > 0; i++) {
      if (source[i] === '(') depth++
      else if (source[i] === ')') depth--
    }
    calls.push(source.slice(start.lastIndex, i - 1))
  }
  return calls
}

/** 取出樣板字串裡每個 ${ … } 的運算式 */
function interpolations(call: string): string[] {
  const exprs: string[] = []
  for (let i = call.indexOf('${'); i !== -1; i = call.indexOf('${', i)) {
    let depth = 1
    let j = i + 2
    for (; j < call.length && depth > 0; j++) {
      if (call[j] === '{') depth++
      else if (call[j] === '}') depth--
    }
    exprs.push(call.slice(i + 2, j - 1))
    i = j
  }
  return exprs
}

function leaks(source: string): string[] {
  return loggerCalls(source)
    .flatMap(interpolations)
    .filter((expr) => SENSITIVE.test(expr.replace(/[\w?.]*\.length/g, '')))
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.name.endsWith('.ts') ? [path] : []
  })
}

describe('log 不外洩帳號與金額', () => {
  it('檢查器本身：抓得到過去外洩的寫法，筆數與一般訊息不誤判', () => {
    assert.deepEqual(leaks('logger.info(`[LINE Bank] 主帳戶 ${accountNumber}, 餘額 ${balance}`)'), ['accountNumber', 'balance'])
    assert.deepEqual(
      leaks('logger.info(`[OKX] ${symbol}: ${total} (≈ NT$${Math.round(twdVal).toLocaleString()})`)'),
      ['total', 'Math.round(twdVal).toLocaleString()'],
    )
    assert.deepEqual(leaks('logger.warn(\n  `x ${result.ntAmounts.join(", ")} body: "${result.snippet}"`,\n)'), ['result.ntAmounts.join(", ")', 'result.snippet'])
    assert.deepEqual(leaks('logger.info(`取得 ${balances.length} 筆資產`)'), [])
    assert.deepEqual(leaks('logger.warn(`候選 ${probe?.ntAmounts.length ?? 0} 個`)'), [])
    assert.deepEqual(leaks('logger.error(`失敗: ${errorMessage(error)} ${await describePage(page)}`)'), [])
  })

  it('src/ 裡沒有任何 logger 呼叫內插帳號、金額或頁面內文', () => {
    const found = sourceFiles(SRC_DIR).flatMap((file) =>
      leaks(readFileSync(file, 'utf-8')).map((expr) => `${relative(SRC_DIR, file)}: \${${expr}}`),
    )
    assert.deepEqual(found, [])
  })
})
