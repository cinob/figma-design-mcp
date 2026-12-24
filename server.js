#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod/v4';
import { cachedOpenCli } from './cache.js';
import { applyClassificationOverride, classifyDesign, NON_IMPLEMENTATION_PURPOSES, renderIndexMarkdown } from './classify.js';
import { detectWorkspace, formatTreePayload } from './adapters/figma/shared.js';

const require = createRequire(import.meta.url);
const toolDir = dirname(fileURLToPath(import.meta.url));
const opencliMain = require.resolve('@jackwener/opencli');
const OUTPUT_LIMIT = 25 * 1024 * 1024;
const FIGMA_DIR = '.figma-mcp';
const SENSITIVE_KEY_RE = /(^|[_-])(access[_-]?token|api[_-]?key|authorization|client[_-]?secret|cookie|cookies|credential|credentials|csrf|jwt|password|private[_-]?key|refresh[_-]?token|secret|session|token|figma[_-]?token|x-figma-token)([_-]|$)/i;

const server = new McpServer({
  name: 'figma-design-mcp',
  version: '1.3.0',
});

function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function sanitizeUrl(value) {
  try {
    const url = new URL(String(value));
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return stripAnsi(String(value));
  }
}

function redactText(value) {
  return stripAnsi(String(value))
    .replace(/figd_[A-Za-z0-9_-]{20,}/g, '[REDACTED_FIGMA_TOKEN]')
    .replace(/https?:\/\/[^\s"'<>]+/g, (match) => sanitizeUrl(match))
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED_JWT]')
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/ig, '$1[REDACTED]')
    .replace(/(cookie\s*[:=]\s*)[^\n]+/ig, '$1[REDACTED]')
    .replace(/\b(access[_-]?token|api[_-]?key|authorization|client[_-]?secret|csrf|jwt|password|refresh[_-]?token|secret|session|token|figma[_-]?token|x-figma-token)\s*[:=]\s*[^\s,;&"'<>]+/ig, '$1=[REDACTED]');
}

function redactData(value, key = '') {
  if (SENSITIVE_KEY_RE.test(key)) return '[REDACTED]';
  if (Array.isArray(value)) return value.map((item) => redactData(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [entryKey, redactData(entryValue, entryKey)]),
    );
  }
  if (typeof value === 'string') {
    if (/url$/i.test(key) || /^url$/i.test(key)) return sanitizeUrl(value);
    return redactText(value);
  }
  return value;
}

function extractJson(output) {
  const clean = stripAnsi(output).trim();
  if (!clean) throw new Error('OpenCLI returned empty stdout');

  try {
    return JSON.parse(clean);
  } catch {}

  const starts = [];
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === '[' || clean[i] === '{') starts.push(i);
  }

  for (const start of starts) {
    const stack = [];
    let inString = false;
    let escaped = false;

    for (let i = start; i < clean.length; i++) {
      const ch = clean[i];

      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
        continue;
      }

      if (ch === '[' || ch === '{') {
        stack.push(ch);
        continue;
      }

      if (ch === ']' || ch === '}') {
        const open = stack.pop();
        if ((ch === ']' && open !== '[') || (ch === '}' && open !== '{')) break;
        if (stack.length === 0) {
          const candidate = clean.slice(start, i + 1);
          try {
            return JSON.parse(candidate);
          } catch {
            break;
          }
        }
      }
    }
  }

  throw new Error(`Could not parse JSON from OpenCLI stdout: ${redactText(clean.slice(0, 500))}`);
}

