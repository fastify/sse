'use strict'

const { test } = require('node:test')
const { strict: assert } = require('node:assert')
const Fastify = require('fastify')
const { request } = require('undici')
const fastifySSE = require('../index.js')
const { setTimeout: sleep } = require('node:timers/promises')

test('Last-Event-ID header parsing', async (t) => {
  const fastify = Fastify({ logger: false })

  t.after(async () => {
    await fastify.close()
  })

  await fastify.register(fastifySSE)

  fastify.get('/events', { sse: true }, async (request, reply) => {
    assert.strictEqual(reply.sse.lastEventId, '42')
    await reply.sse.send({ id: '43', data: 'next event' })
  })

  const response = await fastify.inject({
    method: 'GET',
    url: '/events',
    headers: {
      accept: 'text/event-stream',
      'last-event-id': '42'
    }
  })

  assert.strictEqual(response.statusCode, 200)
  const body = response.body
  assert.ok(body.includes('id: 43'))
  assert.ok(body.includes('data: "next event"'))
})

test('replay functionality', async (t) => {
  const fastify = Fastify({ logger: false })

  t.after(async () => {
    await fastify.close()
  })

  await fastify.register(fastifySSE)

  // Mock event store
  const eventStore = new Map([
    ['1', { id: '1', data: 'first' }],
    ['2', { id: '2', data: 'second' }],
    ['3', { id: '3', data: 'third' }]
  ])

  fastify.get('/events', { sse: true }, async (request, reply) => {
    // Handle replay if lastEventId is present
    await reply.sse.replay(async (lastEventId) => {
      const lastId = parseInt(lastEventId)
      for (const [id, event] of eventStore) {
        if (parseInt(id) > lastId) {
          await reply.sse.send(event)
        }
      }
    })

    // Send new event
    await reply.sse.send({ id: '4', data: 'latest' })
  })

  const response = await fastify.inject({
    method: 'GET',
    url: '/events',
    headers: {
      accept: 'text/event-stream',
      'last-event-id': '1'
    }
  })

  const body = response.body
  // Should replay events 2 and 3, then send event 4
  assert.ok(body.includes('id: 2'))
  assert.ok(body.includes('data: "second"'))
  assert.ok(body.includes('id: 3'))
  assert.ok(body.includes('data: "third"'))
  assert.ok(body.includes('id: 4'))
  assert.ok(body.includes('data: "latest"'))
})

test('connection state during handler execution', async (t) => {
  const fastify = Fastify({ logger: false })

  t.after(async () => {
    await fastify.close()
  })

  await fastify.register(fastifySSE)

  let connectionStateInHandler = false

  fastify.get('/events', { sse: true }, async (request, reply) => {
    // Check connection state during handler execution
    connectionStateInHandler = reply.sse.isConnected
    await reply.sse.send({ data: 'connected' })
  })

  const response = await fastify.inject({
    method: 'GET',
    url: '/events',
    headers: {
      accept: 'text/event-stream'
    }
  })

  assert.strictEqual(response.statusCode, 200)

  // Connection should have been active during handler execution
  assert.strictEqual(connectionStateInHandler, true)
})

test('SSE interface methods exist', async (t) => {
  const fastify = Fastify({ logger: false })

  t.after(async () => {
    await fastify.close()
  })

  await fastify.register(fastifySSE)

  let sseInterface

  fastify.get('/events', { sse: true }, async (request, reply) => {
    sseInterface = reply.sse

    // Test interface methods exist
    assert.strictEqual(typeof reply.sse.keepAlive, 'function')
    assert.strictEqual(typeof reply.sse.close, 'function')
    assert.strictEqual(typeof reply.sse.replay, 'function')
    assert.strictEqual(typeof reply.sse.onClose, 'function')
    assert.strictEqual(typeof reply.sse.isConnected, 'boolean')

    await reply.sse.send({ data: 'test' })
  })

  const response = await fastify.inject({
    method: 'GET',
    url: '/events',
    headers: {
      accept: 'text/event-stream'
    }
  })

  assert.strictEqual(response.statusCode, 200)
  assert.ok(sseInterface)
})

test('error handling in async iterator', async (t) => {
  const fastify = Fastify({ logger: false })

  t.after(async () => {
    await fastify.close()
  })

  await fastify.register(fastifySSE)

  fastify.get('/error-stream', { sse: true }, async (request, reply) => {
    async function * errorGenerator () {
      yield { id: '1', data: 'before error' }
      throw new Error('Stream error')
    }

    try {
      await reply.sse.send(errorGenerator())
    } catch (error) {
      await reply.sse.send({ data: 'error handled' })
    }
  })

  const response = await fastify.inject({
    method: 'GET',
    url: '/error-stream',
    headers: {
      accept: 'text/event-stream'
    }
  })

  const body = response.body
  assert.ok(body.includes('data: "before error"'))
  assert.ok(body.includes('data: "error handled"'))
})

