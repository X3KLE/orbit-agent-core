import path from 'node:path'
import type { ImageData, Tool, ToolOutput } from './types.js'
import { errorMessage, withTimeout } from './util.js'

/**
 * Connects to Model Context Protocol servers and exposes their tools to agents.
 *
 * Needs the optional peer dependency `@modelcontextprotocol/sdk`, loaded on first connect.
 * Tool names are `mcp__<server>__<tool>`. Past `lazyThreshold` tools, the schemas are not sent with
 * every request: agents get two small meta tools (`mcp_find_tools`, `mcp_call`) instead, which keeps
 * a big server set from costing tens of thousands of tokens per step.
 */

export type McpServerConfig =
  | { name: string; type?: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; cwd?: string; enabled?: boolean; timeoutMs?: number }
  | { name: string; type: 'http' | 'sse'; url: string; headers?: Record<string, string>; enabled?: boolean; timeoutMs?: number }

export type McpStatus = 'disabled' | 'connecting' | 'connected' | 'disconnected' | 'error'

export interface McpServerState {
  name: string
  status: McpStatus
  error?: string
  tools: string[]
}

export interface McpHubOptions {
  /** Client name sent to servers. */
  clientName?: string
  clientVersion?: string
  /** Base folder for stdio servers without their own cwd. */
  cwd?: string
  /** Environment for stdio servers (merged under each server's own env). Default: the MCP SDK's safe default environment. */
  env?: Record<string, string>
  /** Past this many tools, schemas load on demand. Default 12. 0 = never lazy. */
  lazyThreshold?: number
  /** Per-call timeout. Default 5 minutes. */
  callTimeoutMs?: number
  onState?(states: McpServerState[]): void
}

interface McpTool {
  name: string
  description?: string
  inputSchema: any
}

interface Conn {
  config: McpServerConfig
  key: string
  client?: any
  state: McpServerState
  tools: McpTool[]
  stderr: string[]
}

const safe = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_')
export const mcpToolName = (server: string, tool: string) => `mcp__${safe(server)}__${safe(tool)}`.slice(0, 64)

let sdk: Promise<any> | undefined
function loadSdk() {
  sdk ??= (async () => {
    try {
      const [client, stdio, http, sse] = await Promise.all([
        import('@modelcontextprotocol/sdk/client/index.js'),
        import('@modelcontextprotocol/sdk/client/stdio.js'),
        import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
        import('@modelcontextprotocol/sdk/client/sse.js')
      ])
      return { Client: client.Client, StdioClientTransport: stdio.StdioClientTransport, getDefaultEnvironment: stdio.getDefaultEnvironment, StreamableHTTPClientTransport: http.StreamableHTTPClientTransport, SSEClientTransport: sse.SSEClientTransport }
    } catch (e) {
      sdk = undefined
      throw new Error(`MCP support needs the "@modelcontextprotocol/sdk" package: npm install @modelcontextprotocol/sdk (${errorMessage(e)})`)
    }
  })()
  return sdk
}

export class McpHub {
  private readonly conns = new Map<string, Conn>()
  /** tool name → connection + original tool name. Rebuilt when servers change. */
  private index = new Map<string, { conn: Conn; tool: McpTool }>()
  private readonly opts: Required<Pick<McpHubOptions, 'clientName' | 'clientVersion' | 'lazyThreshold' | 'callTimeoutMs'>> & McpHubOptions

  constructor(options: McpHubOptions = {}) {
    this.opts = { clientName: 'orbit-agent-core', clientVersion: '0.1.0', lazyThreshold: 12, callTimeoutMs: 300_000, ...options }
  }

  states(): McpServerState[] {
    return [...this.conns.values()].map((c) => ({ ...c.state, tools: [...c.state.tools] }))
  }

  private emit() {
    this.opts.onState?.(this.states())
  }

