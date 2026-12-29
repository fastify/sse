'use strict'

const { test } = require('node:test')
const { strict: assert } = require('node:assert')
const { connect } = require('node:http2')
const { once } = require('node:events')
const { Readable, Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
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

test('SSE signal is stable and aborts on explicit close', async (t) => {
  const app = await buildApp(t, { heartbeatInterval: 0 })
  let aborts = 0
  const events = []
  let signal

  app.get('/events', { sse: 'only' }, async (request, reply) => {
    signal = reply.sse.signal
    assert.ok(signal instanceof AbortSignal)
    assert.strictEqual(reply.sse.signal, signal)
    assert.strictEqual(signal.aborted, false)
    signal.addEventListener('abort', () => {
      aborts++
      events.push('abort')
    })
    reply.sse.onClose(() => { events.push('close') })

    reply.sse.close()
    reply.sse.close()
    assert.strictEqual(signal.aborted, true)
    assert.strictEqual(reply.sse.signal, signal)
  })

  const response = await app.inject('/events')
  assert.strictEqual(response.statusCode, 200)
  assert.strictEqual(aborts, 1)
  assert.deepStrictEqual(events, ['abort', 'close'])
})

test('SSE signal is aborted when first accessed after closure', async (t) => {
  const app = await buildApp(t, { heartbeatInterval: 0 })
  let context

  app.get('/events', { sse: 'only' }, async (request, reply) => {
    context = reply.sse
    await context.send({ data: 'event' })
  })

  const response = await app.inject('/events')
  assert.strictEqual(response.statusCode, 200)
  assert.strictEqual(context.isConnected, false)
  assert.strictEqual(context.signal.aborted, true)
  assert.strictEqual(context.signal, context.signal)
})

test('SSE signal aborts when the handler finishes', async (t) => {
  const app = await buildApp(t, { heartbeatInterval: 0 })
  let signal

  app.get('/events', { sse: 'only' }, async (request, reply) => {
    signal = reply.sse.signal
    await reply.sse.send({ data: 'event' })
    assert.strictEqual(signal.aborted, false)
  })

  const response = await app.inject('/events')
  assert.strictEqual(response.statusCode, 200)
  assert.strictEqual(signal.aborted, true)
})

test('SSE signal remains active while the context is kept alive', async (t) => {
  const app = await buildApp(t, { heartbeatInterval: 0 })
  let signal
  let abortedBeforeClose

  app.get('/events', { sse: 'only' }, async (request, reply) => {
    signal = reply.sse.signal
    reply.sse.keepAlive()
    await reply.sse.send({ data: 'event' })
    setImmediate(() => {
      abortedBeforeClose = signal.aborted
      reply.sse.close()
    })
  })

  const response = await app.inject('/events')
  assert.strictEqual(response.statusCode, 200)
  assert.strictEqual(abortedBeforeClose, false)
  assert.strictEqual(signal.aborted, true)
})

test('SSE signal is aborted on raw response closure', async (t) => {
  const app = await buildApp(t, { heartbeatInterval: 0 })
  let signal
  let closeCalls = 0

  app.get('/events', { sse: 'manual' }, async (request, reply) => {
    signal = reply.sse.signal
    reply.sse.keepAlive()
    reply.sse.onClose(() => { closeCalls++ })
    await reply.sse.send({ data: 'event' })
    setImmediate(() => reply.raw.end())
  })

  const response = await app.inject('/events')
  assert.strictEqual(response.statusCode, 200)
  assert.strictEqual(signal.aborted, true)
  assert.strictEqual(closeCalls, 1)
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

async function raceClose (closePromise, ms = 500) {
  let timer
  try {
    return await Promise.race([
      closePromise.then(() => 'closed'),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('hung'), ms)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

test('closeOnShutdown closes active SSE context before first event is sent', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })

  let context
  let onCloseCalled = false
  let handlerEntered
  const entered = new Promise((resolve) => { handlerEntered = resolve })
  let releaseHandler
  const holdHandler = new Promise((resolve) => { releaseHandler = resolve })
  const ac = new AbortController()

  t.after(async () => {
    releaseHandler()
    ac.abort()
    await app.close()
  })

  app.get('/events', { sse: 'only' }, async (_request, reply) => {
    context = reply.sse
    reply.sse.onClose(() => {
      onCloseCalled = true
    })
    handlerEntered()
    await holdHandler
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address()

  const responsePromise = fetch(`http://127.0.0.1:${port}/events`, { signal: ac.signal })
  await entered

  const closePromise = app.close()
  const result = await raceClose(closePromise)
  assert.strictEqual(result, 'closed')

  releaseHandler()
  const response = await responsePromise
  await response.text()

  assert.strictEqual(response.status, 200)
  assert.strictEqual(response.headers.get('content-type'), 'text/event-stream')
  assert.strictEqual(onCloseCalled, true)
  assert.strictEqual(context.isConnected, false)
})

test('closeOnShutdown closes SSE context created after preClose in async preHandler', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })

  let preCloseRan
  const afterPreClose = new Promise((resolve) => { preCloseRan = resolve })
  app.addHook('preClose', (done) => {
    preCloseRan()
    done()
  })

  let preHandlerEntered
  const inPreHandler = new Promise((resolve) => { preHandlerEntered = resolve })
  let releasePreHandler
  const holdPreHandler = new Promise((resolve) => { releasePreHandler = resolve })
  let handlerInvoked = false
  let context
  const ac = new AbortController()

  t.after(async () => {
    releasePreHandler()
    if (context) context.close()
    ac.abort()
    await app.close()
  })

  app.addHook('preHandler', async () => {
    preHandlerEntered()
    await holdPreHandler
  })

  app.get('/events', { sse: 'only' }, async (_request, reply) => {
    handlerInvoked = true
    context = reply.sse
    reply.sse.keepAlive()
    await reply.sse.send({ data: 'late-context' })
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address()

  const responsePromise = fetch(`http://127.0.0.1:${port}/events`, { signal: ac.signal })
  await inPreHandler

  const closePromise = app.close()
  await afterPreClose
  releasePreHandler()

  const result = await raceClose(closePromise)
  assert.strictEqual(result, 'closed')

  const response = await responsePromise
  await response.text()

  assert.strictEqual(response.status, 200)
  assert.strictEqual(response.headers.get('content-type'), 'text/event-stream')
  assert.strictEqual(handlerInvoked, false)
  assert.strictEqual(context, undefined)
})

test('closeOnShutdown skips already-disconnected requests before and during shutdown', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })

  let preCloseRan
  const afterPreClose = new Promise((resolve) => { preCloseRan = resolve })
  app.addHook('preClose', (done) => {
    preCloseRan()
    done()
  })

  let step = 0
  let firstInPreHandler
  const firstEntered = new Promise((resolve) => { firstInPreHandler = resolve })
  let releaseFirst
  const firstHold = new Promise((resolve) => { releaseFirst = resolve })
  let firstClosed

  let secondInPreHandler
  const secondEntered = new Promise((resolve) => { secondInPreHandler = resolve })
  let releaseSecond
  const secondHold = new Promise((resolve) => { releaseSecond = resolve })
  let secondClosed

  let firstContext
  let secondContext
  let firstHandlerDone
  const firstFinished = new Promise((resolve) => { firstHandlerDone = resolve })

  t.after(async () => {
    releaseFirst()
    releaseSecond()
    await app.close()
  })

  app.addHook('preHandler', async (_request, reply) => {
    step++
    if (step === 1) {
      firstClosed = new Promise((resolve) => reply.raw.once('close', resolve))
      firstInPreHandler()
      await firstHold
    } else {
      secondClosed = new Promise((resolve) => reply.raw.once('close', resolve))
      secondInPreHandler()
      await secondHold
    }
  })

  app.get('/events', { sse: 'only' }, async (_request, reply) => {
    if (firstContext === undefined) {
      firstContext = reply.sse
      firstHandlerDone()
    } else {
      secondContext = reply.sse
    }
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address()

  const ac1 = new AbortController()
  const req1 = fetch(`http://127.0.0.1:${port}/events`, { signal: ac1.signal }).catch(() => null)
  await firstEntered
  ac1.abort()
  await req1
  await firstClosed
  releaseFirst()
  await firstFinished

  const ac2 = new AbortController()
  const req2 = fetch(`http://127.0.0.1:${port}/events`, { signal: ac2.signal }).catch(() => null)
  await secondEntered
  ac2.abort()
  await req2
  await secondClosed

  const closePromise = app.close()
  await afterPreClose
  releaseSecond()
  assert.strictEqual(await raceClose(closePromise), 'closed')

  assert.strictEqual(firstContext.isConnected, false)
  assert.strictEqual(secondContext, undefined)
})

test('closeOnShutdown shuts down active send(readable) SSE streams cleanly', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })
  t.after(() => app.close())

  let streamDestroyed = false
  let firstChunkSent
  const ready = new Promise((resolve) => { firstChunkSent = resolve })

  app.get('/readable', { sse: 'only' }, async (_request, reply) => {
    let sent = false
    const readable = new Readable({
      objectMode: true,
      read () {
        if (!sent) {
          sent = true
          this.push({ data: 'from-readable' })
          firstChunkSent()
        }
      },
      destroy (_err, cb) {
        streamDestroyed = true
        cb()
      }
    })

    reply.sse.onClose(() => {
      readable.destroy()
    })

    await reply.sse.send(readable)
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address()

  const response = await fetch(`http://127.0.0.1:${port}/readable`)
  await ready
  assert.strictEqual(response.status, 200)

  assert.strictEqual(await raceClose(app.close()), 'closed')
  const body = await response.text()

  assert.strictEqual(streamDestroyed, true)
  assert.match(body, /data: "from-readable"/)
})

test('closeOnShutdown shuts down active reply.sse.stream() pipelines cleanly', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })
  t.after(() => app.close())

  let sourceDestroyed = false
  let firstChunkSent
  const ready = new Promise((resolve) => { firstChunkSent = resolve })

  app.get('/pipeline', { sse: 'only' }, async (_request, reply) => {
    let sent = false
    const source = new Readable({
      objectMode: true,
      read () {
        if (!sent) {
          sent = true
          this.push({ data: 'from-pipeline' })
          firstChunkSent()
        }
      },
      destroy (_err, cb) {
        sourceDestroyed = true
        cb()
      }
    })

    const sseStream = reply.sse.stream()
    reply.sse.onClose(() => {
      source.destroy()
      sseStream.destroy()
    })

    await pipeline(
      source,
      new Transform({
        objectMode: true,
        transform (chunk, _enc, cb) {
          cb(null, chunk)
        }
      }),
      sseStream,
      reply.raw,
      { end: false }
    ).catch(() => {})
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address()

  const response = await fetch(`http://127.0.0.1:${port}/pipeline`)
  await ready
  assert.strictEqual(response.status, 200)

  assert.strictEqual(await raceClose(app.close()), 'closed')
  const body = await response.text()

  assert.strictEqual(sourceDestroyed, true)
  assert.match(body, /data: "from-pipeline"/)
})

test('closeOnShutdown closes HTTP/2 SSE contexts without sending Connection header', async (t) => {
  const app = Fastify({ logger: false, http2: true })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })

  let handlerEntered
  const entered = new Promise((resolve) => { handlerEntered = resolve })
  let releaseHandler
  const holdHandler = new Promise((resolve) => { releaseHandler = resolve })
  let client = null
  let stream = null

  t.after(async () => {
    releaseHandler()
    if (stream && !stream.destroyed) stream.destroy()
    if (client && !client.destroyed) client.destroy()
    await app.close()
  })

  app.get('/events', { sse: 'only' }, async () => {
    handlerEntered()
    await holdHandler
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  client = connect(`http://127.0.0.1:${app.server.address().port}`)

  stream = client.request({ ':path': '/events', accept: 'text/event-stream' })
  const responsePromise = once(stream, 'response')
  const endPromise = once(stream, 'end')
  stream.resume()
  await entered

  const closePromise = app.close()
  const [headers] = await responsePromise
  assert.strictEqual(await raceClose(endPromise), 'closed')

  client.close()
  assert.strictEqual(await raceClose(closePromise), 'closed')

  releaseHandler()

  assert.strictEqual(headers[':status'], 200)
  assert.strictEqual(headers['content-type'], 'text/event-stream')
  assert.strictEqual(headers.connection, undefined)
})

test('closeOnShutdown terminates response when raw headers were sent directly before shutdown', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })

  let handlerEntered
  const entered = new Promise((resolve) => { handlerEntered = resolve })
  let releaseHandler
  const holdHandler = new Promise((resolve) => { releaseHandler = resolve })
  let context
  const ac = new AbortController()

  t.after(async () => {
    releaseHandler()
    ac.abort()
    await app.close()
  })

  app.get('/raw-sse', { sse: 'only' }, async (_request, reply) => {
    context = reply.sse
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
    reply.raw.flushHeaders()
    handlerEntered()
    await holdHandler
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address()

  const responsePromise = fetch(`http://127.0.0.1:${port}/raw-sse`, { signal: ac.signal })
  await entered

  const closePromise = app.close()
  assert.strictEqual(await raceClose(closePromise), 'closed')

  releaseHandler()
  const response = await responsePromise
  await response.text()

  assert.strictEqual(response.status, 200)
  assert.strictEqual(response.headers.get('content-type'), 'text/event-stream')
  assert.strictEqual(context.isConnected, false)
})