function runOpenCli(command, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const cliArgs = [opencliMain, 'figma', command, ...args, '-f', 'json'];

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, cliArgs, {
      cwd: toolDir,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let outputSize = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new Error(`opencli figma ${command} timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);

    function append(which, chunk) {
      outputSize += chunk.length;
      if (outputSize > OUTPUT_LIMIT) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          child.kill('SIGTERM');
          reject(new Error(`opencli figma ${command} output exceeded ${OUTPUT_LIMIT} bytes`));
        }
        return;
      }
      if (which === 'stdout') stdout += chunk;
      else stderr += chunk;
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => append('stdout', chunk));
    child.stderr.on('data', (chunk) => append('stderr', chunk));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      if (code !== 0) {
        const details = [
          `opencli figma ${command} failed${signal ? ` with signal ${signal}` : ` with exit code ${code}`}`,
          stderr.trim() ? `stderr: ${redactText(stderr.trim().slice(0, 1000))}` : null,
          stdout.trim() ? `stdout: ${redactText(stdout.trim().slice(0, 1000))}` : null,
        ].filter(Boolean).join('\n');
        reject(new Error(details));
        return;
      }

      try {
        resolve(extractJson(stdout));
      } catch (error) {
        reject(error);
      }
    });
  });
}

function runCachedOpenCli(command, args, workspaceDir, refresh, options) {
  const workspace = resolveWorkspaceDir(workspaceDir || process.cwd());
  return cachedOpenCli({
    workspace, toolDir, command, args, refresh,
    run: () => runOpenCli(command, args, options),
    sanitize: redactData,
  });
}

function jsonResponse(result) {
  const clean = redactData(result);
  const pretty = JSON.stringify(clean, null, 2);
  const text = pretty.length > 30_000 ? JSON.stringify(clean) : pretty;
  return {
    content: [
      {
        type: 'text',
        text,
      },
    ],
  };
}

function treeJsonResponse(tree, wrapper = null) {
  const text = formatTreePayload(redactData(tree), {
    wrapper: wrapper ? redactData(wrapper) : null,
  });
  return {
    content: [{ type: 'text', text }],
  };
}

function buildTreeCliArgs({
  url,
  frame,
  withStyle,
  styleMode,
  styleType,
  workspace,
  maxDepth,
  defaultMaxDepth,
  collapseVectors,
  includeAnnotations,
  token,
}) {
  const effectiveMaxDepth = maxDepth ?? defaultMaxDepth;
  const args = [
    url,
    '--max-depth', String(effectiveMaxDepth),
    '--style-type', styleType || 'auto',
    '--workspace', workspace,
  ];
  optionalStringArg(args, '--frame', frame);
  if (withStyle) args.push('--with-style');
  if (styleMode === 'full') args.push('--style-mode', 'full');
  if (collapseVectors === false) args.push('--expand-vectors');
  if (includeAnnotations) args.push('--include-annotations');
  optionalStringArg(args, '--token', token);
  return args;
}

function optionalStringArg(args, name, value) {
  if (value && String(value).trim()) args.push(name, String(value));
}

function resolveWorkspaceDir(workspaceDir) {
  if (!workspaceDir || !String(workspaceDir).trim()) {
    throw new Error('workspaceDir is required and must point to the real frontend project root.');
  }
  if (!isAbsolute(workspaceDir)) {
    throw new Error('workspaceDir must be an absolute path to the real frontend project root.');
  }
  return resolve(workspaceDir);
}

function figmaDirFor(workspaceDir) {
  return join(resolveWorkspaceDir(workspaceDir), FIGMA_DIR);
}

async function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`Failed to read JSON file ${filePath}: ${redactText(error.message)}`);
  }
}

async function writeJsonFile(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(redactData(data), null, 2)}\n`);
}

async function ensureJsonFile(filePath, data) {
  try {
    await readFile(filePath, 'utf8');
    return false;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await writeJsonFile(filePath, data);
    return true;
  }
}

function cleanString(value) {
  return redactText(value ?? '').trim();
}

function cleanStringList(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(cleanString).filter(Boolean))];
}

function normalizePagesResult(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.pages)) return result.pages;
  if (Array.isArray(result?.items)) return result.items;
  if (Array.isArray(result?.data)) return result.data;
  throw new Error('figma pages did not return an array.');
}

function catalogPathFor(workspaceDir) {
  return join(figmaDirFor(workspaceDir), 'catalog.json');
}

function aliasesPathFor(workspaceDir) {
  return join(figmaDirFor(workspaceDir), 'aliases.json');
}

function indexPathFor(workspaceDir) {
  return join(figmaDirFor(workspaceDir), 'index.md');
}

async function writeTextFile(filePath, text) {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, redactText(text));
}

function catalogFallback() {
  return {
    version: 1,
    updatedAt: null,
    sources: [],
    designs: [],
  };
}

function indexPreviousDesigns(designs = []) {
  const index = new Map();
  for (const design of designs) {
    for (const key of [design.id, design.url, design.name].filter(Boolean)) {
      index.set(key, design);
    }
  }
  return index;
}

