import { FastifyPluginAsync } from 'fastify'
import { Readable } from 'stream'

declare module 'fastify' {
  interface FastifyReply {
    sse: SSEReplyInterface
  }

  interface RouteShorthandOptions {
    sse?: SSERouteOptions
  }
}

/**
 * Declares how a route handles the SSE/non-SSE split.
 *
 * - `'only'` — SSE-only. Lenient gate: any spec-compliant Accept admits
 *   SSE. Clients that explicitly refuse SSE receive 406 Not Acceptable.
 * - `'dual'` — Route serves both SSE and non-SSE on the same handler.
 *   Strict gate: only an explicit `text/event-stream` token admits SSE;
 *   the handler must branch on `reply.sse` to serve other clients.
 * - `'manual'` — No Accept negotiation. `reply.sse` is always attached and
 *   the handler decides at runtime whether to stream (by calling
 *   `reply.sse.*`) or to return a normal response. Useful for streaming
 *   APIs that signal streaming via the request body (e.g. OpenAI-style
 *   `{ stream: true }`) rather than the Accept header. The connection is
 *   closed automatically when the handler resolves or throws.
 */
export type SSERouteKind = 'only' | 'dual' | 'manual'

/**
 * Per-route SSE options.
 *
 * Accepted values:
 * - `true` — Back-compat. Routes like `'dual'` for gate behavior; on the
 *   fallback path the plugin rethrows with a message naming `'only'` as
 *   the fix if the handler tries to use `reply.sse`.
 * - `'only'` / `'dual'` / `'manual'` — Shorthand for the matching kind.
 * - Object form — Same kinds via `kind`, plus per-route option overrides.
 *   `kind` omitted = back-compat behavior, equivalent to `sse: true`.
 */
export type SSERouteOptions = boolean | SSERouteKind | {
  kind?: SSERouteKind
  heartbeat?: boolean
  maxDuration?: number
  maxDurationMessage?: SSEMessage | string
  serializer?: (data: any) => string
}

export interface SSEPluginOptions {
  /**
   * Interval in milliseconds for sending heartbeat comments
   * Set to 0 to disable heartbeats
   * @default 30000
   */
  heartbeatInterval?: number

  /**
   * Closes a connection this many milliseconds after it is committed as SSE.
   * Set to 0 to disable
   * @default 0
   */
  maxDuration?: number

  /**
   * Message sent just before a connection is closed by `maxDuration`
   */
  maxDurationMessage?: SSEMessage | string

  /**
   * Default serializer for data payloads
   * @default JSON.stringify
   */
  serializer?: (data: any) => string
}

export interface SSEMessage {
  /**
   * Event ID for client-side tracking
   */
  id?: string

  /**
   * Event type name
   */
  event?: string

  /**
   * Event data payload
   */
  data: any

  /**
   * Retry interval in milliseconds
   */
  retry?: number
}

export type SSESource =
  | SSEMessage
  | string
  | Buffer
  | Readable
  | AsyncIterable<SSEMessage | string | Buffer>

export interface SSEReplyInterface {
  /**
   * Last Event ID sent by the client
   */
  readonly lastEventId: string | null

  /**
   * Send an SSE event or stream
   */
  send(source: SSESource): Promise<void>

  /**
   * Create a transform stream for pipeline operations
   */
  stream(): NodeJS.WritableStream

  /**
   * Keep the connection alive (prevent handler from closing it)
   */
  keepAlive(): void

  /**
   * Close the SSE connection
   */
  close(): void

  /**
   * Handle replay of events based on Last-Event-ID
   */
  replay(callback: (lastEventId: string) => Promise<void>): Promise<void>

  /**
   * Register a callback for when the connection closes.
   * If the connection is already closed, the callback runs on the next tick.
   */
  onClose(callback: () => void): void

  /**
   * Check if the connection is still active
   */
  readonly isConnected: boolean

  /**
   * Check if the connection should be kept alive after handler completion
   */
  readonly shouldKeepAlive: boolean

  /**
   * Send HTTP headers for the SSE response if not already sent.
   * This method ensures headers set via reply.header() are transferred
   * to the raw response before writing the response head. The status code
   * is resolved in order: the explicit `statusCode` argument, then the
   * value set via reply.code(), then 200.
   * Called automatically (without arguments) before the first SSE data is
   * sent, but can also be called manually — call it before any data is
   * written for an explicit status to take effect.
   */
  sendHeaders(statusCode?: number): void
}

export declare const fastifySSE: FastifyPluginAsync<SSEPluginOptions>

export default fastifySSE
