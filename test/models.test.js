/* test/models.test.js - the model table's pure builder.
 *
 * The point of these cases is that the three sources fail independently and the table
 * must never turn a missing read into a confident zero: a model with no usage row is
 * "nothing recorded", not "0 calls", and a model the probe never touched has unknown
 * levels rather than "accepts nothing".
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { buildModelRows, virtualSuffixOf } from '../lib/models.js'

const SUFFIXES = { Low: 'low', Medium: 'medium', High: 'high', XHigh: 'xhigh', Max: 'max' }

function models(ids) {
  return { object: 'list', data: ids.map((id) => ({ id, name: id, owned_by: 'openai', max_model_len: 131072 })) }
}

test('a virtual thinking-level variant is recognised by its suffix', () => {
  assert.deepEqual(virtualSuffixOf('GLM-5.3-Flash-High', SUFFIXES), { base: 'GLM-5.3-Flash', suffix: 'High', level: 'high' })
  assert.equal(virtualSuffixOf('GLM-5.3-Flash', SUFFIXES), null)
  // A model whose own name ends in a level word must not be mistaken for a variant:
  // the separator is required, so "High" alone and "FooHigh" are both real ids.
  assert.equal(virtualSuffixOf('High', SUFFIXES), null)
  assert.equal(virtualSuffixOf('FooHigh', SUFFIXES), null)
})

test('virtual variants are folded into their base instead of becoming rows', () => {
  const rows = buildModelRows(
    models(['GLM-5.3-Flash', 'GLM-5.3-Flash-High', 'GLM-5.3-Flash-Max']),
    { probed: {}, virtual_suffixes: SUFFIXES, probe_levels: ['low', 'high'] },
    [],
    [],
  )
  assert.deepEqual(rows.map((r) => r.id), ['GLM-5.3-Flash'])
})

test('a model with no usage row is "nothing recorded", not zero calls', () => {
  const rows = buildModelRows(models(['a']), null, [], [], {})
  assert.equal(rows[0].usageKnown, false)
  assert.equal(rows[0].calls, 0)
  assert.equal(rows[0].cost, null)
})

test('usage and price are joined per model, and an unpriced model has no cost', () => {
  const prices = { currency: '¥', prices: { priced: { input: 10, cached: 2, output: 30 } } }
  const rows = buildModelRows(
    models(['priced', 'unpriced']),
    null,
    [],
    [
      { model: 'priced', calls: 2, in_tokens: 1000, out_tokens: 200, cached_tokens: 0 },
      { model: 'unpriced', calls: 1, in_tokens: 500, out_tokens: 100, cached_tokens: 0 },
    ],
    { prices },
  )
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
  assert.equal(byId.priced.usageKnown, true)
  assert.equal(byId.priced.calls, 2)
  assert.ok(byId.priced.cost > 0)
  assert.equal(byId.unpriced.cost, null)
  assert.equal(byId.unpriced.currency, '¥')
})

test('unknown probe levels stay null, and an empty list means "probed, accepts nothing"', () => {
  const rows = buildModelRows(
    models(['never-probed', 'refuses', 'accepts']),
    {
      probed: { refuses: { levels: [], at: 100 }, accepts: { levels: ['low', 'high'], at: 200 } },
      virtual_suffixes: SUFFIXES,
      probe_levels: ['low', 'medium', 'high'],
    },
    [],
    [],
  )
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
  assert.equal(byId['never-probed'].levels, null)
  assert.deepEqual(byId.refuses.levels, [])
  assert.deepEqual(byId.accepts.levels, ['low', 'high'])
  assert.equal(byId.accepts.probedAt, 200)
  assert.deepEqual(byId.accepts.probeLevels, ['low', 'medium', 'high'])
})

test('declared and disabled are separate facts', () => {
  const rows = buildModelRows(models(['a', 'b', 'c']), null, ['a', 'b'], [], { disabledModels: ['b'] })
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
  // a: declared and on. b: declared but switched off. c: never declared at all.
  assert.equal(byId.a.declared, true)
  assert.equal(byId.a.disabled, false)
  assert.equal(byId.b.declared, true)
  assert.equal(byId.b.disabled, true)
  assert.equal(byId.c.declared, false)
  assert.equal(byId.c.disabled, false)
})

test('a context length the backend did not publish stays null, never 0', () => {
  const payload = { data: [{ id: 'no-ctx' }, { id: 'zero-ctx', max_model_len: 0 }, { id: 'has-ctx', max_model_len: 262144 }] }
  const rows = buildModelRows(payload, null, [], [])
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
  assert.equal(byId['no-ctx'].contextLength, null)
  assert.equal(byId['zero-ctx'].contextLength, null)
  assert.equal(byId['has-ctx'].contextLength, 262144)
})

test('a failed backend read produces an empty table rather than throwing', () => {
  assert.deepEqual(buildModelRows(null, null, [], []), [])
  assert.deepEqual(buildModelRows(undefined, undefined, undefined, undefined), [])
  // An entry with no id is dropped: it could not be declared, toggled or looked up.
  assert.deepEqual(buildModelRows({ data: [{ name: 'nameless' }] }, null, [], []), [])
})

test('rows are sorted by id so the table does not reshuffle between reads', () => {
  const rows = buildModelRows(models(['zeta', 'alpha', 'Mike']), null, [], [])
  // Code-unit order, not locale order: 'M' (0x4D) sorts before 'a' (0x61), and the
  // order must not depend on the machine's locale.
  assert.deepEqual(rows.map((r) => r.id), ['Mike', 'alpha', 'zeta'])
})