  private reindex() {
    const next = new Map<string, { conn: Conn; tool: McpTool }>()
    for (const conn of this.conns.values()) if (conn.client) for (const t of conn.tools) next.set(mcpToolName(conn.config.name, t.name), { conn, tool: t })
    this.index = next
  }

  /**
   * Makes the connected set match `configs`: unchanged servers stay connected, changed ones restart,
   * missing ones close. Connections run in parallel; one failing server never blocks the others.
   */
  async sync(configs: McpServerConfig[]): Promise<McpServerState[]> {
    const want = new Map(configs.map((c) => [c.name, c]))
    const closing: Promise<void>[] = []
    for (const [name, conn] of this.conns) {
      const next = want.get(name)
      if (!next || JSON.stringify(next) !== conn.key) {
        closing.push(this.disconnect(conn))
        this.conns.delete(name)
      }
    }
    await Promise.all(closing)
    const jobs: Promise<void>[] = []
    for (const cfg of configs) {
      if (this.conns.has(cfg.name)) continue
      const conn: Conn = { config: cfg, key: JSON.stringify(cfg), state: { name: cfg.name, status: 'disabled', tools: [] }, tools: [], stderr: [] }
      this.conns.set(cfg.name, conn)
      if (cfg.enabled !== false) jobs.push(this.connect(conn))
    }
    this.reindex()
    this.emit()
    await Promise.all(jobs)
    return this.states()
  }

  /** Adds (or replaces) one server and waits for it. */
  async add(config: McpServerConfig): Promise<McpServerState> {
    const others = [...this.conns.values()].filter((c) => c.config.name !== config.name).map((c) => c.config)
    const states = await this.sync([...others, config])
    return states.find((s) => s.name === config.name)!
  }

  async restart(name: string) {
    const conn = this.conns.get(name)
    if (!conn) throw new Error(`No MCP server named ${name}.`)
    await this.disconnect(conn)
    conn.stderr = []
    if (conn.config.enabled !== false) await this.connect(conn)
  }

  /** Recent stderr of a stdio server, for debugging. */
  log(name: string): string {
    return this.conns.get(name)?.stderr.join('') ?? ''
  }

  private async connect(conn: Conn) {
    const cfg = conn.config
    conn.state = { name: cfg.name, status: 'connecting', tools: [] }
    this.emit()
    try {
      const m = await loadSdk()
      const client = new m.Client({ name: this.opts.clientName, version: this.opts.clientVersion }, { capabilities: {} })
      let transport: any
      if (cfg.type === 'http' || cfg.type === 'sse') {
        if (!cfg.url) throw new Error('No URL configured.')
        const T = cfg.type === 'sse' ? m.SSEClientTransport : m.StreamableHTTPClientTransport
        transport = new T(new URL(cfg.url), { requestInit: { headers: cfg.headers } })
      } else {
        const s = cfg as Extract<McpServerConfig, { command: string }>
        if (!s.command) throw new Error('No command configured.')
        transport = new m.StdioClientTransport({
          command: s.command,
          args: s.args ?? [],
          env: { ...(this.opts.env ?? m.getDefaultEnvironment()), ...(s.env ?? {}) },
          cwd: s.cwd ?? this.opts.cwd,
          stderr: 'pipe'
        })
        transport.stderr?.on('data', (d: Buffer) => {
          conn.stderr.push(d.toString())
          if (conn.stderr.length > 200) conn.stderr.splice(0, conn.stderr.length - 200)
        })
      }
      const timeout = cfg.timeoutMs ?? 30_000
      await withTimeout(client.connect(transport), timeout, `Timed out connecting to ${cfg.name}.`)
      const tools: McpTool[] = []
      let cursor: string | undefined
      do {
        const page: any = await withTimeout(client.listTools(cursor ? { cursor } : undefined), timeout, `Timed out listing tools of ${cfg.name}.`)
        for (const t of page.tools ?? []) tools.push({ name: t.name, description: t.description, inputSchema: t.inputSchema })
        cursor = page.nextCursor
      } while (cursor)
      conn.client = client
      conn.tools = tools
      conn.state = { name: cfg.name, status: 'connected', tools: tools.map((t) => t.name) }
      client.onclose = () => {
        if (this.conns.get(cfg.name) !== conn || conn.client !== client) return
        conn.client = undefined
        conn.state = { ...conn.state, status: 'disconnected' }
        this.reindex()
        this.emit()
      }
    } catch (e) {
      const tail = conn.stderr.join('').trim().split('\n').slice(-6).join('\n')
      conn.state = { name: cfg.name, status: 'error', error: errorMessage(e) + (tail ? `\n${tail}` : ''), tools: [] }
    }
    this.reindex()
    this.emit()
  }

