import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import { apply, Config } from '@deepseek-ai/dsh-llm-pi-ai'
import { apply as installPlugin, routeFor } from '../lib/index.js'

function row(id, effort, selected = effort[0]) {
  return {
    id, name: 'Example ' + id, limit: { context: 16384, output: 512 }, modalities: { input: ['text'] },
    capabilities: { reasoning: { supported: effort.length > 0, effort, default_effort: selected ?? null } },
  }
}

// РИСК: используем реальный адаптер и HTTP-транспорт. Вместо DSH подставлен
// контекст регистрации, вместо поставщика отвечает локальный приёмник.
async function fixture(t, rows) {
  const calls = []
  const identities = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const { model, reasoning_effort } = JSON.parse(raw)
    identities.push({ model, agents: req.headersDistinct['user-agent'], sessions: req.headersDistinct['x-tokenplan-session-id'] })
    calls.push({ method: req.method, path: req.url, model, effort: reasoning_effort })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({
      id: 'test', object: 'chat.completion.chunk', model,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    }) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server, 'listening')
  const cfg = {
    apiKeyEnv: 'FIXTURE_KEY', displayName: 'Tokenplan',
    baseURL: 'http://127.0.0.1:' + server.address().port + '/v1',
  }
  const events = new Context()
  t.after(() => events.fiber.dispose())
  installPlugin(events, cfg)
  let adapter
  const ctx = {
    inject() {}, fiber: {}, on() {}, logger: console,
    get: key => key === 'credentials' ? { resolve: async () => ({ value: 'local-fixture' }) } : undefined,
    waterfall: (...args) => events.waterfall(...args),
    llm: {
      registerConfigurableProviders() {},
      registerModelDiscovery() {},
      registerAdapter(_routes, value) { adapter = value; return { replace() {} } },
    },
  }
  // One profile with every model. Registering a route per row would hide
  // llm-pi-ai's provider-wide default and would miss mixed-profile bugs.
  apply(ctx, Config({ providers: { tokenplan: routeFor(rows, cfg) } }))
  async function send(model, level, sessionId = 'session-fixture') {
    const options = {
      provider: 'tokenplan', model, ...(level === undefined ? {} : { reasoningEffort: level }),
      ...(sessionId === null ? {} : { sessionId }),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'OK' }] }],
      maxTokens: 40, signal: AbortSignal.timeout(8000),
    }
    for await (const _chunk of adapter.stream(options)) { /* drain the stream */ }
  }
  async function expectPost(model, level, wire) {
    const before = calls.length
    await send(model, level)
    assert.equal(calls.length, before + 1)
    assert.deepEqual(calls.at(-1), { method: 'POST', path: '/v1/chat/completions', model, effort: wire })
    assert.deepEqual(identities.at(-1).agents, [attributionHeaders()['user-agent']])
    assert.equal(identities.at(-1).sessions?.length, 1)
  }
  async function expectChoices(id, levels, selected) {
    const info = await adapter.resolveModel('tokenplan', id)
    assert.deepEqual(info.reasoning?.efforts.map(e => e.id) ?? [], levels)
    assert.equal(info.reasoning?.defaultEffort, selected)
    assert.equal(info.context.contextWindow, 16384)
    assert.equal(info.defaultMaxTokens, 512)
  }
  return { expectPost, expectChoices, send, calls, identities }
}

