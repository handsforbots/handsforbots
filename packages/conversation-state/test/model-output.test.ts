import type { Message } from '@handsforbots/core'
import { Ajv } from 'ajv'
import { describe, expect, it } from 'vitest'
import { applyUpdate, emptyState } from '../src/apply.js'
import { conversationStatePrompt, conversationStateSchema, defineSections, DEFAULT_SECTIONS } from '../src/server.js'

const sections = defineSections({
  ...DEFAULT_SECTIONS,
  depth: { kind: 'value', description: 'How deep.', values: ['overview', 'detail'], keepUserStated: false },
  searchFocus: { kind: 'value', description: 'What the search is on.', writer: 'server' },
})
const messages = [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'In Acme we use Terraform 1.9 and deploy on Fridays.' }], createdAt: 1 }] as Message[]
const validate = new Ajv({ strict: true, allowUnionTypes: true }).compile(conversationStateSchema(sections))
const valid = (update: unknown) => validate(update) as boolean

describe('conversationStatePrompt', () => {
  it('names every field of an op and which ops fit value and list sections', () => {
    const prompt = conversationStatePrompt(sections)
    for (const field of ['op', 'section', 'id', 'text', 'reason', 'scope', 'confidence', 'attrs', 'evidence', 'messageId', 'quote', 'base', 'ops'])
      expect(prompt).toContain(`"${field}"`)
    for (const op of ['set', 'add', 'update', 'remove']) expect(prompt).toContain(`"op":"${op}"`)
    expect(prompt).toContain('- goal: What the user wants to achieve, in their terms. (value: set, remove; text up to 240 characters)')
    expect(prompt).toContain('- facts: ')
    expect(prompt).toMatch(/- facts: .*list of at most 25: add, update, remove; .*needs evidence with a quote/)
    expect(prompt).toMatch(/- depth: .*text only: overview, detail/)
    expect(prompt).toContain('read only, never write them):\n- searchFocus')
    expect(prompt).toMatch(/never all of it/)
    expect(prompt).toMatch(/never a copied message/)
  })

  it('leaves the JSON of an op out with opShape: false, keeping the rules derived from the sections', () => {
    const full = conversationStatePrompt(sections)
    const short = conversationStatePrompt(sections, { opShape: false })
    expect(short.length).toBeLessThan(full.length)
    expect(short).not.toContain('"op":')
    expect(short).not.toContain('"messageId"')
    expect(short).toMatch(/- goal: .*value: set, remove/)
    expect(short).toMatch(/- facts: .*list of at most 25: add, update, remove; .*needs evidence with a quote/)
    expect(short).toContain('read only, never write them):\n- searchFocus')
    expect(short).toMatch(/never all of it/)
    expect(short).toMatch(/"base"/)
    expect(short).toMatch(/remove needs a reason/)
    expect(conversationStatePrompt(sections, { opShape: true })).toBe(full)
  })
})

