// The CSV export is the one place in the panel where a value leaves the page and
// lands in another program, so the interesting cases are not "does it join with
// commas" but "what does Excel do with this cell" and "does an unmeasured number
// become a zero on the way out".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { csvCell, requestsCsv, timeOf } from '../lib/panel.js'

test('a plain value is written as-is, without decorative quotes', () => {
  assert.equal(csvCell('DeepSeek-V4.1'), 'DeepSeek-V4.1')
  assert.equal(csvCell(42), '42')
  assert.equal(csvCell(0), '0')
})

test('a value with a comma or a quote is quoted, and inner quotes are doubled', () => {
  assert.equal(csvCell('a,b'), '"a,b"')
  assert.equal(csvCell('say "hi"'), '"say ""hi"""')
  assert.equal(csvCell('line1\nline2'), '"line1\nline2"')
})

test('a cell that Excel would run as a formula is neutralised', () => {
  // A model name is attacker-influenced text: it comes from whatever the upstream
  // reports. `=HYPERLINK(...)` in a spreadsheet is code, not a name.
  assert.equal(csvCell('=HYPERLINK("http://x","click")'), `"'=HYPERLINK(""http://x"",""click"")"`)
  assert.equal(csvCell('+1+1'), "'+1+1")
  assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)")
  assert.equal(csvCell('-cmd'), "'-cmd")
  // ...but a negative NUMBER is a sign, not an injection attempt.
  assert.equal(csvCell(-5), '-5')
})

test('null and undefined become empty cells, and non-finite numbers are dropped', () => {
  assert.equal(csvCell(null), '')
  assert.equal(csvCell(undefined), '')
  assert.equal(csvCell(NaN), '')
  assert.equal(csvCell(Infinity), '')
})

test('timeOf renders local time, and refuses to invent one for a missing timestamp', () => {
  assert.equal(timeOf(0), '')
  assert.equal(timeOf(null), '')
  assert.equal(timeOf('nope'), '')
  const ts = Math.floor(new Date(2026, 11, 1, 9, 5, 3).getTime() / 1000)
  assert.equal(timeOf(ts), '2026-12-01 09:05:03')
})

test('the header is fixed, so two exports of the same range always line up', () => {
  const csv = requestsCsv([], { currency: '¥' })
  assert.equal(csv, 'time,model,status,stream,in_tokens,out_tokens,cached_tokens,reasoning_tokens,ttft_ms,latency_ms,cost (¥),estimated,error\r\n')
})

test('an interrupted call is written as a word, not as the stored 0', () => {
  // The proxy stores status 0 for "the answer was cut". In a spreadsheet a 0 in a
  // status column reads as a broken HTTP call, and 200 would claim the stream
  // finished. Neither is what happened.
  const csv = requestsCsv([{ ts: 0, model: 'm', status: 0, is_stream: 1 }])
  assert.match(csv, /^[^,]*,[^,]*,interrupted,stream,/m)
  const ok = requestsCsv([{ ts: 0, model: 'm', status: 200, is_stream: 0 }])
  assert.match(ok, /^[^,]*,[^,]*,ok,json,/m)
})

test('an unmeasured first-token time exports empty, never 0', () => {
  // 0 in this column would sort as the fastest request in the file and drag every
  // average computed from the CSV down with it.
  const csv = requestsCsv([{ ts: 0, model: 'm', status: 200, ttft_ms: 0 }])
  const cells = csv.trim().split('\r\n')[1].split(',')
  assert.equal(cells[8], '')
  const measured = requestsCsv([{ ts: 0, model: 'm', status: 200, ttft_ms: 250 }])
  assert.equal(measured.trim().split('\r\n')[1].split(',')[8], '250')
})

test('an unpriced row exports an empty cost, not a zero cost', () => {
  // "this model has no price entered" and "this call was free" are different facts.
  const rows = [{ ts: 0, model: 'a', status: 200 }, { ts: 0, model: 'b', status: 200 }]
  const csv = requestsCsv(rows, { priceOf: (m) => (m === 'b' ? 0.25 : null) })
  const lines = csv.trim().split('\r\n')
  assert.equal(lines[1].split(',')[10], '')
  assert.equal(lines[2].split(',')[10], '0.25')
})

test('the estimate flag and the error text travel with the row', () => {
  const csv = requestsCsv([{ ts: 0, model: 'm', status: 0, estimated: 1, error: 'stream-interrupted' }])
  const cells = csv.trim().split('\r\n')[1].split(',')
  assert.equal(cells[11], 'yes')
  assert.equal(cells[12], 'stream-interrupted')
})

test('a missing or non-array row list still produces the header', () => {
  assert.ok(requestsCsv(null).startsWith('time,model,'))
  assert.ok(requestsCsv(undefined).startsWith('time,model,'))
  assert.ok(requestsCsv({ rows: [] }).startsWith('time,model,'))
})

test('CRLF line endings, so Windows Excel does not put every row in one cell', () => {
  const csv = requestsCsv([{ ts: 0, model: 'm', status: 200 }, { ts: 0, model: 'm', status: 200 }])
  assert.equal(csv.split('\r\n').length, 4) // header + 2 rows + trailing empty
  assert.equal(/\n(?!\r)/.test(csv.replace(/\r\n/g, '')), false)
})