async function buildApp (t, options = {}) {
  const app = Fastify({ logger: false })

  t.after(async () => {
    await app.close()
  })

  await app.register(fastifySSE, options)
  return app
}

test('handles replay without an event ID and rejects invalid sources', async (t) => {
  const app = await buildApp(t, { heartbeatInterval: 0 })
  let replayCalls = 0

  app.get('/events', { sse: true }, async (request, reply) => {
    await reply.sse.replay(async () => {
      replayCalls++
    })

    for (const source of [null, 42, {}]) {
      await assert.rejects(
        () => reply.sse.send(source),
        { name: 'TypeError', message: 'Invalid SSE source type' }
      )
    }

    await reply.sse.send({ data: 'valid' })
  })

  const response = await app.inject({
    url: '/events',
    headers: { accept: 'text/event-stream' }
  })

  assert.strictEqual(replayCalls, 0)
  assert.match(response.body, /data: "valid"/)
})

test('closed contexts reject writes and stop restarted heartbeats', async (t) => {
  const app = await buildApp(t, { heartbeatInterval: 0 })
  let context

  app.get('/events', { sse: true }, async (request, reply) => {
    context = reply.sse
    reply.sse.close()
    reply.sse.close()

    assert.throws(
      () => reply.sse.stream(),
      { message: 'SSE connection is closed' }
    )
    await assert.rejects(
      () => reply.sse.send({ data: 'late' }),
      { message: 'SSE connection is closed' }
    )
  })

  const response = await app.inject({
    url: '/events',
    headers: { accept: 'text/event-stream' }
  })

  assert.strictEqual(response.statusCode, 200)
  assert.strictEqual(context.isConnected, false)

  context.startHeartbeat(1)
  await sleep(20)
  assert.strictEqual(context.heartbeatTimer, null)
})

test('detects a connection closed synchronously by the serializer', async (t) => {
  let context
  const app = await buildApp(t, {
    heartbeatInterval: 0,
    serializer (data) {
      context.close()
      return JSON.stringify(data)
    }
  })

  app.get('/events', { sse: true }, async (request, reply) => {
    context = reply.sse
    await assert.rejects(
      () => reply.sse.send({ data: 'value' }),
      { message: 'SSE connection is closed' }
    )
  })

  const response = await app.inject({
    url: '/events',
    headers: { accept: 'text/event-stream' }
  })

  assert.strictEqual(response.statusCode, 200)
  assert.strictEqual(context.isConnected, false)
})

test('stops an async iterable when the connection closes', async (t) => {
  const app = await buildApp(t, { heartbeatInterval: 0 })

  app.get('/events', { sse: true }, async (request, reply) => {
    async function * events () {
      yield { data: 'first' }
      reply.sse.close()
      yield { data: 'second' }
    }

    await reply.sse.send(events())
  })

  const response = await app.inject({
    url: '/events',
    headers: { accept: 'text/event-stream' }
  })

  assert.match(response.body, /data: "first"/)
  assert.doesNotMatch(response.body, /second/)
})

test('emits heartbeats and clears the timer when closed', async (t) => {
  const app = await buildApp(t, { heartbeatInterval: 5 })
  let context

  app.get('/events', { sse: true }, async (request, reply) => {
    context = reply.sse
    reply.sse.sendHeaders()
    reply.sse.keepAlive()
    setTimeout(() => reply.sse.close(), 40)
  })

  const response = await app.inject({
    url: '/events',
    headers: { accept: 'text/event-stream' }
  })

  assert.match(response.body, /: heartbeat\n\n/)
  assert.strictEqual(context.heartbeatTimer, null)
})

test('logs close callback failures without preventing cleanup', async (t) => {
  const app = await buildApp(t, { heartbeatInterval: 0 })
  const consoleError = t.mock.method(console, 'error', () => {})
  let context

  app.get('/events', { sse: true }, async (request, reply) => {
    context = reply.sse
    reply.sse.onClose(() => {
      throw new Error('close callback failed')
    })
    await reply.sse.send({ data: 'value' })
  })

  await app.inject({
    url: '/events',
    headers: { accept: 'text/event-stream' }
  })

  assert.strictEqual(consoleError.mock.callCount(), 1)
  assert.strictEqual(context.closeCallbacks.length, 0)
})

