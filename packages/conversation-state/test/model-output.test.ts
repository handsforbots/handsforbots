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
  it('accepts ops of the right shape, and the state applies them', () => {
    expect(valid({ base: 3, ops: [] })).toBe(true)
    // No base: ops of one update that touch the same item would be stale against it.
    const update = {
      ops: [
        { op: 'set', section: 'topic', text: 'Acme infrastructure', confidence: 'high', evidence: [{ messageId: 'm1' }] },
        { op: 'set', section: 'depth', text: 'overview' },
        { op: 'add', section: 'facts', text: 'Acme uses Terraform 1.9', scope: 'acme', attrs: { version: '1.9' }, evidence: [{ messageId: 'm1', quote: 'we use Terraform 1.9' }] },
        { op: 'add', section: 'decisions', id: 'deploy', text: 'Deploy on Fridays', evidence: [{ messageId: 'm1' }] },
        { op: 'add', section: 'pending', id: 'p-ci', text: 'Check the CI' },
        { op: 'update', section: 'pending', id: 'p-ci', text: 'Check the CI of Acme', scope: null, attrs: { day: null } },
        { op: 'remove', section: 'pending', id: 'p-ci', reason: 'done' },
        { op: 'remove', section: 'topic', reason: 'test' },
      ],
    }
    expect(valid(update), JSON.stringify(validate.errors)).toBe(true)
    const { result } = applyUpdate(emptyState(), update, { sections, by: 'backend', maxChars: 4000, maxRemovals: 3, journal: 50, now: 1, messages })
    expect(result.rejected).toEqual([])
  })

  it('rejects what a small model invents', () => {
    const wrong = [
      { type: 'set', target: 'topic', value: 'Acme' }, // its own field names
      { op: 'set', section: 'conversation.state', text: '{}' }, // not a section
      { op: 'set', section: 'facts', text: 'Acme uses Terraform' }, // set on a list
      { op: 'add', section: 'goal', text: 'Migrate' }, // add on a value
      { op: 'set', section: 'searchFocus', text: 'Terraform' }, // server-owned
      { op: 'set', section: 'depth', text: 'very deep' }, // outside values
      { op: 'set', section: 'topic', text: 'x'.repeat(161) }, // longer than maxChars
      { op: 'add', section: 'facts', text: 'Acme uses Terraform', evidence: [{ messageId: 'm1' }] }, // quote required
      { op: 'add', section: 'decisions', text: 'Deploy on Fridays' }, // evidence required
      { op: 'update', section: 'pending', text: 'x' }, // no id
      { op: 'remove', section: 'pending', id: 'p1' }, // no reason
      { op: 'add', section: 'pending', text: 'x', value: 'x' }, // unknown field
    ]
    for (const op of wrong) expect(valid({ ops: [op] }), JSON.stringify(op)).toBe(false)
    expect(valid({ conversation: { state: {} } })).toBe(false)
  })

  it('uses only keywords that common grammar engines implement', () => {
    const allowed = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'anyOf', 'const', 'enum', '$defs', '$ref', 'description', 'minLength', 'maxLength', 'pattern', 'minItems', 'maxItems', 'minimum'])
    const used = new Set<string>()
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk)
      if (!node || typeof node !== 'object') return
      for (const [key, value] of Object.entries(node)) {
        used.add(key)
        if (key === 'properties' || key === '$defs') Object.values(value as object).forEach(walk) // names, not keywords
        else if (key !== 'const' && key !== 'enum') walk(value)
      }
    }
    walk(conversationStateSchema(sections))
    expect([...used].filter((key) => !allowed.has(key))).toEqual([])
    const refs = JSON.stringify(conversationStateSchema(sections)).match(/"\$ref":"[^"]+"/g) ?? []
    const defs = conversationStateSchema(sections).$defs as Record<string, unknown>
    for (const ref of refs) expect(JSON.stringify(defs[ref.slice(16, -1)])).not.toContain('$ref') // no recursion
  })

  it('leaves server sections out and works with no evidence rules', () => {
    const schema = conversationStateSchema(sections) as { properties: { ops: { items: { anyOf: Array<{ properties: { section: { const: string } } }> } } } }
    const names = new Set(schema.properties.ops.items.anyOf.map((v) => v.properties.section.const))
    expect([...names]).toEqual(['topic', 'goal', 'depth', 'entities', 'decisions', 'facts', 'pending'])
    expect(new Ajv({ strict: true, allowUnionTypes: true }).validateSchema(conversationStateSchema())).toBe(true)
  })
})