  private async disconnect(conn: Conn) {
    const c = conn.client
    conn.client = undefined
    try {
      await c?.close()
    } catch {}
  }

  async close() {
    await Promise.all([...this.conns.values()].map((c) => this.disconnect(c)))
    this.conns.clear()
    this.index.clear()
  }

  toolCount(): number {
    return this.index.size
  }

  /** One-line summary per server for the system prompt. */
  summary(): string {
    const lines: string[] = []
    for (const conn of this.conns.values()) {
      const c = conn.config
      const via = c.type === 'http' || c.type === 'sse' ? `${c.type === 'sse' ? 'SSE' : 'Streamable HTTP'}` : `stdio (${path.basename((c as any).command || '')})`
      if (conn.client) lines.push(`- ${c.name}: connected over ${via}; ${conn.tools.length} tools named mcp__${safe(c.name)}__*`)
      else if (conn.state.status === 'error') lines.push(`- ${c.name}: failed to connect (${(conn.state.error || '').split('\n')[0]})`)
    }
    return lines.join('\n')
  }

  private get lazy() {
    return this.opts.lazyThreshold > 0 && this.index.size > this.opts.lazyThreshold
  }

  /** Tool names per server, for the system prompt in lazy mode (names are cheap, schemas are not). */
  toolIndex(): string {
    const lines: string[] = []
    for (const conn of this.conns.values()) if (conn.client) lines.push(`${conn.config.name}: ${conn.tools.map((t) => t.name).join(', ')}`)
    return lines.join('\n')
  }

  /** The system-prompt block describing MCP servers, or "" when none are connected. */
  promptBlock(): string {
    const summary = this.summary()
    if (!summary) return ''
    let s = `<mcp_servers>\nTools whose names start with mcp__<server>__ are calls to these Model Context Protocol servers:\n${summary}`
    if (this.lazy) s += `\nTool schemas load on demand: call mcp_find_tools to get a tool's schema, then mcp_call to run it. Available tools:\n${this.toolIndex()}`
    return s + '\n</mcp_servers>'
  }

  /** The tools to give agents: every MCP tool, or the two meta tools in lazy mode. */
  tools(): Tool[] {
    if (!this.lazy) {
      const out: Tool[] = []
      for (const [name, { conn, tool }] of this.index) {
        out.push({
          name,
          kind: 'mcp',
          description: `[MCP: ${conn.config.name}] ${(tool.description || tool.name).replace(/\s+/g, ' ').trim()}`.slice(0, 800),
          parameters: tool.inputSchema?.type ? slimSchema(tool.inputSchema) : { type: 'object', properties: {} },
          run: (args, ctx) => this.call(name, args, ctx.signal)
        })
      }
      return out
    }
    return [
      {
        name: 'mcp_find_tools',
        kind: 'meta',
        description: 'Look up MCP tools by keywords (or list one server). Returns matching tools with their input schemas; run one with mcp_call.',
        parameters: { type: 'object', properties: { query: { type: 'string', description: 'Keywords, e.g. "create issue"' }, server: { type: 'string', description: 'Limit to one server' } } },
        run: async (a: any) => this.find(a?.query, a?.server)
      },
      {
        name: 'mcp_call',
        kind: 'mcp',
        description: 'Call an MCP tool by its full name (mcp__<server>__<tool>) with arguments matching its schema.',
        parameters: { type: 'object', properties: { tool: { type: 'string' }, arguments: { type: 'object' } }, required: ['tool'] },
        run: (a: any, ctx) => this.call(String(a?.tool ?? ''), a?.arguments ?? {}, ctx.signal)
      }
    ]
  }