test('cleans up when handlers fail with and without keepAlive', async (t) => {
  const app = await buildApp(t, { heartbeatInterval: 0 })
  let closedContext
  let keptContext

  app.get('/closed', { sse: true }, async (request, reply) => {
    closedContext = reply.sse
    throw new Error('closed handler failed')
  })

  app.get('/kept', { sse: true }, async (request, reply) => {
    keptContext = reply.sse
    reply.sse.keepAlive()
    throw new Error('kept handler failed')
  })

  const closedResponse = await app.inject({
    url: '/closed',
    headers: { accept: 'text/event-stream' }
  })
  const keptResponse = await app.inject({
    url: '/kept',
    headers: { accept: 'text/event-stream' }
  })

  assert.strictEqual(closedResponse.statusCode, 500)
  assert.match(closedResponse.body, /closed handler failed/)
  assert.strictEqual(closedContext.isConnected, false)
  assert.strictEqual(keptResponse.statusCode, 500)
  assert.match(keptResponse.body, /kept handler failed/)
  assert.strictEqual(keptContext.isConnected, false)
})

test('closeOnShutdown defaults to false and leaves keepAlive connections open on close', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0 })

  let context
  let onCloseCalled = false
  let readyResolve
  const ready = new Promise((resolve) => { readyResolve = resolve })

  app.get('/events', { sse: 'only' }, async (_request, reply) => {
    context = reply.sse
    reply.sse.keepAlive()
    reply.sse.onClose(() => {
      onCloseCalled = true
    })
    await reply.sse.send({ data: 'connected' })
    readyResolve()
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address()

  const controller = new AbortController()
  const responsePromise = fetch(`http://127.0.0.1:${port}/events`, {
    signal: controller.signal
  })
  await ready
  const response = await responsePromise
  assert.strictEqual(response.status, 200)

  const closePromise = app.close()
  const raceResult = await Promise.race([
    closePromise.then(() => 'closed'),
    sleep(50).then(() => 'pending')
  ])

  assert.strictEqual(raceResult, 'pending')
  assert.strictEqual(onCloseCalled, false)
  assert.strictEqual(context.isConnected, true)

  context.close()
  controller.abort()
  await closePromise
})

test('closeOnShutdown closes multiple keepAlive SSE contexts on fastify.close()', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })

  const contexts = []
  let closedCallbacks = 0

  app.get('/events', { sse: 'only' }, async (_request, reply) => {
    contexts.push(reply.sse)
    reply.sse.keepAlive()
    reply.sse.onClose(() => {
      closedCallbacks++
    })
    await reply.sse.send({ data: 'connected' })
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address()

  const res1 = await fetch(`http://127.0.0.1:${port}/events`)
  const res2 = await fetch(`http://127.0.0.1:${port}/events`)
  assert.strictEqual(res1.status, 200)
  assert.strictEqual(res2.status, 200)
  assert.strictEqual(contexts.length, 2)

  await app.close()

  assert.strictEqual(closedCallbacks, 2)
  assert.strictEqual(contexts[0].isConnected, false)
  assert.strictEqual(contexts[1].isConnected, false)

  await res1.text()
  await res2.text()
})

test('closeOnShutdown terminates active async generator SSE producers on fastify.close()', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })

  let generatorCleanedUp = false
  let firstChunkSent
  let handlerSettled
  const ready = new Promise((resolve) => { firstChunkSent = resolve })
  const settled = new Promise((resolve) => { handlerSettled = resolve })

  app.get('/stream', { sse: 'only' }, async (_request, reply) => {
    const ac = new AbortController()
    reply.sse.onClose(() => {
      ac.abort()
    })

    async function * events () {
      try {
        yield { data: 'first' }
        firstChunkSent()
        while (!ac.signal.aborted) {
          await sleep(10000, undefined, { signal: ac.signal })
        }
      } catch (err) {
        if (err.name !== 'AbortError') throw err
      } finally {
        generatorCleanedUp = true
      }
    }

    try {
      await reply.sse.send(events())
    } finally {
      handlerSettled()
    }
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address()

  const res = await fetch(`http://127.0.0.1:${port}/stream`)
  await ready
  assert.strictEqual(res.status, 200)

  await app.close()
  await settled

  assert.strictEqual(generatorCleanedUp, true)
  const body = await res.text()
  assert.match(body, /data: "first"/)
})

test('closeOnShutdown handles naturally completed and already-closed contexts safely', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })

  let naturalContext
  let manualContext

  app.get('/natural', { sse: 'only' }, async (_request, reply) => {
    naturalContext = reply.sse
    await reply.sse.send({ data: 'done' })
  })

  app.get('/manual-close', { sse: 'only' }, async (_request, reply) => {
    manualContext = reply.sse
    reply.sse.keepAlive()
    await reply.sse.send({ data: 'bye' })
    reply.sse.close()
  })

  const res1 = await app.inject({ url: '/natural' })
  const res2 = await app.inject({ url: '/manual-close' })

  assert.strictEqual(res1.statusCode, 200)
  assert.strictEqual(res2.statusCode, 200)
  assert.strictEqual(naturalContext.isConnected, false)
  assert.strictEqual(manualContext.isConnected, false)

  await app.close()
})

