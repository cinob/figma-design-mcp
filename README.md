# Figma Design MCP

English | [简体中文](README.zh-CN.md)

A local toolchain for extracting frontend styles, design tokens, layer trees, and assets from Figma designs. Built on [OpenCLI](https://github.com/jackwener/opencli) adapters and exposed as an MCP server for Claude Code, Cursor, and other AI agents.

## Features

- **Workspace-Adaptive Stack Detection**: Automatically inspects your target frontend project's `package.json` and config files to detect its framework (Vue 3, Nuxt, React, Next.js, uni-app, Svelte, etc.) and styling engine (UnoCSS, Tailwind CSS, or standard CSS).
- **Universal CSS Declarations (`css`)**: Outputs framework-agnostic standard CSS property dictionaries (`display`, `flex-direction`, `gap`, `padding`, `border-radius`, `box-shadow`, etc.) for every node—ready for CSS/SCSS/LESS/CSS Modules or inline styles.
- **Adaptive Utility Classes (`classes`)**: Generates utility classes tailored to the target project's styling engine (e.g., Tailwind arbitrary values `gap-[20px]` or UnoCSS shortcuts `gap-20px`).
- **Design Metadata**: Quickly retrieve a Figma file's title, frame list, page count, and last modified timestamp.
- **Pages & Frames Discovery**: List all pages (canvases) and top-level frames in a Figma file, or list all files in a Figma project.
- **Layer Tree Extraction**: Export full or depth-limited layer trees with computed node styles, standard CSS declarations, and text content.
- **Payload Size Controls**: Layer trees default to `compact` style mode (avoiding duplicate `css`/`unocss` keys and omitting null values) and collapse pure vector/icon subtrees to `childCount`. MCP responses switch to single-line JSON above 30K chars and degrade to a structural skeleton with `truncated: true` above 70K chars.
- **Batch Node Styles & Inline Annotations**: Fetch styles for multiple nodes in one call; filter `layers` by node type and name keyword; optionally inline Dev Mode annotations on `style` and `tree`.
- **Design Token Extraction**: Automatically aggregates and deduplicates color palettes, font sizes, font weights, border radii, and spacing scales.
- **Asset & Slice Downloads**: Export SVG vectors, PNG/JPG bitmaps (with configurable scale), or raw image fills for specific nodes via the Figma API.
- **Comments & Pin Context**: Fetch design and Dev Mode pin comments—including target `nodeId`, relative `nodeOffset`, canvas coordinates, author, and reply threads—with optional unresolved filtering.
- **Local Project Index & Node Cache**: Stores design catalogs, node styles, and layer trees under `<workspace>/.figma-mcp/` to avoid redundant API requests.

## OpenCLI Commands

```bash
# 1. Design metadata (title, page count, frame count)
opencli figma design <url> -f json

# 2. Pages, frames, or project files
opencli figma pages <url> -f json

# 3. Flattened layer list (supports type and name filters)
opencli figma layers <url> --frame "1:2" --types INSTANCE,TEXT --query "button" --limit 50 -f json

# 4. Single or batch node styles and utility classes
opencli figma style <url> --node "1:2" -f json
opencli figma style <url> --nodes "1:2,1:3" --include-annotations -f json

# 5. Layer tree (compact style by default; configurable depth, vector expansion, full style)
opencli figma tree <url> --frame "1:2" --with-style --max-depth 6 -f json
opencli figma tree <url> --frame "1:2" --with-style --style-mode full --expand-vectors -f json

# 6. Design tokens (colors, font sizes, radii, spacing, etc.)
opencli figma tokens <url> -f json

# 7. Download node renders or image fills (svg / png / jpg / pdf / image)
opencli figma asset <url> --node "1:2" --type svg --out ./assets -f json

# 8. Comments (filter by node and unresolved status)
opencli figma comments <url> --node "1:2" --unresolved-only -f json

# 9. Dev Mode annotations (grouped by node with layer path and pinned properties)
opencli figma annotations <url> [--node "1:2"] -f json
```

## Installation & Configuration

### 1. Install Dependencies & Link Adapters

```bash
cd figma-design-mcp
pnpm install     # postinstall automatically symlinks adapters to ~/.opencli/clis/figma/
pnpm run status  # check symlink status
```

`npm install` also works.

### 2. Configure Your Figma Access Token

The adapters use OpenCLI's `Strategy.PUBLIC` pure HTTP architecture—no Chrome browser required.

Tokens are resolved in the following order of precedence:

1. **CLI flag**: `--token <your_token>`
2. **Environment variable**: `FIGMA_TOKEN` or `FIGMA_ACCESS_TOKEN` (in your shell profile or project `.env`)
3. **Local token file**: `~/.figma/token`

> **How to create a Figma Personal Access Token**:
> 1. Open Figma, click your avatar in the top-right -> **Settings** (or visit `https://www.figma.com/settings`).
> 2. Go to the **Security** tab and locate **Personal access tokens**.
> 3. Click **Generate new token**, give it a name, and copy the generated token.

## How It Works

```text
Claude Code / AI Agent
       |
       | MCP Tool: figma_get_node_style / figma_get_tree
       v
figma-design-mcp (server.js)
       |
       | runs: opencli figma <command> ... -f json
       v
OpenCLI Figma Adapters (Strategy.PUBLIC, pure HTTP)
       |
       | parses fileKey & nodeId from URL
       | reads FIGMA_TOKEN (zero browser overhead)
       v
Figma REST API (api.figma.com/v1) & CDN
       |
       | returns raw document AST, node properties, style tree
       v
Style Normalizer & Utility-Class Engine -> Structured JSON
```

## Project Structure

```text
figma-design-mcp/
├── package.json              # Depends on @jackwener/opencli, MCP SDK, zod
├── server.js                 # MCP stdio server wrapping opencli figma commands
├── cache.js                  # Local one-hour workspace cache for OpenCLI results
├── sync-adapters.sh          # Adapter symlink helper script
├── adapters.test.js          # Adapter & MCP server unit/integration tests
├── cache.test.js             # Cache unit/integration tests
├── CLAUDE.md                 # Architecture & command reference
├── README.md                 # English guide
├── README.zh-CN.md           # Chinese guide
├── adapters/figma/           # OpenCLI Figma adapter sources
│   ├── shared.js             # API client, token resolution, style & utility-class engine
│   ├── design.js             # figma design command
│   ├── pages.js              # figma pages command
│   ├── layers.js             # figma layers command
│   ├── style.js              # figma style command
│   ├── tree.js               # figma tree command
│   ├── tokens.js             # figma tokens command
│   ├── asset.js              # figma asset command
│   ├── comments.js           # figma comments command
│   └── annotations.js        # figma annotations command
└── site/                     # Verification fixtures & notes
    ├── notes.md
    └── verify/
```

Adapters are symlinked to `~/.opencli/clis/figma/`, so edits in `adapters/figma/` take effect immediately.

## Common Scripts

```bash
./sync-adapters.sh link      # Create symlinks
./sync-adapters.sh unlink    # Remove symlinks
./sync-adapters.sh status    # Inspect symlink status

pnpm run link
pnpm run unlink
pnpm run status
pnpm run check               # Syntax-check server.js
pnpm test                    # Run test suite
pnpm run mcp                 # Start MCP server over stdio
```

## Using with Claude Code

Register the MCP server at project or user scope:

```bash
claude mcp add -s project figma -- node /path/to/figma-design-mcp/server.js
```

Manage the registration:

```bash
claude mcp list
claude mcp get figma
claude mcp remove figma
```

### Exposed MCP Tools

- `figma_get_design`: Fetch design metadata (title, last modified time, page count, frame count).
- `figma_detect_workspace`: Detect the target frontend project's framework and styling engine.
- `figma_list_pages`: List pages/frames in a Figma file, or files in a Figma project.
- `figma_list_layers`: List flattened layers under a frame or file, with `types` (e.g. `["INSTANCE", "TEXT"]`) and `query` keyword filters.
- `figma_get_node_style`: Fetch node styles (typography, colors, radii, shadows, auto-layout, CSS, and utility classes); pass `nodes: string[]` for batch queries and `includeAnnotations` to inline Dev Mode annotations.
- `figma_get_tree`: Fetch a layer tree. Enable styles with `withStyle`; `styleMode` supports `compact` (default, emits `classes` plus unexpressed non-null properties) or `full`; `maxDepth` defaults to `3` for whole files and `99` when a frame/`node-id` is specified; `collapseVectors` collapses pure vector/icon subtrees by default; oversized responses automatically compact or degrade to a structural skeleton.
- `figma_extract_tokens`: Extract design system tokens (color palettes, font sizes, font weights, radii, spacing).
- `figma_download_asset`: Download SVG vectors, PNG/JPG/PDF renders, or raw image fills for a node.
- `figma_get_comments`: Fetch comments with target node IDs, pin offsets, resolved status, and reply threads.
- `figma_get_annotations`: Fetch Dev Mode annotations (designer notes and pinned properties) grouped by node with layer paths.
- `figma_sync_project`: Sync Figma page/frame indexes into `<workspace>/.figma-mcp/catalog.json`, classifying each frame from its name and size (purpose 实现页/说明/纯样式/组件/状态变体/流程图/素材/废弃 × platform PC/移动/通用 × theme 亮/暗 × state × group, with confidence), and write a grouped `<workspace>/.figma-mcp/index.md`. Classification is inferred: confirm `confidence: low` entries by hand; set an entry's `classificationSource` to `manual` in catalog.json to keep corrections across re-sync.
- `figma_search_designs`: Search synced designs or frames in a workspace, filterable by `purpose`/`platform`/`theme`/`group`; spec/style-guide/archived frames are excluded from fuzzy matches unless exact-named or `includeExcluded: true`.
- `figma_get_tree_by_name`: Find a design or frame by name and return its layer tree (supports the same `styleMode`, `maxDepth`, `collapseVectors`, and `includeAnnotations` options as `figma_get_tree`); pick among variants with `platform`/`theme`/`group`, and spec/style-guide/archived matches return a `non_implementation` warning instead of a tree (`allowNonImplementation: true` overrides).

### Local Node Cache

`figma_get_node_style`, `figma_get_tree`, and `figma_get_tree_by_name` cache successful responses in `<workspace>/.figma-mcp/cache/` for one hour. Pass `refresh: true` to bypass the cache and update it, or delete that directory to clear cached entries. Different nodes, query options, and tokens are cached separately; failed calls are never cached.

Always pass the absolute frontend project root as `workspaceDir` for `figma_get_node_style` and `figma_get_tree` (when omitted, it defaults to the MCP server's working directory, which may differ from your active project). `figma_get_tree_by_name` requires `workspaceDir` and a prior `figma_sync_project` run.

Because cached files may contain design copy and styles, add `.figma-mcp/` to your frontend repository's `.gitignore` to avoid committing sensitive data. Cached entries are local snapshots and do not reflect upstream Figma edits or permission revocations until refreshed with `refresh: true`.

## Recommended Frontend Implementation Workflow

1. **Sync the Design Catalog**:
   Run `figma_sync_project` with your Figma URL and the frontend project's absolute `workspaceDir` to generate `.figma-mcp/catalog.json`, `.figma-mcp/index.md`, and `.figma-mcp/aliases.json`. Read `index.md` first to tell implementation pages from spec/style-guide frames and PC/mobile/light/dark variants, confirm scope, then fetch per node.
2. **Locate the Target Frame**:
   Use `figma_search_designs` or `figma_get_tree_by_name` to jump straight to a screen or component by name.
3. **Inspect Structure & Styles**:
   Review node hierarchy, text content, auto-layout properties, and precomputed `classes` (UnoCSS/Tailwind); call `figma_get_node_style` when you need full `css` declarations for specific nodes.
4. **Generate UI Code**:
   Combine the extracted design data with your target stack (e.g., Vue 3 + UnoCSS + VueUse) without manually measuring pixels or converting colors.
5. **Download Icons & Assets**:
   Call `figma_download_asset` with the icon or image node ID to save SVG/PNG files directly into your project's `assets/` directory.
