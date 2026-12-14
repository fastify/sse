'use strict'

const { test } = require('node:test')
const { strict: assert } = require('node:assert')
const Fastify = require('fastify')
const fastifySSE = require('../index.js')

test('closes the connection after maxDuration, sending the last message first', async (t) => {
  const fastify = Fastify({ logger: false })
  t.after(() => fastify.close())
  await fastify.register(fastifySSE, {
    heartbeatInterval: 0,
    maxDuration: 100,
    maxDurationMessage: { event: 'reconnect', data: { reason: 'max-duration' } }
  })
  fastify.get('/events', { sse: 'only' }, async (request, reply) => {
    reply.sse.keepAlive()
    await reply.sse.send({ data: 'hello' })
  })

  const started = Date.now()
  const response = await fastify.inject({ method: 'GET', url: '/events' })

  assert.ok(Date.now() - started >= 100)
  assert.ok(response.body.indexOf('data: "hello"') < response.body.indexOf('event: reconnect'))
  assert.ok(response.body.includes('data: {"reason":"max-duration"}'))
})

test('a route can turn maxDuration off', async (t) => {
  const fastify = Fastify({ logger: false })
  t.after(() => fastify.close())
  await fastify.register(fastifySSE, { heartbeatInterval: 0, maxDuration: 50 })
  let stillOpenAfterMaxDuration
  fastify.get('/events', { sse: { kind: 'only', maxDuration: 0 } }, async (request, reply) => {
    await reply.sse.send({ data: 'hello' })
    await new Promise(resolve => setTimeout(resolve, 150))
    stillOpenAfterMaxDuration = reply.sse.isConnected
  })

  await fastify.inject({ method: 'GET', url: '/events' })

  assert.strictEqual(stillOpenAfterMaxDuration, true)
})

test('a connection closed before maxDuration ends without the last message', async (t) => {
  const fastify = Fastify({ logger: false })
  t.after(() => fastify.close())
  await fastify.register(fastifySSE, {
    heartbeatInterval: 0,
    maxDuration: 10000,
    maxDurationMessage: { event: 'reconnect', data: {} }
  })
  fastify.get('/events', { sse: 'only' }, async (request, reply) => {
    reply.sse.keepAlive()
    await reply.sse.send({ data: 'hello' })
    reply.sse.close()
  })

  const started = Date.now()
  const response = await fastify.inject({ method: 'GET', url: '/events' })

  assert.ok(Date.now() - started < 10000)
  assert.ok(response.body.includes('data: "hello"'))
  assert.ok(!response.body.includes('event: reconnect'))
})

test('does not start the timer for a response that is never committed as SSE', async (t) => {
  const fastify = Fastify({ logger: false })
  t.after(() => fastify.close())
  await fastify.register(fastifySSE, { heartbeatInterval: 0, maxDuration: 10 })
  fastify.get('/events', { sse: 'manual' }, async () => ({ ok: true }))

  const response = await fastify.inject({ method: 'GET', url: '/events' })

  assert.deepStrictEqual(response.json(), { ok: true })
})
