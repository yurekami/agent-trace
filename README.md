# Agent Trace

**A TypeScript reference implementation of the Agent Trace v0.1.0 specification for tracking AI-generated code contributions.**

## What is Agent Trace?

Agent Trace is an open, vendor-neutral specification for recording AI contributions alongside human authorship in version-controlled codebases. As AI agents write more code, understanding what came from AI versus humans becomes critical. This implementation provides a storage layer and hook system designed for Claude Code integration.

Supported by: Cursor, Cloudflare, Vercel, Cognition (Devin), Google Jules, Amp, OpenCode, Cline, Amplitude, git-ai, Tapes.

## Features

- **Full v0.1.0 Compliance**: Complete implementation of the Agent Trace v0.1.0 schema
- **Line-Range Attribution**: Precise tracking with MurmurHash3 content hashing
- **Git Integration**: Automatic diff parsing and revision tracking
- **Claude Code Hooks**: PostToolUse and Stop event registration for seamless integration
- **Runtime Validation**: Schema validation with detailed type guards
- **Zero Dependencies**: No external runtime dependencies required
- **Immutable Data**: All data structures follow immutable patterns
- **Cross-Platform**: Path normalization for Windows and Unix systems

## Installation

```bash
git clone https://github.com/yurekami/agent-trace.git
cd agent-trace
npm install
```

## Quick Start

### Basic Usage

```typescript
import { TraceStore, CLAUDE_CODE_TOOL, createContributor, createRange } from './src/trace-store'

// Create a store
const store = new TraceStore('.agent-trace')

// Create a trace record
const trace = store.createTrace({
  vcs: { type: 'git', revision: 'a1b2c3d4...' },
  tool: CLAUDE_CODE_TOOL,
})

// Add file attribution
const updated = store.addConversation(trace.id, 'src/utils.ts', {
  url: 'https://api.example.com/conversations/abc',
  contributor: createContributor('ai', 'anthropic/claude-opus-4-5-20251101'),
  ranges: [
    createRange(10, 25, 'function parse() { ... }'),
    createRange(30, 45),
  ],
})

// Save to disk
store.save(updated)
```

### Claude Code Integration

```typescript
import { createTraceHook, createPostToolUseHook, createStopHook } from './src/trace-hook'

const hook = createTraceHook({
  modelId: 'anthropic/claude-opus-4-5-20251101',
  conversationUrl: 'https://api.example.com/conversations/abc',
})

// Start tracking
hook.onSessionStart()

// Register hooks for Claude Code
const postToolHook = createPostToolUseHook(hook)  // captures Write/Edit events
const stopHook = createStopHook(hook)              // flushes on session end

// Record changes as they happen
hook.onFileWrite('src/new-file.ts', 'const x = 1\n')
hook.onFileEdit('src/existing.ts', 10, 15, 'updated code\n')

// Query attribution
const conversations = hook.getAttributionForFile('src/new-file.ts')
const contributor = hook.getAttributionForLine('src/existing.ts', 12)

// End session (auto-saves trace)
const finalTrace = hook.onSessionEnd()
```

## API Reference

### TraceStore

Core persistence layer for trace records.

| Method | Description |
|--------|-------------|
| `createTrace(options?)` | Create a new trace record with auto-generated UUID and timestamp |
| `addFileTrace(traceId, file)` | Add a file trace to an existing record |
| `addConversation(traceId, filePath, conversation)` | Add a conversation to a file in a trace |
| `save(trace)` | Persist trace to `.agent-trace/{id}.json` |
| `load(traceId)` | Load trace from disk by ID |
| `list()` | List all stored traces |
| `delete(traceId)` | Remove a trace by ID |
| `findByRevision(revision)` | Find all traces for a git commit |
| `findByFile(filePath)` | Find all traces that touch a file |

### TraceHook

Session lifecycle and file tracking for Claude Code integration.

| Method | Description |
|--------|-------------|
| `onSessionStart()` | Start tracking, capture initial git revision |
| `onFileChange(path, content?)` | Record file change with git diff line ranges |
| `onFileWrite(path, content)` | Record full file write (all lines attributed to AI) |
| `onFileEdit(path, start, end, content)` | Record partial edit with specific range |
| `onSessionEnd()` | Flush pending changes, save trace, return final record |
| `captureCommit(revision?)` | Create trace for a full commit |
| `getAttributionForFile(path)` | Get all conversations for a file |
| `getAttributionForLine(path, line)` | Find contributor for a specific line |
| `getCurrentTrace()` | Get the current active trace |

### Helper Functions

| Function | Description |
|----------|-------------|
| `computeContentHash(content)` | Generate MurmurHash3 hash as `murmur3:{hex}` |
| `createContributor(type, modelId?)` | Create a Contributor object |
| `createRange(start, end, content?, contributor?)` | Create a Range with optional content hash |
| `validateTraceRecord(record)` | Runtime type guard for trace records |
| `createTraceHook(options?)` | Factory function to create a TraceHook instance |

### Git Integration Functions

| Function | Description |
|----------|-------------|
| `getGitRoot()` | Get the root directory of the git repository |
| `getCurrentRevision()` | Get the current HEAD commit SHA |
| `getChangedFiles(fromRevision?)` | List files changed since a revision |
| `getStagedFiles()` | List files in the git staging area |
| `getChangedLineRanges(filePath, fromRevision?)` | Get line ranges changed in a file |
| `getFileContent(filePath, revision?)` | Get file content from disk or git history |
| `parseUnifiedDiff(diffOutput)` | Parse unified diff into file/range mapping |

## Example Trace Record

A minimal valid Agent Trace record stored in `.agent-trace/{id}.json`:

```json
{
  "version": "0.1.0",
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "timestamp": "2026-01-25T10:00:00Z",
  "tool": { "name": "claude-code", "version": "1.0.0" },
  "files": [
    {
      "path": "src/app.ts",
      "conversations": [
        {
          "url": "https://api.example.com/conversations/abc",
          "contributor": {
            "type": "ai",
            "model_id": "anthropic/claude-opus-4-5-20251101"
          },
          "ranges": [
            { "start_line": 1, "end_line": 50, "content_hash": "murmur3:9f2e8a1b" }
          ]
        }
      ]
    }
  ]
}
```

## Specification

This reference implementation adheres to the **Agent Trace v0.1.0** open specification (RFC). For the complete specification, visit https://agent-trace.dev.

### Key Specification Points

- **Contributor Types**: `human`, `ai`, `mixed`, `unknown`
- **Model IDs**: Follow the [models.dev](https://models.dev) convention (e.g., `provider/model-name`)
- **VCS Support**: `git`, `jj`, `hg`, `svn`
- **MIME Type**: `application/vnd.agent-trace.record+json`
- **Line Numbering**: 1-indexed
- **Content Hashing**: MurmurHash3 (32-bit)

## Data Persistence

Traces are stored as individual JSON files in the `.agent-trace/` directory (configurable):

```
.agent-trace/
├── 550e8400-e29b-41d4-a716-446655440000.json
├── 660e8400-e29b-41d4-a716-446655440001.json
└── ...
```

Each file is a complete, self-contained Agent Trace record. This structure allows:

- Easy distribution and archival
- Simple versioning and audit trails
- Integration with git (e.g., `.gitignore` or commit to history)
- Parallel writes without contention

## License

MIT