function normalizeCatalogDesign(page, previous, now) {
  const cleanUrl = sanitizeUrl(page.url ?? '');
  const name = cleanString(page.name ?? 'Untitled');
  const type = cleanString(page.type ?? 'frame');
  const width = Math.round(Number(page.width) || 0);
  const height = Math.round(Number(page.height) || 0);
  const classification = applyClassificationOverride(
    classifyDesign({ name, type, width, height }),
    previous,
  );
  return {
    id: cleanString(page.id ?? page.fileKey ?? cleanUrl),
    name,
    type,
    url: cleanUrl,
    fileKey: cleanString(page.fileKey ?? ''),
    parentId: cleanString(page.parentId ?? ''),
    width,
    height,
    purpose: classification.purpose,
    platform: classification.platform,
    theme: classification.theme,
    state: classification.state,
    group: classification.group,
    confidence: classification.confidence,
    classificationReason: classification.reason,
    classificationSource: classification.classificationSource,
    aliases: cleanStringList(previous?.aliases),
    tags: cleanStringList(previous?.tags),
    lastSyncedAt: now,
  };
}

function normalizeAliasEntries(aliases) {
  if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases)) return [];
  return Object.entries(aliases).flatMap(([from, to]) => {
    const targets = Array.isArray(to) ? to : [to];
    return targets.map((target) => ({
      from: cleanString(from),
      to: cleanString(target),
    })).filter((entry) => entry.from && entry.to);
  });
}

function normalizeForSearch(value) {
  return String(value ?? '').trim().toLowerCase();
}

function designSummary(design) {
  return {
    id: design.id,
    name: design.name,
    type: design.type,
    url: design.url,
    fileKey: design.fileKey,
    parentId: design.parentId,
    width: design.width ?? 0,
    height: design.height ?? 0,
    purpose: design.purpose ?? '',
    platform: design.platform ?? '',
    theme: design.theme ?? '',
    state: design.state ?? '',
    group: design.group ?? '',
    confidence: design.confidence ?? '',
    classificationSource: design.classificationSource ?? 'auto',
    aliases: design.aliases ?? [],
    tags: design.tags ?? [],
    lastSyncedAt: design.lastSyncedAt,
  };
}

function calculateMatchScore(exact, aliasMatch) {
  if (exact) {
    return { score: 100, matchReason: 'exact' };
  }
  if (aliasMatch) {
    return { score: 80, matchReason: 'alias-map' };
  }
  return { score: 50, matchReason: 'contains' };
}