test('closeOnShutdown lets in-flight manual route complete with JSON when SSE headers were not sent', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })

  let preCloseRan
  const afterPreClose = new Promise((resolve) => { preCloseRan = resolve })
  app.addHook('preClose', (done) => {
    preCloseRan()
    done()
  })

  let handlerEntered
  const entered = new Promise((resolve) => { handlerEntered = resolve })
  let releaseHandler
  const holdHandler = new Promise((resolve) => { releaseHandler = resolve })
  let handlerCompleted = false

  t.after(async () => {
    releaseHandler()
    await app.close()
  })

  app.get('/manual-json', { sse: 'manual' }, async () => {
    handlerEntered()
    await holdHandler
    handlerCompleted = true
    return { ok: true }
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address()

  const resPromise = fetch(`http://127.0.0.1:${port}/manual-json`, {
    headers: { connection: 'close' }
  })
  await entered

  const closePromise = app.close()
  await afterPreClose
  releaseHandler()

  const res = await resPromise
  const body = await res.text()

  assert.strictEqual(await raceClose(closePromise), 'closed')
  assert.strictEqual(handlerCompleted, true)
  assert.strictEqual(res.status, 200)
  assert.strictEqual(res.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.strictEqual(body, '{"ok":true}')
})

test('closeOnShutdown lets manual request suspended in preHandler complete with JSON', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })

  let preCloseRan
  const afterPreClose = new Promise((resolve) => { preCloseRan = resolve })
  app.addHook('preClose', (done) => {
    preCloseRan()
    done()
  })

  let inPreHandler
  const enteredPreHandler = new Promise((resolve) => { inPreHandler = resolve })
  let releasePreHandler
  const holdPreHandler = new Promise((resolve) => { releasePreHandler = resolve })
  let handlerInvoked = false

  t.after(async () => {
    releasePreHandler()
    await app.close()
  })

  app.addHook('preHandler', async () => {
    inPreHandler()
    await holdPreHandler
  })

  app.get('/manual-late-json', { sse: { kind: 'manual' } }, async () => {
    handlerInvoked = true
    return { ok: true }
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address()

  const resPromise = fetch(`http://127.0.0.1:${port}/manual-late-json`, {
    headers: { connection: 'close' }
  })
  await enteredPreHandler

  const closePromise = app.close()
  await afterPreClose
  releasePreHandler()

  const res = await resPromise
  const body = await res.text()

  assert.strictEqual(await raceClose(closePromise), 'closed')
  assert.strictEqual(handlerInvoked, true)
  assert.strictEqual(res.status, 200)
  assert.strictEqual(res.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.strictEqual(body, '{"ok":true}')
})

test('closeOnShutdown closes manual route with committed SSE headers on shutdown', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })
  t.after(() => app.close())

  let context
  let onCloseCalled = false
  let readyResolve
  const ready = new Promise((resolve) => { readyResolve = resolve })

  app.get('/manual-sse', { sse: 'manual' }, async (_request, reply) => {
    context = reply.sse
    reply.sse.keepAlive()
    reply.sse.onClose(() => {
      onCloseCalled = true
    })
    await reply.sse.send({ data: 'hello' })
    readyResolve()
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address()

  const res = await fetch(`http://127.0.0.1:${port}/manual-sse`)
  await ready

  assert.strictEqual(await raceClose(app.close()), 'closed')
  const body = await res.text()

  assert.strictEqual(res.status, 200)
  assert.strictEqual(res.headers.get('content-type'), 'text/event-stream')
  assert.strictEqual(body, 'data: "hello"\n\n')
  assert.strictEqual(onCloseCalled, true)
  assert.strictEqual(context.isConnected, false)
})

