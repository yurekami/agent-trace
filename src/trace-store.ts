import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'

// ---------------------------------------------------------------------------
// Types & Interfaces
// ---------------------------------------------------------------------------

export type ContributorType = 'human' | 'ai' | 'mixed' | 'unknown'

export type VCSType = 'git' | 'jj' | 'hg' | 'svn'

export interface VCSInfo {
  readonly type: VCSType
  readonly revision: string
}

export interface ToolInfo {
  readonly name: string
  readonly version: string
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const AGENT_TRACE_VERSION = '0.1.0'
export const AGENT_TRACE_MIME_TYPE = 'application/vnd.agent-trace.record+json'
export const CLAUDE_CODE_TOOL: ToolInfo = { name: 'claude-code', version: '1.0.0' }

export interface Contributor {
  readonly type: ContributorType
  readonly model_id?: string
}

export interface RelatedResource {
  readonly type: string
  readonly url: string
}

export interface Range {
  readonly start_line: number
  readonly end_line: number
  readonly content_hash?: string
  readonly contributor?: Contributor
}

export interface Conversation {
  readonly url?: string
  readonly contributor?: Contributor
  readonly ranges: readonly Range[]
  readonly related?: readonly RelatedResource[]
}

export interface FileTrace {
  readonly path: string
  readonly conversations: readonly Conversation[]
}

export interface TraceRecord {
  readonly version: string
  readonly id: string
  readonly timestamp: string
  readonly vcs?: VCSInfo
  readonly tool?: ToolInfo
  readonly files: readonly FileTrace[]
  readonly metadata?: Record<string, unknown>
}

// ---------------------------------------------------------------------------
// MurmurHash3 (32-bit, x86)
// ---------------------------------------------------------------------------

function murmurHash3_32(key: string, seed: number = 0): number {
  const encoder = new TextEncoder()
  const data = encoder.encode(key)
  const len = data.length
  const nblocks = Math.floor(len / 4)

  let h1 = seed >>> 0

  const c1 = 0xcc9e2d51
  const c2 = 0x1b873593

  // body
  for (let i = 0; i < nblocks; i++) {
    const offset = i * 4
    let k1 =
      (data[offset]) |
      (data[offset + 1] << 8) |
      (data[offset + 2] << 16) |
      (data[offset + 3] << 24)

    k1 = Math.imul(k1, c1)
    k1 = (k1 << 15) | (k1 >>> 17)
    k1 = Math.imul(k1, c2)

    h1 ^= k1
    h1 = (h1 << 13) | (h1 >>> 19)
    h1 = Math.imul(h1, 5) + 0xe6546b64
  }

  // tail
  const tailOffset = nblocks * 4
  let k1 = 0

  switch (len & 3) {
    case 3:
      k1 ^= data[tailOffset + 2] << 16
    // falls through
    case 2:
      k1 ^= data[tailOffset + 1] << 8
    // falls through
    case 1:
      k1 ^= data[tailOffset]
      k1 = Math.imul(k1, c1)
      k1 = (k1 << 15) | (k1 >>> 17)
      k1 = Math.imul(k1, c2)
      h1 ^= k1
  }

  // finalization mix
  h1 ^= len
  h1 ^= h1 >>> 16
  h1 = Math.imul(h1, 0x85ebca6b)
  h1 ^= h1 >>> 13
  h1 = Math.imul(h1, 0xc2b2ae35)
  h1 ^= h1 >>> 16

  return h1 >>> 0
}

// ---------------------------------------------------------------------------
// Helper Functions
// ---------------------------------------------------------------------------

export function computeContentHash(content: string): string {
  const hash = murmurHash3_32(content)
  return `murmur3:${hash.toString(16).padStart(8, '0')}`
}

export function createContributor(type: ContributorType, modelId?: string): Contributor {
  if (modelId !== undefined && modelId.length > 250) {
    throw new Error(`model_id exceeds maximum length of 250 characters (got ${modelId.length})`)
  }

  if (modelId !== undefined) {
    return { type, model_id: modelId }
  }

  return { type }
}

export function createRange(
  startLine: number,
  endLine: number,
  content?: string,
  contributor?: Contributor
): Range {
  if (startLine < 1) {
    throw new Error(`start_line must be >= 1 (got ${startLine})`)
  }
  if (endLine < 1) {
    throw new Error(`end_line must be >= 1 (got ${endLine})`)
  }
  if (endLine < startLine) {
    throw new Error(`end_line (${endLine}) must be >= start_line (${startLine})`)
  }

  const range: Range = {
    start_line: startLine,
    end_line: endLine,
    ...(content !== undefined ? { content_hash: computeContentHash(content) } : {}),
    ...(contributor !== undefined ? { contributor } : {})
  }

  return range
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const VALID_CONTRIBUTOR_TYPES: readonly string[] = ['human', 'ai', 'mixed', 'unknown']
const VALID_VCS_TYPES: readonly string[] = ['git', 'jj', 'hg', 'svn']
const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+$/

function isNonNullObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidContributor(value: unknown): value is Contributor {
  if (!isNonNullObject(value)) return false
  if (typeof value.type !== 'string' || !VALID_CONTRIBUTOR_TYPES.includes(value.type)) return false
  if (value.model_id !== undefined) {
    if (typeof value.model_id !== 'string') return false
    if (value.model_id.length > 250) return false
  }
  return true
}

function isValidRange(value: unknown): value is Range {
  if (!isNonNullObject(value)) return false
  if (typeof value.start_line !== 'number' || value.start_line < 1) return false
  if (typeof value.end_line !== 'number' || value.end_line < 1) return false
  if (value.content_hash !== undefined && typeof value.content_hash !== 'string') return false
  if (value.contributor !== undefined && !isValidContributor(value.contributor)) return false
  return true
}

function isValidRelatedResource(value: unknown): value is RelatedResource {
  if (!isNonNullObject(value)) return false
  if (typeof value.type !== 'string') return false
  if (typeof value.url !== 'string') return false
  return true
}

function isValidConversation(value: unknown): value is Conversation {
  if (!isNonNullObject(value)) return false
  if (value.url !== undefined && typeof value.url !== 'string') return false
  if (value.contributor !== undefined && !isValidContributor(value.contributor)) return false
  if (!Array.isArray(value.ranges)) return false
  for (const range of value.ranges) {
    if (!isValidRange(range)) return false
  }
  if (value.related !== undefined) {
    if (!Array.isArray(value.related)) return false
    for (const resource of value.related) {
      if (!isValidRelatedResource(resource)) return false
    }
  }
  return true
}

function isValidFileTrace(value: unknown): value is FileTrace {
  if (!isNonNullObject(value)) return false
  if (typeof value.path !== 'string') return false
  if (!Array.isArray(value.conversations)) return false
  for (const conversation of value.conversations) {
    if (!isValidConversation(conversation)) return false
  }
  return true
}

function isValidVCSInfo(value: unknown): value is VCSInfo {
  if (!isNonNullObject(value)) return false
  if (typeof value.type !== 'string' || !VALID_VCS_TYPES.includes(value.type)) return false
  if (typeof value.revision !== 'string') return false
  return true
}

function isValidToolInfo(value: unknown): value is ToolInfo {
  if (!isNonNullObject(value)) return false
  if (typeof value.name !== 'string') return false
  if (typeof value.version !== 'string') return false
  return true
}

export function validateTraceRecord(record: unknown): record is TraceRecord {
  if (!isNonNullObject(record)) return false

  if (typeof record.version !== 'string' || !VERSION_PATTERN.test(record.version)) return false
  if (typeof record.id !== 'string') return false
  if (typeof record.timestamp !== 'string') return false

  if (record.vcs !== undefined && !isValidVCSInfo(record.vcs)) return false
  if (record.tool !== undefined && !isValidToolInfo(record.tool)) return false

  if (!Array.isArray(record.files)) return false
  for (const file of record.files) {
    if (!isValidFileTrace(file)) return false
  }

  if (record.metadata !== undefined && !isNonNullObject(record.metadata)) return false

  return true
}

// ---------------------------------------------------------------------------
// TraceStore
// ---------------------------------------------------------------------------

export class TraceStore {
  private readonly storageDir: string

  constructor(storageDir: string = '.agent-trace') {
    this.storageDir = storageDir
  }

  createTrace(options: {
    vcs?: VCSInfo
    tool?: ToolInfo
    files?: FileTrace[]
    metadata?: Record<string, unknown>
  } = {}): TraceRecord {
    const record: TraceRecord = {
      version: AGENT_TRACE_VERSION,
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      ...(options.vcs !== undefined ? { vcs: options.vcs } : {}),
      ...(options.tool !== undefined ? { tool: options.tool } : {}),
      files: options.files !== undefined ? [...options.files] : [],
      ...(options.metadata !== undefined ? { metadata: { ...options.metadata } } : {})
    }

    return record
  }

  addFileTrace(traceId: string, file: FileTrace): TraceRecord {
    const existing = this.load(traceId)
    if (existing === null) {
      throw new Error(`Trace not found: ${traceId}`)
    }

    return {
      ...existing,
      files: [...existing.files, file]
    }
  }

  addConversation(traceId: string, filePath: string, conversation: Conversation): TraceRecord {
    const existing = this.load(traceId)
    if (existing === null) {
      throw new Error(`Trace not found: ${traceId}`)
    }

    const fileIndex = existing.files.findIndex((f) => f.path === filePath)

    if (fileIndex === -1) {
      // File not yet tracked -- add new FileTrace with this conversation
      return {
        ...existing,
        files: [
          ...existing.files,
          { path: filePath, conversations: [conversation] }
        ]
      }
    }

    // File exists -- append conversation immutably
    const updatedFiles = existing.files.map((f, i) => {
      if (i !== fileIndex) return f
      return {
        ...f,
        conversations: [...f.conversations, conversation]
      }
    })

    return {
      ...existing,
      files: updatedFiles
    }
  }

  save(trace: TraceRecord): void {
    this.ensureStorageDir()
    const filePath = this.traceFilePath(trace.id)
    fs.writeFileSync(filePath, JSON.stringify(trace, null, 2), 'utf-8')
  }

  load(traceId: string): TraceRecord | null {
    const filePath = this.traceFilePath(traceId)

    if (!fs.existsSync(filePath)) {
      return null
    }

    try {
      const raw = fs.readFileSync(filePath, 'utf-8')
      const parsed: unknown = JSON.parse(raw)

      if (!validateTraceRecord(parsed)) {
        return null
      }

      return parsed
    } catch {
      return null
    }
  }

  list(): TraceRecord[] {
    if (!fs.existsSync(this.storageDir)) {
      return []
    }

    const entries = fs.readdirSync(this.storageDir)
    const records: TraceRecord[] = []

    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue

      const traceId = entry.slice(0, -5)
      const record = this.load(traceId)
      if (record !== null) {
        records.push(record)
      }
    }

    return records
  }

  delete(traceId: string): boolean {
    const filePath = this.traceFilePath(traceId)

    if (!fs.existsSync(filePath)) {
      return false
    }

    fs.unlinkSync(filePath)
    return true
  }

  findByRevision(revision: string): TraceRecord[] {
    return this.list().filter(
      (record) => record.vcs !== undefined && record.vcs.revision === revision
    )
  }

  findByFile(filePath: string): TraceRecord[] {
    const normalized = filePath.replace(/\\/g, '/')

    return this.list().filter((record) =>
      record.files.some((f) => {
        const tracePath = f.path.replace(/\\/g, '/')
        return tracePath === normalized
      })
    )
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private traceFilePath(traceId: string): string {
    return path.join(this.storageDir, `${traceId}.json`)
  }

  private ensureStorageDir(): void {
    if (!fs.existsSync(this.storageDir)) {
      fs.mkdirSync(this.storageDir, { recursive: true })
    }
  }
}