test('real DSH requests keep one authentic User-Agent and isolate concurrent sessions', async t => {
  const { send, identities, calls } = await fixture(t, [row('parent', ['low']), row('child', ['high'])])
  const uuid = '4c4a4b11-533e-4941-b4d9-6721bbcf8276'
  await send('parent', 'low', uuid)
  await Promise.all([send('parent', 'low', 'session-41'), send('child', 'high', 'session-42')])
  await send('child', 'high', 'session-41')
  assert.equal(identities.length, 4)
  const expectedAgent = attributionHeaders()['user-agent']
  assert.match(expectedAgent, /^deepseek-harness\/[0-9A-Za-z._+~-]+( [ -~]+)?$/)
  for (const { agents, sessions } of identities) {
    assert.deepEqual(agents, [expectedAgent])
    assert.equal(sessions?.length, 1)
  }
  assert.deepEqual(identities[0].sessions, [uuid])
  const concurrent = identities.slice(1, 3)
  const parent = concurrent.find(i => i.model === 'parent').sessions[0]
  const child = concurrent.find(i => i.model === 'child').sessions[0]
  for (const id of [parent, child]) assert.match(id, /^[\da-f]{8}-(?:[\da-f]{4}-)8[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/)
  assert.notEqual(parent, child)
  assert.equal(identities.at(-1).sessions[0], parent)
  for (const bad of [null, '', '00000000-0000-0000-0000-000000000000']) {
    await assert.rejects(send('parent', 'low', bad), { code: 'REQUEST_HEADERS' })
  }
  assert.equal(calls.length, 4)
})

test('the header contributor is scoped to the configured provider and endpoint', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const baseURL = 'http://127.0.0.1:1/v1'
  installPlugin(ctx, { providerId: 'private-route', baseURL })
  function resolve(provider, url) {
    const headers = new Headers({ 'user-agent': 'original/1.0', 'x-extra': 'keep' })
    return ctx.waterfall('llm-pi-ai/request-headers', { provider, baseURL: url, sessionId: 'session-41' }, headers, () => headers)
  }
  for (const [provider, url] of [['tokenplan', baseURL], ['other', baseURL], ['private-route', baseURL + '/different']]) {
    assert.deepEqual(Object.fromEntries(resolve(provider, url)), { 'user-agent': 'original/1.0', 'x-extra': 'keep' })
  }
  const ours = resolve('private-route', baseURL + '/')
  assert.equal(ours.get('user-agent'), 'original/1.0')
  assert.equal(ours.get('x-extra'), 'keep')
  assert.ok(ours.has('x-tokenplan-session-id'))
})

test('mixed profile lets the gateway apply each default and sends every offered effort', async t => {
  const rows = [
    row('first', ['low', 'high', 'max'], 'high'),
    row('second', ['minimal', 'medium']),
    row('plain', []),
    { id: 'bare' },
    { ...row('voice', []), modalities: { input: ['audio'] } },
  ]
  const { expectChoices, expectPost } = await fixture(t, rows)
  for (const [id, levels] of [['first', ['low', 'high', 'max']], ['second', ['minimal', 'medium']], ['plain', []]]) {
    await expectChoices(id, levels, undefined)
    await expectPost(id, undefined, undefined)
    for (const level of levels) await expectPost(id, level, level)
  }
})

test('mixed defaults never turn a missing choice into an explicit none on a high-default model', async t => {
  const { expectChoices, expectPost, send, calls } = await fixture(t, [
    row('deep', ['none', 'low', 'high'], 'high'), row('fast', ['none', 'medium'], 'none'),
  ])
  await expectPost('deep', undefined, undefined)
  await expectChoices('deep', ['low', 'high'], undefined)
  const before = calls.length
  await assert.rejects(send('deep', 'off'), { code: 'UNSUPPORTED_REASONING_EFFORT' })
  assert.equal(calls.length, before, 'a stale off choice must not become a paid request')
  await expectPost('deep', 'low', 'low')
  await expectPost('deep', 'high', 'high')
  await expectChoices('fast', ['off', 'medium'], undefined)
  await expectPost('fast', undefined, 'none')
  await expectPost('fast', 'off', 'none')
  await expectPost('fast', 'medium', 'medium')
})

test('shared default keeps an explicit off separate from an omitted choice', async t => {
  const { expectChoices, expectPost } = await fixture(t, [
    row('deep', ['none', 'low', 'high'], 'high'), row('other', ['high', 'max'], 'high'),
  ])
  await expectChoices('deep', ['off', 'low', 'high'], 'high')
  await expectChoices('other', ['high', 'max'], 'high')
  await expectPost('deep', undefined, 'high')
  await expectPost('deep', 'off', 'none')
  await expectPost('deep', 'low', 'low')
  await expectPost('other', undefined, 'high')
  await expectPost('other', 'max', 'max')
})