test('closeOnShutdown closes manual route that initiates SSE or stream after preClose', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })

  let preCloseRan
  const afterPreClose = new Promise((resolve) => { preCloseRan = resolve })
  app.addHook('preClose', (done) => {
    preCloseRan()
    done()
  })

  let sendEntered
  const enteredSend = new Promise((resolve) => { sendEntered = resolve })
  let releaseSend
  const holdSend = new Promise((resolve) => { releaseSend = resolve })

  let streamEntered
  const enteredStream = new Promise((resolve) => { streamEntered = resolve })
  let releaseStream
  const holdStream = new Promise((resolve) => { releaseStream = resolve })

  t.after(async () => {
    releaseSend()
    releaseStream()
    await app.close()
  })

  app.get('/manual-late-send', { sse: 'manual' }, async (_request, reply) => {
    sendEntered()
    await holdSend
    reply.sse.keepAlive()
    await reply.sse.send({ data: 'late' })
  })

  app.get('/manual-late-stream', { sse: 'manual' }, async (_request, reply) => {
    streamEntered()
    await holdStream
    reply.sse.keepAlive()
    const sseStream = reply.sse.stream()
    sseStream.pipe(reply.raw, { end: false })
    reply.sse.onClose(() => {
      sseStream.destroy()
    })
    sseStream.write({ data: 'late-stream' })
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address()

  const sendResPromise = fetch(`http://127.0.0.1:${port}/manual-late-send`)
  const streamResPromise = fetch(`http://127.0.0.1:${port}/manual-late-stream`)
  await Promise.all([enteredSend, enteredStream])

  const closePromise = app.close()
  await afterPreClose
  releaseSend()
  releaseStream()

  assert.strictEqual(await raceClose(closePromise), 'closed')

  const [sendRes, streamRes] = await Promise.all([sendResPromise, streamResPromise])
  const [sendBody, streamBody] = await Promise.all([sendRes.text(), streamRes.text()])

  assert.strictEqual(sendRes.status, 200)
  assert.strictEqual(sendRes.headers.get('content-type'), 'text/event-stream')
  assert.strictEqual(sendBody, 'data: "late"\n\n')
  assert.strictEqual(streamRes.status, 200)
  assert.strictEqual(streamRes.headers.get('content-type'), 'text/event-stream')
  assert.strictEqual(streamBody, 'data: "late-stream"\n\n')
})