  find(query?: string, server?: string): string {
    const words = String(query || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
    const hits: { score: number; text: string }[] = []
    for (const [name, { conn, tool }] of this.index) {
      if (server && conn.config.name.toLowerCase() !== server.toLowerCase()) continue
      const tn = tool.name.toLowerCase()
      const hay = `${tn} ${(tool.description || '').toLowerCase()}`
      const score = words.length ? words.filter((w) => hay.includes(w)).length + (words.some((w) => tn.includes(w)) ? 2 : 0) : 1
      if (!score) continue
      const schema = JSON.stringify(tool.inputSchema?.type ? slimSchema(tool.inputSchema) : { type: 'object', properties: {} })
      hits.push({ score, text: `${name}\n  ${(tool.description || '').replace(/\s+/g, ' ').slice(0, 300)}\n  schema: ${schema}` })
    }
    if (!hits.length) return `No MCP tools matched${query ? ` "${query}"` : ''}. Try other keywords or pass a server name.`
    hits.sort((a, b) => b.score - a.score)
    return hits
      .slice(0, server && !words.length ? 40 : 8)
      .map((h) => h.text)
      .join('\n\n')
  }

  /** Calls an MCP tool by its full name. Errors reported by the server come back with isError set. */
  async call(name: string, args: any, signal?: AbortSignal): Promise<ToolOutput> {
    const hit = this.index.get(name)
    if (!hit?.conn.client) throw new Error(`MCP tool ${name} is not available (unknown tool, or its server disconnected).`)
    const res: any = await hit.conn.client.callTool({ name: hit.tool.name, arguments: args ?? {} }, undefined, { signal, timeout: this.opts.callTimeoutMs })
    const images: ImageData[] = []
    const parts: string[] = []
    for (const c of res.content ?? []) {
      if (c.type === 'text') parts.push(c.text)
      else if (c.type === 'image') {
        images.push({ mime: c.mimeType, data: c.data })
        parts.push(`[image ${c.mimeType}]`)
      } else if (c.type === 'resource') parts.push(c.resource?.text ?? `[resource ${c.resource?.uri}]`)
      else if (c.type === 'resource_link') parts.push(`[resource ${c.uri}]`)
      else parts.push(JSON.stringify(c))
    }
    const text = parts.join('\n') || (res.structuredContent ? JSON.stringify(res.structuredContent, null, 2) : '(no output)')
    return { content: text, images: images.length ? images : undefined, isError: !!res.isError }
  }
}

/** Drops keys models never need ($schema, examples, titles) and clips long descriptions. */
export function slimSchema(s: any, depth = 0, names = false): any {
  if (Array.isArray(s)) return s.map((x) => slimSchema(x, depth + 1))
  if (!s || typeof s !== 'object' || depth > 12) return s
  const out: any = {}
  for (const [k, v] of Object.entries(s)) {
    // Inside `properties` the keys are parameter names: a parameter called "title" must survive.
    if (names) {
      out[k] = slimSchema(v, depth + 1)
      continue
    }
    if (k === '$schema' || k === 'examples' || k === 'title' || k === '$comment') continue
    if (k === 'description' && typeof v === 'string') out[k] = v.replace(/\s+/g, ' ').trim().slice(0, 300)
    else out[k] = slimSchema(v, depth + 1, k === 'properties' || k === '$defs' || k === 'definitions' || k === 'patternProperties')
  }
  return out
}
