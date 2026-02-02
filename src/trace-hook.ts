import { execSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';

import type {
  TraceRecord,
  Conversation,
  Contributor,
  FileTrace,
  Range,
  VCSInfo,
  ToolInfo,
} from './trace-store';
import {
  TraceStore,
  computeContentHash,
  createContributor,
  createRange,
  AGENT_TRACE_VERSION,
  CLAUDE_CODE_TOOL,
} from './trace-store';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface TraceHookOptions {
  readonly storageDir?: string;
  readonly toolName?: string;
  readonly toolVersion?: string;
  readonly modelId?: string;
  readonly conversationUrl?: string;
  readonly autoCapture?: boolean;
}

const DEFAULT_OPTIONS: Required<TraceHookOptions> = {
  storageDir: '.agent-trace',
  toolName: 'claude-code',
  toolVersion: '1.0.0',
  modelId: '',
  conversationUrl: '',
  autoCapture: true,
};

// ---------------------------------------------------------------------------
// Git Integration Functions
// ---------------------------------------------------------------------------

function execGit(args: string, cwd?: string): string | null {
  try {
    const result = execSync(`git ${args}`, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(cwd ? { cwd } : {}),
    });
    return result.trim();
  } catch {
    return null;
  }
}

export function getGitRoot(): string | null {
  return execGit('rev-parse --show-toplevel');
}

export function getCurrentRevision(): string | null {
  return execGit('rev-parse HEAD');
}

export function getChangedFiles(fromRevision?: string): string[] {
  const ref = fromRevision ?? 'HEAD';
  const output = execGit(`diff --name-only ${ref}`);
  if (output === null || output === '') {
    return [];
  }
  return output.split('\n').filter(Boolean);
}

export function getStagedFiles(): string[] {
  const output = execGit('diff --cached --name-only');
  if (output === null || output === '') {
    return [];
  }
  return output.split('\n').filter(Boolean);
}

export function getChangedLineRanges(
  filePath: string,
  fromRevision?: string,
): Array<{ start: number; end: number }> {
  const ref = fromRevision ?? 'HEAD';
  const output = execGit(`diff -U0 ${ref} -- "${filePath}"`);
  if (output === null || output === '') {
    return [];
  }
  return parseHunkHeaders(output);
}

export function getFileContent(
  filePath: string,
  revision?: string,
): string | null {
  if (revision) {
    // Normalise Windows path separators for git
    const gitPath = filePath.replace(/\\/g, '/');
    return execGit(`show ${revision}:${gitPath}`);
  }
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Diff Parser
// ---------------------------------------------------------------------------

/**
 * Parse `@@ -old_start,old_count +new_start,new_count @@` hunk headers from
 * a single-file diff and return added line ranges.
 */
function parseHunkHeaders(
  diffOutput: string,
): Array<{ start: number; end: number }> {
  const hunkRe = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,(\d+))?\s+@@/gm;
  const ranges: Array<{ start: number; end: number }> = [];
  let match: RegExpExecArray | null;

  while ((match = hunkRe.exec(diffOutput)) !== null) {
    const start = parseInt(match[1], 10);
    const count = match[2] !== undefined ? parseInt(match[2], 10) : 1;
    if (count === 0) {
      // Pure deletion hunk, no added lines
      continue;
    }
    ranges.push({ start, end: start + count - 1 });
  }

  return consolidateRanges(ranges);
}

/**
 * Parse a full unified diff (potentially spanning multiple files) into a
 * mapping of file path to added-line ranges.
 */
export function parseUnifiedDiff(
  diffOutput: string,
): Map<string, Array<{ start: number; end: number }>> {
  const result = new Map<string, Array<{ start: number; end: number }>>();
  if (!diffOutput) {
    return result;
  }

  // Split on diff headers: "diff --git a/... b/..."
  const fileSections = diffOutput.split(/^diff --git /m);

  for (const section of fileSections) {
    if (!section.trim()) {
      continue;
    }

    // Extract the b-side file path from the first line
    // Format: "a/path b/path\n..."
    const headerLine = section.split('\n')[0];
    const bPathMatch = headerLine.match(/\sb\/(.+)$/);
    if (!bPathMatch) {
      continue;
    }
    const filePath = bPathMatch[1];

    const ranges = parseHunkHeaders(section);
    if (ranges.length > 0) {
      result.set(filePath, ranges);
    }
  }

  return result;
}

/**
 * Merge adjacent or overlapping ranges into consolidated ranges.
 */