test('closeOnShutdown closes manual keepAlive route activated on handler completion after preClose', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })

  let preCloseRan
  const afterPreClose = new Promise((resolve) => { preCloseRan = resolve })
  app.addHook('preClose', (done) => {
    preCloseRan()
    done()
  })

  let handlerEntered
  const entered = new Promise((resolve) => { handlerEntered = resolve })
  let releaseHandler
  const holdHandler = new Promise((resolve) => { releaseHandler = resolve })
  let onCloseCalled = false

  t.after(async () => {
    releaseHandler()
    await app.close()
  })

  app.get('/manual-late-keepalive', { sse: 'manual' }, async (_request, reply) => {
    reply.sse.keepAlive()
    reply.sse.onClose(() => {
      onCloseCalled = true
    })
    handlerEntered()
    await holdHandler
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address()

  const resPromise = fetch(`http://127.0.0.1:${port}/manual-late-keepalive`)
  await entered

  const closePromise = app.close()
  await afterPreClose
  releaseHandler()

  assert.strictEqual(await raceClose(closePromise), 'closed')

  const res = await resPromise
  await res.text()

  assert.strictEqual(res.status, 200)
  assert.strictEqual(res.headers.get('content-type'), 'text/event-stream')
  assert.strictEqual(onCloseCalled, true)
})