function searchCatalog(catalog, aliases, query, filters = {}) {
  const purposeFilter = cleanString(filters.purpose ?? '');
  const platformFilter = cleanString(filters.platform ?? '');
  const themeFilter = cleanString(filters.theme ?? '');
  const groupFilter = normalizeForSearch(filters.group ?? '');
  const includeExcluded = filters.includeExcluded === true || Boolean(purposeFilter);
  const q = normalizeForSearch(query);
  const aliasEntries = normalizeAliasEntries(aliases);
  const aliasTargets = new Set(
    aliasEntries
      .filter((entry) => normalizeForSearch(entry.from).includes(q) || normalizeForSearch(entry.to).includes(q))
      .map((entry) => normalizeForSearch(entry.to)),
  );

  return (catalog.designs ?? [])
    .map((design) => {
      if (purposeFilter && design.purpose !== purposeFilter) return null;
      if (platformFilter && design.platform !== platformFilter) return null;
      if (themeFilter && design.theme !== themeFilter) return null;
      if (groupFilter && normalizeForSearch(design.group ?? '') !== groupFilter) return null;
      const fields = [
        design.id,
        design.name,
        design.url,
        design.fileKey,
        design.group,
        ...(design.aliases ?? []),
        ...(design.tags ?? []),
      ].filter(Boolean);
      const normalizedFields = fields.map(normalizeForSearch);
      const exact = normalizedFields.some((field) => field === q);
      const includes = normalizedFields.some((field) => field.includes(q));
      const aliasMatch = aliasTargets.has(normalizeForSearch(design.name))
        || (design.aliases ?? []).some((alias) => aliasTargets.has(normalizeForSearch(alias)))
        || aliasTargets.has(normalizeForSearch(design.id));

      if (!exact && !includes && !aliasMatch) return null;
      // Spec/style-guide/archived frames are not implementation targets:
      // hide them from fuzzy search unless explicitly included. An exact
      // name match still returns them so they stay reachable on purpose.
      if (!includeExcluded && !exact && NON_IMPLEMENTATION_PURPOSES.includes(design.purpose)) return null;
      return {
        ...calculateMatchScore(exact, aliasMatch),
        ...designSummary(design),
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

async function readWorkspaceCatalog(workspaceDir) {
  return readJsonFile(catalogPathFor(workspaceDir), catalogFallback());
}

async function readWorkspaceAliases(workspaceDir) {
  return readJsonFile(aliasesPathFor(workspaceDir), {});
}

// -------------------------------------------------------------
// MCP Tools Registration
// -------------------------------------------------------------

server.registerTool('figma_get_design', {
  title: 'Get Figma design metadata',
  description: 'Return design metadata (title, page count, frame count, thumbnail) for a Figma design URL or fileKey.',
  inputSchema: {
    url: z.string().min(1).describe('Figma design URL (e.g. https://www.figma.com/design/:fileKey/...) or fileKey'),
    token: z.string().optional().describe('Optional Figma Personal Access Token'),
  },
}, async ({ url, token }) => {
  const args = [url];
  optionalStringArg(args, '--token', token);
  const result = await runOpenCli('design', args);
  return jsonResponse(result);
});

server.registerTool('figma_list_layers', {
  title: 'List Figma layers',
  description: 'Return flattened layer data from a Figma design URL or frame, with optional type and name filtering.',
  inputSchema: {
    url: z.string().min(1).describe('Figma design URL or fileKey'),
    frame: z.string().optional().describe('Optional frame/page ID or name filter (e.g. 1:2)'),
    types: z.array(z.string().min(1)).optional().describe('Optional node type filter (e.g. ["INSTANCE", "COMPONENT", "TEXT"])'),
    query: z.string().optional().describe('Optional case-insensitive layer name keyword filter'),
    limit: z.number().int().min(1).max(5000).default(50).describe('Maximum layers to return'),
    token: z.string().optional().describe('Optional Figma Personal Access Token'),
  },
}, async ({ url, frame, types, query, limit, token }) => {
  const args = [url, '--limit', String(limit ?? 50)];
  optionalStringArg(args, '--frame', frame);
  if (Array.isArray(types) && types.length > 0) {
    args.push('--types', types.map((t) => t.trim()).filter(Boolean).join(','));
  }
  optionalStringArg(args, '--query', query);
  optionalStringArg(args, '--token', token);
  const result = await runOpenCli('layers', args);
  return jsonResponse(result);
});

server.registerTool('figma_list_pages', {
  title: 'List Figma pages or project files',
  description: 'Return pages/frames in a Figma file, or all files in a Figma project.',
  inputSchema: {
    url: z.string().min(1).describe('Figma design URL or project URL'),
    limit: z.number().int().min(1).max(2000).default(500).describe('Maximum items to return'),
    token: z.string().optional().describe('Optional Figma Personal Access Token'),
  },
}, async ({ url, limit, token }) => {
  const args = [url, '--limit', String(limit ?? 500)];
  optionalStringArg(args, '--token', token);
  const result = await runOpenCli('pages', args);
  return jsonResponse(result);
});

server.registerTool('figma_detect_workspace', {
  title: 'Detect frontend workspace stack and styling engine',
  description: 'Inspect the target project root directory to automatically detect its frontend framework (Vue/Nuxt/React/uni-app/Svelte) and styling solution (UnoCSS/Tailwind/CSS).',
  inputSchema: {
    workspaceDir: z.string().min(1).describe('Absolute path to the real frontend project root'),
  },
}, async ({ workspaceDir }) => {
  const workspace = resolveWorkspaceDir(workspaceDir);
  const detected = detectWorkspace(workspace);
  return jsonResponse(detected);
});

server.registerTool('figma_get_node_style', {
  title: 'Get Figma node style, CSS declarations, and utility classes',
  description: 'Return normalized style data, standard CSS property declarations, and framework-adaptive utility classes (UnoCSS/Tailwind) for one or more nodes in a Figma file.',
  inputSchema: {
    url: z.string().min(1).describe('Figma design URL or fileKey'),
    node: z.string().min(1).optional().describe('Single Figma node ID, e.g. 1:2 or 1-2'),
    nodes: z.array(z.string().min(1)).optional().describe('Multiple Figma node IDs to fetch in one batch, e.g. ["1:2", "1:3"]'),
    styleType: z.enum(['auto', 'unocss', 'tailwind', 'css']).default('auto').describe('Styling engine: auto (detect from project workspace), unocss, tailwind, or standard css declarations'),
    workspaceDir: z.string().optional().describe('Absolute frontend project root for style detection and cache; defaults to the MCP server working directory'),
    includeAnnotations: z.boolean().default(false).describe('Include Dev Mode annotations on each node and its subtree'),
    refresh: z.boolean().default(false).describe('Fetch fresh data instead of using the local one-hour cache'),
    token: z.string().optional().describe('Optional Figma Personal Access Token'),
  },
}, async ({ url, node, nodes, styleType, workspaceDir, includeAnnotations, refresh, token }) => {
  const uniqueNodes = [...new Set(
    [node, ...(nodes ?? [])].map((n) => String(n ?? '').trim()).filter(Boolean),
  )];
  if (uniqueNodes.length === 0) {
    throw new Error('Either "node" or "nodes" must be provided.');
  }

  const workspace = resolveWorkspaceDir(workspaceDir || process.cwd());
  const args = [url];
  if (uniqueNodes.length === 1 && !(Array.isArray(nodes) && nodes.length > 0)) {
    args.push('--node', uniqueNodes[0]);
  } else {
    args.push('--nodes', uniqueNodes.join(','));
  }
  args.push('--style-type', styleType || 'auto');
  optionalStringArg(args, '--workspace', workspace);
  if (includeAnnotations) args.push('--include-annotations');
  optionalStringArg(args, '--token', token);
  const result = await runCachedOpenCli('style', args, workspace, refresh);
  return jsonResponse(result);
});

server.registerTool('figma_get_tree', {
  title: 'Get Figma layer tree with adaptive styles',
  description: 'Return the Figma layer tree (with automatic size guard/skeleton fallback on oversized responses), optionally including compact or full style data for nodes.',
  inputSchema: {
    url: z.string().min(1).describe('Figma design URL or fileKey'),
    frame: z.string().optional().describe('Optional frame/page ID or name filter (e.g. 1:2)'),
    withStyle: z.boolean().default(false).describe('Include normalized style data, CSS declarations, and adaptive classes for nodes'),
    styleMode: z.enum(['compact', 'full']).optional().describe('Style detail when withStyle is true: compact (default, omits nulls/duplicates) or full'),
    styleType: z.enum(['auto', 'unocss', 'tailwind', 'css']).default('auto').describe('Styling engine: auto, unocss, tailwind, or standard css declarations'),
    workspaceDir: z.string().optional().describe('Absolute frontend project root for style detection and cache; defaults to the MCP server working directory'),
    maxDepth: z.number().int().min(0).optional().describe('Maximum child depth (defaults to 99 when frame or URL node-id is specified, or 3 for whole-file requests)'),
    collapseVectors: z.boolean().default(true).describe('Collapse pure vector/icon subtrees into childCount + vectorCollapsed marker'),
    includeAnnotations: z.boolean().default(false).describe('Inline Dev Mode annotations present on fetched nodes'),
    platform: z.string().optional().describe('Pick the variant classified for this platform (PC/移动/通用) when several frames match'),
    theme: z.string().optional().describe('Pick the variant classified with this theme (亮/暗) when several frames match'),
    group: z.string().optional().describe('Only resolve frames in this business group'),
    allowNonImplementation: z.boolean().default(false).describe('Fetch the tree even when the match is classified as spec/style-guide/archived (说明/纯样式/废弃)'),
    refresh: z.boolean().default(false).describe('Fetch fresh data instead of using the local one-hour cache'),
    token: z.string().optional().describe('Optional Figma Personal Access Token'),
  },
}, async ({ url, frame, withStyle, styleMode, styleType, workspaceDir, maxDepth, collapseVectors, includeAnnotations, refresh, token }) => {
  const workspace = resolveWorkspaceDir(workspaceDir || process.cwd());
  const hasTargetNode = Boolean((frame && String(frame).trim()) || /[?&]node[-_]id=/.test(url));
  const args = buildTreeCliArgs({
    url,
    frame,
    withStyle,
    styleMode,
    styleType,
    workspace,
    maxDepth,
    defaultMaxDepth: hasTargetNode ? 99 : 3,
    collapseVectors,
    includeAnnotations,
    token,
  });
  const result = await runCachedOpenCli('tree', args, workspace, refresh, { timeoutMs: 180_000 });
  return treeJsonResponse(result);
});

server.registerTool('figma_extract_tokens', {
  title: 'Extract Figma design tokens',
  description: 'Extract reusable design tokens (colors, fontSizes, fontWeights, radii, spacing) from a Figma design URL.',
  inputSchema: {
    url: z.string().min(1).describe('Figma design URL or fileKey'),
    token: z.string().optional().describe('Optional Figma Personal Access Token'),
  },
}, async ({ url, token }) => {
  const args = [url];
  optionalStringArg(args, '--token', token);
  const result = await runOpenCli('tokens', args);
  return jsonResponse(result);
});

server.registerTool('figma_download_asset', {
  title: 'Download Figma asset',
  description: 'Download SVG/PNG/JPG renders or image fills from a specific Figma node ID.',
  inputSchema: {
    url: z.string().min(1).describe('Figma design URL or fileKey'),
    node: z.string().min(1).describe('Figma node ID, e.g. 1:2 or 1-2'),
    type: z.enum(['svg', 'png', 'jpg', 'pdf', 'image']).default('png').describe('Asset format: svg, png, jpg, pdf, or image fill'),
    scale: z.number().min(0.5).max(4).default(2).describe('Render scale multiplier (e.g. 1, 2, 3)'),
    name: z.string().optional().describe('Custom filename for the downloaded file'),
    out: z.string().optional().describe('Output directory or absolute path to save the file. Defaults to current directory.'),
    token: z.string().optional().describe('Optional Figma Personal Access Token'),
  },
}, async ({ url, node, type, scale, name, out, token }) => {
  const args = [url, '--node', node, '--type', type || 'png', '--scale', String(scale || 2)];
  optionalStringArg(args, '--name', name);
  optionalStringArg(args, '--out', out);
  optionalStringArg(args, '--token', token);
  const result = await runOpenCli('asset', args);
  return jsonResponse(result);
});

server.registerTool('figma_get_comments', {
  title: 'Get Figma comments with node pins and requirements',
  description: 'Return comments from a Figma design URL or fileKey, including message, user, resolved status, targeted node ID, and pin offset coordinates.',
  inputSchema: {
    url: z.string().min(1).describe('Figma design URL or fileKey'),
    node: z.string().optional().describe('Optional node ID to filter comments for a specific node (e.g. 1:2 or 1-2)'),
    unresolvedOnly: z.boolean().default(false).describe('Only return unresolved comments'),
    token: z.string().optional().describe('Optional Figma Personal Access Token'),
  },
}, async ({ url, node, unresolvedOnly, token }) => {
  const args = [url];
  optionalStringArg(args, '--node', node);
  if (unresolvedOnly) args.push('--unresolved-only');
  optionalStringArg(args, '--token', token);
  const result = await runOpenCli('comments', args);
  return jsonResponse(result);
});

server.registerTool('figma_get_annotations', {
  title: 'Get Figma Dev Mode annotations',
  description: 'Return Dev Mode annotations (designer notes and pinned properties) from a Figma design, grouped by node with nodeId, node name/type and layer path. An empty array means the file has no annotations.',
  inputSchema: {
    url: z.string().min(1).describe('Figma design URL or fileKey'),
    node: z.string().optional().describe('Only return annotations under this node ID (e.g. 1:2 or 1-2)'),
    token: z.string().optional().describe('Optional Figma Personal Access Token'),
  },
}, async ({ url, node, token }) => {
  const args = [url];
  optionalStringArg(args, '--node', node);
  optionalStringArg(args, '--token', token);
  const result = await runOpenCli('annotations', args, { timeoutMs: 180_000 });
  return jsonResponse(result);
});

server.registerTool('figma_sync_project', {
  title: 'Sync Figma project catalog',
  description: 'List Figma pages/frames/files, classify each frame (purpose/platform/theme/state/group from its name and size), and write .figma-mcp/catalog.json plus a grouped .figma-mcp/index.md into the real frontend workspace. Read index.md first to tell implementation pages from spec/style-guide frames and PC/mobile/light/dark variants before fetching trees.',
  inputSchema: {
    url: z.string().min(1).describe('Figma design or project URL'),
    workspaceDir: z.string().min(1).describe('Absolute path to the real frontend project root where .figma-mcp should be created'),
    name: z.string().optional().describe('Optional display name for this Figma source'),
    types: z.array(z.string()).optional().describe('Node types to include in catalog (e.g. ["frame", "page"]). Defaults to all.'),
    limit: z.number().int().min(1).max(2000).default(500).describe('Maximum items to return'),
    token: z.string().optional().describe('Optional Figma Personal Access Token'),
  },
}, async ({ url, workspaceDir, name, types, limit, token }) => {
  const workspace = resolveWorkspaceDir(workspaceDir);
  const catalogPath = catalogPathFor(workspace);
  const previous = await readWorkspaceCatalog(workspace);
  const previousIndex = indexPreviousDesigns(previous.designs);

  const pagesArgs = [url, '--limit', String(limit ?? 500)];
  optionalStringArg(pagesArgs, '--token', token);

  const pages = normalizePagesResult(await runOpenCli('pages', pagesArgs));
  const includeTypes = types === undefined ? [] : cleanStringList(types);
  const includeTypeSet = new Set(includeTypes.map((t) => t.toLowerCase()));
  const catalogPages = includeTypes.length > 0
    ? pages.filter((page) => includeTypeSet.has(cleanString(page.type).toLowerCase()))
    : pages;

  const now = new Date().toISOString();
  const cleanUrl = sanitizeUrl(url);
  const existingSources = Array.isArray(previous.sources) ? previous.sources : [];
  const sources = [
    ...existingSources.filter((source) => source?.url !== cleanUrl),
    {
      name: cleanString(name ?? 'Figma Source'),
      url: cleanUrl,
      lastSyncedAt: now,
    },
  ];

  const designs = catalogPages.map((page) => {
    const itemUrl = sanitizeUrl(page.url ?? '');
    const previousDesign = previousIndex.get(page.id)
      ?? previousIndex.get(itemUrl)
      ?? previousIndex.get(page.name);
    return normalizeCatalogDesign(page, previousDesign, now);
  }).filter((design) => design.url && design.name);

  const catalog = {
    version: 2,
    updatedAt: now,
    sources,
    designs,
  };

  await writeJsonFile(catalogPath, catalog);
  const indexPath = indexPathFor(workspace);
  await writeTextFile(indexPath, renderIndexMarkdown(catalog));
  const aliasesPath = aliasesPathFor(workspace);
  const aliasesCreated = await ensureJsonFile(aliasesPath, {});

  return jsonResponse({
    workspaceDir: workspace,
    catalogPath,
    indexPath,
    aliasesPath,
    aliasesCreated,
    purposeCounts: designs.reduce((counts, design) => {
      counts[design.purpose] = (counts[design.purpose] ?? 0) + 1;
      return counts;
    }, {}),
    includeTypes,
    scannedCount: pages.length,
    designCount: designs.length,
    sourceCount: sources.length,
    designs: designs.map(designSummary),
  });
});

server.registerTool('figma_search_designs', {
  title: 'Search workspace Figma designs',
  description: 'Search the real frontend workspace .figma-mcp catalog by design/frame name, ID, URL, aliases, or tags. Filter by classification (purpose/platform/theme/group); spec/style-guide/archived frames are excluded from fuzzy matches unless includeExcluded or a purpose filter is given.',
  inputSchema: {
    query: z.string().min(1).describe('Frame name, design title, alias, tag, URL, ID, or frontend file path to search for'),
    workspaceDir: z.string().min(1).describe('Absolute path to the real frontend project root containing .figma-mcp/catalog.json'),
    limit: z.number().int().min(1).max(100).default(20).describe('Maximum matches to return'),
    purpose: z.string().optional().describe('Only frames classified with this purpose (实现页/说明/纯样式/组件/状态变体/流程图/素材/废弃)'),
    platform: z.string().optional().describe('Only frames classified for this platform (PC/移动/通用)'),
    theme: z.string().optional().describe('Only frames classified with this theme (亮/暗)'),
    group: z.string().optional().describe('Only frames in this business group (variants of one page share a group)'),
    includeExcluded: z.boolean().default(false).describe('Include spec/style-guide/archived frames in fuzzy matches'),
  },
}, async ({ query, workspaceDir, limit, purpose, platform, theme, group, includeExcluded }) => {
  const workspace = resolveWorkspaceDir(workspaceDir);
  const catalog = await readWorkspaceCatalog(workspace);
  const aliases = await readWorkspaceAliases(workspace);
  const matches = searchCatalog(catalog, aliases, query, { purpose, platform, theme, group, includeExcluded }).slice(0, limit ?? 20);

  return jsonResponse({
    workspaceDir: workspace,
    catalogPath: catalogPathFor(workspace),
    aliasesPath: aliasesPathFor(workspace),
    query: cleanString(query),
    matches,
  });
});

server.registerTool('figma_get_tree_by_name', {
  title: 'Get Figma tree by workspace design name',
  description: 'Resolve a design/frame from the real frontend workspace .figma-mcp catalog, then return its Figma layer tree with framework-adaptive styles.',
  inputSchema: {
    name: z.string().min(1).describe('Design/frame name, alias, tag, URL, ID, or frontend file path to search for'),
    workspaceDir: z.string().min(1).describe('Absolute path to the real frontend project root containing .figma-mcp/catalog.json'),
    withStyle: z.boolean().default(true).describe('Include normalized style data, CSS declarations, and adaptive classes for nodes'),
    styleMode: z.enum(['compact', 'full']).optional().describe('Style detail when withStyle is true: compact (default, omits nulls/duplicates) or full'),
    styleType: z.enum(['auto', 'unocss', 'tailwind', 'css']).default('auto').describe('Styling engine: auto (detect from workspace), unocss, tailwind, or standard css declarations'),
    maxDepth: z.number().int().min(0).optional().describe('Maximum child depth (defaults to 99 for frames, or 3 for whole file/page entries)'),
    collapseVectors: z.boolean().default(true).describe('Collapse pure vector/icon subtrees into childCount + vectorCollapsed marker'),
    includeAnnotations: z.boolean().default(false).describe('Inline Dev Mode annotations present on fetched nodes'),
    refresh: z.boolean().default(false).describe('Fetch fresh data instead of using the local one-hour cache'),
    token: z.string().optional().describe('Optional Figma Personal Access Token'),
  },
}, async ({ name, workspaceDir, withStyle, styleMode, styleType, maxDepth, collapseVectors, includeAnnotations, platform, theme, group, allowNonImplementation, refresh, token }) => {
  const workspace = resolveWorkspaceDir(workspaceDir);
  const catalog = await readWorkspaceCatalog(workspace);
  const aliases = await readWorkspaceAliases(workspace);
  const matches = searchCatalog(catalog, aliases, name, { platform, theme, group, includeExcluded: true });

  if (matches.length !== 1) {
    return jsonResponse({
      status: matches.length === 0 ? 'not_found' : 'ambiguous',
      workspaceDir: workspace,
      catalogPath: catalogPathFor(workspace),
      query: cleanString(name),
      matches: matches.slice(0, 20),
    });
  }

  const design = matches[0];
  if (!allowNonImplementation && NON_IMPLEMENTATION_PURPOSES.includes(design.purpose)) {
    return jsonResponse({
      status: 'non_implementation',
      workspaceDir: workspace,
      catalogPath: catalogPathFor(workspace),
      query: cleanString(name),
      warning: `Matched frame is classified as ${design.purpose} (not an implementation page). Pass allowNonImplementation: true to fetch its tree anyway, or pick another variant with platform/theme/group.`,
      design: designSummary(design),
    });
  }
  const args = buildTreeCliArgs({
    url: design.url,
    frame: design.type !== 'file' ? design.id : undefined,
    withStyle: withStyle ?? true,
    styleMode,
    styleType,
    workspace,
    maxDepth,
    defaultMaxDepth: design.type === 'file' || design.type === 'page' ? 3 : 99,
    collapseVectors,
    includeAnnotations,
    token,
  });
  const tree = await runCachedOpenCli('tree', args, workspace, refresh, { timeoutMs: 180_000 });

  return treeJsonResponse(tree, {
    status: 'ok',
    workspaceDir: workspace,
    design: designSummary(design),
  });
});

const transport = new StdioServerTransport();
await server.connect(transport);