function consolidateRanges(
  ranges: ReadonlyArray<{ start: number; end: number }>,
): Array<{ start: number; end: number }> {
  if (ranges.length === 0) {
    return [];
  }

  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [{ ...sorted[0] }];

  for (let i = 1; i < sorted.length; i++) {
    const current = sorted[i];
    const last = merged[merged.length - 1];

    if (current.start <= last.end + 1) {
      // Overlapping or adjacent - extend without mutation
      merged[merged.length - 1] = {
        start: last.start,
        end: Math.max(last.end, current.end),
      };
    } else {
      merged.push({ ...current });
    }
  }

  return merged;
}

// ---------------------------------------------------------------------------
// TraceHook Class
// ---------------------------------------------------------------------------

export class TraceHook {
  private readonly store: TraceStore;
  private currentTrace: TraceRecord | null;
  private pendingChanges: Map<string, Conversation[]>;
  private readonly options: Required<TraceHookOptions>;
  private initialRevision: string | null;

  constructor(options?: TraceHookOptions) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.store = new TraceStore(this.options.storageDir);
    this.currentTrace = null;
    this.pendingChanges = new Map();
    this.initialRevision = null;
  }

  // -----------------------------------------------------------------------
  // Lifecycle Methods
  // -----------------------------------------------------------------------

  onSessionStart(): TraceRecord {
    this.initialRevision = getCurrentRevision();

    const revision = this.initialRevision;
    const trace = this.store.createTrace({
      vcs: revision ? { type: 'git', revision } : undefined,
      tool: { name: this.options.toolName, version: this.options.toolVersion },
    });

    this.currentTrace = trace;
    this.pendingChanges = new Map();
    return { ...trace };
  }

  onFileChange(filePath: string, _content?: string): void {
    if (!this.currentTrace) {
      return;
    }

    const normalizedPath = normalizePath(filePath);
    const ranges = getChangedLineRanges(filePath, this.initialRevision ?? undefined);

    if (ranges.length === 0) {
      return;
    }

    const fileContent = _content ?? getFileContent(filePath) ?? '';
    const lines = fileContent.split('\n');

    const conversation = buildConversation(
      ranges,
      lines,
      this.options.modelId,
      this.options.conversationUrl || undefined,
    );

    const existing = this.pendingChanges.get(normalizedPath) ?? [];
    this.pendingChanges = new Map(this.pendingChanges);
    this.pendingChanges.set(normalizedPath, [...existing, conversation]);
  }

  onFileWrite(filePath: string, fullContent: string): void {
    if (!this.currentTrace) {
      return;
    }

    const normalizedPath = normalizePath(filePath);
    const lines = fullContent.split('\n');
    const totalLines = lines.length;

    const ranges: Array<{ start: number; end: number }> =
      totalLines > 0 ? [{ start: 1, end: totalLines }] : [];

    const conversation = buildConversation(
      ranges,
      lines,
      this.options.modelId,
      this.options.conversationUrl || undefined,
    );

    const existing = this.pendingChanges.get(normalizedPath) ?? [];
    this.pendingChanges = new Map(this.pendingChanges);
    this.pendingChanges.set(normalizedPath, [...existing, conversation]);
  }

  onFileEdit(
    filePath: string,
    startLine: number,
    endLine: number,
    newContent: string,
  ): void {
    if (!this.currentTrace) {
      return;
    }

    const normalizedPath = normalizePath(filePath);
    const lines = newContent.split('\n');
    const ranges: Array<{ start: number; end: number }> = [
      { start: startLine, end: endLine },
    ];

    const conversation = buildConversation(
      ranges,
      lines,
      this.options.modelId,
      this.options.conversationUrl || undefined,
    );

    const existing = this.pendingChanges.get(normalizedPath) ?? [];
    this.pendingChanges = new Map(this.pendingChanges);
    this.pendingChanges.set(normalizedPath, [...existing, conversation]);
  }

  onSessionEnd(): TraceRecord | null {
    if (!this.currentTrace) {
      return null;
    }

    this.flush();

    const finalTrace = { ...this.currentTrace };
    this.store.save(finalTrace);
    this.currentTrace = null;
    this.pendingChanges = new Map();
    return finalTrace;
  }

  // -----------------------------------------------------------------------
  // Query Methods
  // -----------------------------------------------------------------------

  getCurrentTrace(): TraceRecord | null {
    return this.currentTrace ? { ...this.currentTrace } : null;
  }

  getAttributionForFile(filePath: string): Conversation[] {
    const normalizedPath = normalizePath(filePath);

    // Check pending changes first
    const pending = this.pendingChanges.get(normalizedPath) ?? [];

    // Check current trace file attributions
    const traceConversations: Conversation[] = [];
    if (this.currentTrace) {
      for (const fileAttr of this.currentTrace.files) {
        if (normalizePath(fileAttr.path) === normalizedPath) {
          traceConversations.push(...fileAttr.conversations);
        }
      }
    }

    return [...traceConversations, ...pending];
  }

  getAttributionForLine(
    filePath: string,
    line: number,
  ): Contributor | null {
    const conversations = this.getAttributionForFile(filePath);

    for (const conversation of conversations) {
      for (const range of conversation.ranges) {
        if (line >= range.start_line && line <= range.end_line) {
          return range.contributor ?? conversation.contributor ?? null;
        }
      }
    }

    return null;
  }

  // -----------------------------------------------------------------------
  // Batch Operations
  // -----------------------------------------------------------------------

  captureCommit(revision?: string): TraceRecord {
    const rev = revision ?? 'HEAD';
    const parentRef = `${rev}~1`;

    const diffOutput = execGit(`diff ${parentRef} ${rev}`) ?? '';
    const fileRanges = parseUnifiedDiff(diffOutput);
    const commitSha = execGit(`rev-parse ${rev}`);

    const trace = this.store.createTrace({
      vcs: commitSha ? { type: 'git', revision: commitSha } : undefined,
      tool: { name: this.options.toolName, version: this.options.toolVersion },
    });

    const files: FileTrace[] = [];

    for (const [filePath, ranges] of fileRanges) {
      const content = getFileContent(filePath, rev);
      const lines = content ? content.split('\n') : [];

      const conversation = buildConversation(
        ranges,
        lines,
        this.options.modelId,
        this.options.conversationUrl || undefined,
      );

      files.push({
        path: filePath,
        conversations: [conversation],
      });
    }

    const finalTrace: TraceRecord = { ...trace, files };
    this.store.save(finalTrace);
    return finalTrace;
  }

  flush(): void {
    if (!this.currentTrace) {
      return;
    }

    if (this.pendingChanges.size === 0) {
      return;
    }

    const existingFiles = [...this.currentTrace.files];

    for (const [filePath, conversations] of this.pendingChanges) {
      const existingIndex = existingFiles.findIndex(
        (f) => normalizePath(f.path) === filePath,
      );

      if (existingIndex >= 0) {
        const existing = existingFiles[existingIndex];
        existingFiles[existingIndex] = {
          ...existing,
          conversations: [...existing.conversations, ...conversations],
        };
      } else {
        existingFiles.push({
          path: filePath,
          conversations: [...conversations],
        });
      }
    }

    this.currentTrace = {
      ...this.currentTrace,
      files: existingFiles,
    };

    this.pendingChanges = new Map();
  }
}