test('closeOnShutdown does not terminate manual route sending ordinary raw HTTP headers', async (t) => {
  const app = Fastify({ logger: false })
  await app.register(fastifySSE, { heartbeatInterval: 0, closeOnShutdown: true })

  let preCloseRan
  const afterPreClose = new Promise((resolve) => { preCloseRan = resolve })
  app.addHook('preClose', (done) => {
    preCloseRan()
    done()
  })

  let handlerEntered
  const entered = new Promise((resolve) => { handlerEntered = resolve })
  let releaseHandler
  const holdHandler = new Promise((resolve) => { releaseHandler = resolve })

  t.after(async () => {
    releaseHandler()
    await app.close()
  })

  app.get('/manual-raw-plain', { sse: 'manual' }, async (_request, reply) => {
    reply.hijack()
    reply.raw.writeHead(200, { 'content-type': 'text/plain', connection: 'close' })
    reply.raw.flushHeaders()
    handlerEntered()
    await holdHandler
    reply.raw.end('plain-ok')
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address()

  const resPromise = fetch(`http://127.0.0.1:${port}/manual-raw-plain`)
  await entered

  const closePromise = app.close()
  await afterPreClose
  releaseHandler()

  const res = await resPromise
  const body = await res.text()

  assert.strictEqual(await raceClose(closePromise), 'closed')
  assert.strictEqual(res.status, 200)
  assert.strictEqual(res.headers.get('content-type'), 'text/plain')
  assert.strictEqual(body, 'plain-ok')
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