describe('conversationStateSchema', () => {
  it('accepts ops of the right shape, nulls for unused fields, and the state applies them', () => {
    expect(valid({ base: 3, ops: [] })).toBe(true)
    // base null: ops of one update that touch the same item would be stale against a revision.
    const update = {
      base: null,
      ops: [
        { op: 'set', section: 'topic', text: 'Acme infrastructure', scope: null, confidence: 'high', evidence: [{ messageId: 'm1', quote: null }] },
        { op: 'set', section: 'depth', text: 'overview', scope: null, confidence: null, evidence: null },
        { op: 'add', section: 'facts', id: null, text: 'Acme uses Terraform 1.9', scope: 'acme', confidence: null, evidence: [{ messageId: 'm1', quote: 'we use Terraform 1.9' }] },
        { op: 'add', section: 'decisions', id: 'deploy', text: 'Deploy on Fridays', scope: null, confidence: null, evidence: [{ messageId: 'm1', quote: null }] },
        { op: 'add', section: 'pending', id: 'p-ci', text: 'Check the CI', scope: 'acme', confidence: null, evidence: null },
        { op: 'update', section: 'pending', id: 'p-ci', text: 'Check the CI of Acme', confidence: null, evidence: null },
        { op: 'remove', section: 'pending', id: 'p-ci', reason: 'done', evidence: null },
        { op: 'remove', section: 'topic', reason: 'test', evidence: null },
      ],
    }
    expect(valid(update), JSON.stringify(validate.errors)).toBe(true)
    const { next, result } = applyUpdate(emptyState(), update, { sections, by: 'backend', maxChars: 4000, maxRemovals: 3, journal: 50, now: 1, messages })
    expect(result.rejected).toEqual([])
    expect(result.applied.find((c) => c.id === 'p-ci' && c.before && c.after)?.after).toMatchObject({ text: 'Check the CI of Acme', scope: 'acme', confidence: 'low' }) // null kept the scope
    expect(next.items.facts![0]).toMatchObject({ id: 'f1', scope: 'acme' })
  })

  it('rejects what a small model invents', () => {
    const ok = { scope: null, confidence: null, evidence: null }
    const wrong = [
      { type: 'set', target: 'topic', value: 'Acme' }, // its own field names
      { op: 'set', section: 'conversation.state', text: '{}', ...ok }, // not a section
      { op: 'set', section: 'facts', text: 'Acme uses Terraform', ...ok }, // set on a list
      { op: 'add', section: 'goal', id: null, text: 'Migrate', ...ok }, // add on a value
      { op: 'set', section: 'searchFocus', text: 'Terraform', ...ok }, // server-owned
      { op: 'set', section: 'depth', text: 'very deep', ...ok }, // outside values
      { op: 'set', section: 'topic', text: 'x'.repeat(161), ...ok }, // longer than maxChars
      { op: 'add', section: 'facts', id: null, text: 'Acme uses Terraform', ...ok, evidence: [{ messageId: 'm1', quote: null }] }, // quote required
      { op: 'add', section: 'decisions', id: null, text: 'Deploy on Fridays', ...ok }, // evidence required
      { op: 'update', section: 'pending', text: 'x', confidence: null, evidence: null }, // no id
      { op: 'remove', section: 'pending', id: 'p1', evidence: null }, // no reason
      { op: 'add', section: 'pending', id: null, text: 'x', ...ok, value: 'x' }, // unknown field
      { op: 'set', section: 'topic', text: 'Acme' }, // strict output: unused fields come as null, not missing
    ]
    for (const op of wrong) expect(valid({ base: null, ops: [op] }), JSON.stringify(op)).toBe(false)
    expect(valid({ conversation: { state: {} } })).toBe(false)
  })

  it('follows the strict subset and uses only keywords that grammar engines implement', () => {
    const schema = conversationStateSchema(sections)
    const allowed = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'anyOf', 'const', 'enum', '$defs', '$ref', 'description', 'minLength', 'maxLength', 'pattern', 'minItems', 'maxItems'])
    const used = new Set<string>()
    const objects: Array<Record<string, unknown>> = []
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk)
      if (!node || typeof node !== 'object') return
      if ((node as Record<string, unknown>).type === 'object') objects.push(node as Record<string, unknown>)
      for (const [key, value] of Object.entries(node)) {
        used.add(key)
        if (key === 'properties' || key === '$defs') Object.values(value as object).forEach(walk) // names, not keywords
        else if (key !== 'const' && key !== 'enum') walk(value)
      }
    }
    walk(schema)
    expect([...used].filter((key) => !allowed.has(key))).toEqual([])
    expect(schema.type).toBe('object') // the root: an object with properties, never a bare anyOf
    expect(Object.keys(schema.properties as object)).toEqual(['base', 'ops'])
    for (const object of objects) {
      expect(object.additionalProperties).toBe(false)
      expect(object.required).toEqual(Object.keys(object.properties as object))
    }
    const defs = schema.$defs as Record<string, unknown>
    for (const ref of JSON.stringify(schema).match(/"\$ref":"[^"]+"/g) ?? []) expect(JSON.stringify(defs[ref.slice(16, -1)])).not.toContain('$ref') // no recursion
  })

  it('leaves server sections out and works with no evidence rules', () => {
    const schema = conversationStateSchema(sections) as { properties: { ops: { items: { anyOf: Array<{ properties: { section: { const: string } } }> } } } }
    const names = new Set(schema.properties.ops.items.anyOf.map((v) => v.properties.section.const))
    expect([...names]).toEqual(['topic', 'goal', 'depth', 'entities', 'decisions', 'facts', 'pending'])
    expect(new Ajv({ strict: true, allowUnionTypes: true }).validateSchema(conversationStateSchema())).toBe(true)
  })
})