// ---------------------------------------------------------------------------
// Hook Registration (Claude Code Integration)
// ---------------------------------------------------------------------------

export function createPostToolUseHook(hook: TraceHook): {
  event: string;
  handler: (toolName: string, filePath: string, content?: string) => void;
} {
  return {
    event: 'PostToolUse',
    handler: (toolName: string, filePath: string, content?: string): void => {
      if (toolName === 'Write') {
        if (content !== undefined) {
          hook.onFileWrite(filePath, content);
        } else {
          hook.onFileChange(filePath);
        }
      } else if (toolName === 'Edit') {
        hook.onFileChange(filePath, content);
      }
    },
  };
}

export function createStopHook(hook: TraceHook): {
  event: string;
  handler: () => TraceRecord | null;
} {
  return {
    event: 'Stop',
    handler: (): TraceRecord | null => {
      return hook.onSessionEnd();
    },
  };
}

// ---------------------------------------------------------------------------
// Convenience Factory
// ---------------------------------------------------------------------------

export function createTraceHook(
  options?: Partial<TraceHookOptions>,
): TraceHook {
  return new TraceHook(options);
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

function generateId(): string {
  return crypto.randomUUID();
}

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function buildConversation(
  ranges: ReadonlyArray<{ start: number; end: number }>,
  lines: ReadonlyArray<string>,
  modelId: string,
  conversationUrl?: string,
): Conversation {
  const traceRanges: Range[] = ranges.map((range) => {
    const rangeLines = lines.slice(range.start - 1, range.end);
    const content = rangeLines.join('\n');
    return createRange(range.start, range.end, content);
  });

  return {
    ...(conversationUrl ? { url: conversationUrl } : {}),
    contributor: createContributor('ai', modelId || undefined),
    ranges: traceRanges,
  };
}