test('keepAlive keeps connection open and sends headers without an initial write', async (t) => {
  const app = await buildApp(t, { heartbeatInterval: 0 })
  let delayedError = null

  app.get('/deferred', { sse: 'only' }, async (request, reply) => {
    reply.header('X-Deferred-SSE', 'true')
    reply.sse.keepAlive()

    setTimeout(async () => {
      try {
        await reply.sse.send({ id: '1', data: 'later' })
        reply.sse.close()
      } catch (err) {
        delayedError = err
      }
    }, 20)
  })

  const response = await app.inject({
    url: '/deferred',
    headers: { accept: 'text/event-stream' }
  })

  assert.strictEqual(delayedError, null)
  assert.strictEqual(response.statusCode, 200)
  assert.strictEqual(response.headers['content-type'], 'text/event-stream')
  assert.strictEqual(response.headers['x-deferred-sse'], 'true')
  assert.ok(response.body.includes('id: 1'))
  assert.ok(response.body.includes('data: "later"'))
})

test('keepAlive starts heartbeats without manual sendHeaders', async (t) => {
  const app = await buildApp(t, { heartbeatInterval: 5 })
  let context

  app.get('/heartbeat-only', { sse: 'manual' }, async (request, reply) => {
    context = reply.sse
    reply.sse.keepAlive()
    setTimeout(() => reply.sse.close(), 40)
  })

  const response = await app.inject({
    url: '/heartbeat-only'
  })

  assert.strictEqual(response.statusCode, 200)
  assert.strictEqual(response.headers['content-type'], 'text/event-stream')
  assert.match(response.body, /: heartbeat\n\n/)
  assert.strictEqual(context.heartbeatTimer, null)
})

test('keepAlive survives Fastify handlerTimeout after handler completes', async (t) => {
  const app = Fastify({ logger: false, handlerTimeout: 50 })
  t.after(async () => {
    await app.close()
  })
  await app.register(fastifySSE, { heartbeatInterval: 0 })

  app.get('/timed', { sse: 'only' }, async (request, reply) => {
    reply.sse.keepAlive()
    await reply.sse.send({ data: 'initial' })

    setTimeout(async () => {
      if (reply.sse.isConnected) {
        await reply.sse.send({ data: 'after-handler-timeout' })
      }
      reply.sse.close()
    }, 100)
  })

  await app.listen({ port: 0 })
  const baseUrl = `http://localhost:${app.server.address().port}`

  const res = await request(`${baseUrl}/timed`, {
    headers: { accept: 'text/event-stream' }
  })

  assert.strictEqual(res.statusCode, 200)
  const body = await res.body.text()
  assert.ok(body.includes('data: "initial"'))
  assert.ok(body.includes('data: "after-handler-timeout"'))
})

test('keepAlive does not commit headers if already closed before handler resolves', async (t) => {
  const app = await buildApp(t, { heartbeatInterval: 0 })
  let context

  app.get('/closed-before-return', { sse: 'only' }, async (request, reply) => {
    context = reply.sse
    reply.sse.keepAlive()
    reply.sse.close()
  })

  const response = await app.inject({
    url: '/closed-before-return',
    headers: { accept: 'text/event-stream' }
  })

  assert.strictEqual(response.statusCode, 200)
  assert.strictEqual(context.isConnected, false)
  assert.notStrictEqual(response.headers['content-type'], 'text/event-stream')
})

test('keepAlive keeps request.signal aborting on client disconnect', async (t) => {
  const app = Fastify({ logger: false })
  t.after(async () => {
    await app.close()
  })
  await app.register(fastifySSE, { heartbeatInterval: 0 })

  let signal
  app.get('/subscribe', { sse: 'only' }, async (request, reply) => {
    signal = request.signal
    reply.sse.keepAlive()
    await reply.sse.send({ data: 'subscribed' })
  })

  await app.listen({ port: 0 })
  const controller = new AbortController()
  const res = await request(`http://localhost:${app.server.address().port}/subscribe`, {
    headers: { accept: 'text/event-stream' },
    signal: controller.signal
  })
  assert.strictEqual(res.statusCode, 200)
  controller.abort()
  await sleep(50)

  assert.strictEqual(signal.aborted, true)
})

test('keepAlive ignores return value from handler after headers committed', async (t) => {
  const app = await buildApp(t, { heartbeatInterval: 0 })

  app.get('/return-value', { sse: 'only' }, async (request, reply) => {
    reply.sse.keepAlive()
    await reply.sse.send({ data: 'message' })
    setTimeout(() => reply.sse.close(), 20)
    return { shouldBeIgnored: true }
  })

  const response = await app.inject({
    url: '/return-value',
    headers: { accept: 'text/event-stream' }
  })

  assert.strictEqual(response.statusCode, 200)
  assert.strictEqual(response.headers['content-type'], 'text/event-stream')
  assert.ok(response.body.includes('data: "message"'))
})
