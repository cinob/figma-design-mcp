# Figma Design MCP Project

## Project Goal

Build a local toolchain that helps Claude Code extract usable frontend styling information, design tokens, layer trees, and asset exports from Figma design pages, then use that information to reproduce UI accurately in frontend code.

The toolchain is **framework-agnostic and project-adaptive**:
- Automatically inspects the target frontend workspace to detect its framework (Vue, Nuxt, React, Next.js, uni-app, Svelte) and styling solution (UnoCSS, Tailwind CSS, or standard CSS/SCSS).
- Emits universal CSS declaration dictionaries (`css`), adaptive utility class arrays (`classes`), and structured design tokens.
- Works across any frontend project without hardcoding one fixed tech stack.

The architecture is OpenCLI-first:

```text
Figma Page / REST API
  -> OpenCLI Figma adapter
  -> structured JSON design/style/token output + adaptive utility classes
  -> thin MCP server wrapper
  -> Claude Code / Cursor / other MCP clients
```

## Recommended Architecture

```text
Claude Code
   |
   | MCP tool: figma_get_node_style / figma_get_tree
   v
figma-mcp-server
   |
   | runs: opencli figma <command> ... -f json
   v
OpenCLI Figma Adapter (Strategy.PUBLIC, pure HTTP)
   |
   | Personal Access Token (FIGMA_TOKEN / ~/.figma/token)
   v
Figma REST API & CDN
```

The MCP server is a thin wrapper around OpenCLI commands. Token resolution, endpoint calls, data normalization, and utility-class mapping (UnoCSS/Tailwind/CSS) live in the OpenCLI layer. Zero browser overhead.

## Project Structure

```text
figma-design-mcp/
├── CLAUDE.md
├── README.md
├── package.json              # type: module, depends on @jackwener/opencli + MCP SDK
├── server.js                 # MCP stdio server, thin wrapper around OpenCLI
├── sync-adapters.sh          # link/unlink adapters via symlinks
├── adapters/figma/           # adapter source code (symlinked to ~/.opencli/clis/figma/)
│   ├── shared.js             # API client, URL parser, token resolution, style & utility-class generator
│   ├── design.js             # opencli figma design
│   ├── pages.js              # opencli figma pages
│   ├── layers.js             # opencli figma layers
│   ├── style.js              # opencli figma style
│   ├── tree.js               # opencli figma tree
│   ├── tokens.js             # opencli figma tokens
│   ├── asset.js              # opencli figma asset
│   ├── comments.js           # opencli figma comments
│   └── annotations.js        # opencli figma annotations
└── site/                     # OpenCLI site memory & verification
    ├── notes.md              # Figma API & authentication notes
    └── verify/               # adapter verification fixtures
        ├── design.json
        ├── layers.json
        ├── style.json
        └── tokens.json
```

Adapters are symlinked to `~/.opencli/clis/figma/` so edits take effect immediately. Run `./sync-adapters.sh link` after cloning.

## Figma Authentication & Configuration

The adapter looks for a Figma Personal Access Token in the following order:

1. CLI argument: `--token <token>`
2. Environment variable: `FIGMA_TOKEN` or `FIGMA_ACCESS_TOKEN`
3. Local token file: `~/.figma/token` or project `.env`
4. Browser evaluation: if running via OpenCLI browser session and logged in to `figma.com`

To get a Personal Access Token:
- Go to Figma -> Account Settings -> Security -> Personal access tokens -> Generate new token.

## OpenCLI Commands

### `figma/design`

Purpose: open a Figma design URL and return design/page/frame metadata.

```bash
opencli figma design <url> -f json
```

Expected output shape:

```json
[
  {
    "title": "Mobile App Design System",
    "lastModified": "2026-10-20T10:00:00Z",
    "pageCount": 3,
    "frameCount": 12
  }
]
```

### `figma/pages`

Purpose: list pages/canvases/frames in a Figma file, or files in a Figma project.

```bash
opencli figma pages <url> -f json
```

### `figma/layers`

Purpose: return flattened layer data from a Figma design URL, optionally filtered by node type and name. When `--frame` is a node ID, fetches just that node subtree and falls back to the whole file on failure.

```bash
opencli figma layers <url> --frame 1:2 --types INSTANCE,TEXT --query button --limit 50 -f json
```

Filters (`--types`, `--query`) are applied before `--limit`.

### `figma/style`

Purpose: return normalized style data (typography, colors, borders, layout, shadows), CSS declarations, and generated utility classes for one or more nodes. `--nodes` accepts a comma-separated list; missing nodes become `{ id, error }` rows, and `EmptyResultError` is raised only when no node is found.

```bash
opencli figma style <url> --node 1:2 -f json
opencli figma style <url> --nodes 1:2,1:3 --include-annotations -f json
```

Expected output shape (per row; `classes` is the engine-adaptive array, `unocss` is a backward-compatible alias, `css` holds standard declarations):

```json
[
  {
    "id": "1:2",
    "name": "Submit Button",
    "type": "FRAME",
    "bboxX": 20,
    "bboxY": 400,
    "bboxW": 335,
    "bboxH": 48,
    "background": "#1677ff",
    "color": "#ffffff",
    "fontSize": 16,
    "fontWeight": 600,
    "borderRadius": 8,
    "border": null,
    "boxShadow": "0px 4px 12px 0px rgba(22, 119, 255, 0.25)",
    "opacity": 1,
    "layout": {
      "mode": "row",
      "itemSpacing": 8,
      "padding": { "top": 12, "right": 16, "bottom": 12, "left": 16 },
      "alignItems": "center",
      "justifyContent": "center"
    },
    "css": {
      "display": "flex",
      "flex-direction": "row",
      "gap": "8px",
      "padding": "12px 16px",
      "align-items": "center",
      "justify-content": "center",
      "border-radius": "8px",
      "background-color": "#1677ff",
      "color": "#ffffff",
      "font-size": "16px",
      "font-weight": 600,
      "box-shadow": "0px 4px 12px 0px rgba(22, 119, 255, 0.25)"
    },
    "classes": [
      "flex",
      "gap-8px",
      "py-12px",
      "px-16px",
      "items-center",
      "justify-center",
      "rounded-8px",
      "bg-[#1677ff]",
      "text-[#ffffff]",
      "text-16px",
      "font-600"
    ]
  }
]
```

### `figma/tree`

Purpose: return the full Figma layer tree, optionally including style data for every node.

- `--style-mode compact` (default): emits `classes` (or `css` when the engine is `css`) plus only the non-null properties not already expressed by classes; no duplicate `css`/`classes`/`unocss` keys.
- `--style-mode full`: emits `style`, `css`, and `classes` (nulls stripped).
- `--max-depth`: default 99; deeper children are replaced with `childCount`.
- `--expand-vectors`: keeps pure vector/icon subtrees; by default they collapse to `childCount` + `vectorCollapsed: true`.
- `--include-annotations`: inlines Dev Mode annotations present on fetched nodes.

```bash
opencli figma tree <url> --frame 1:2 --with-style --max-depth 6 -f json
opencli figma tree <url> --frame 1:2 --with-style --style-mode full --expand-vectors -f json
```

Use this as the primary input for UI reproduction. `INSTANCE` nodes include `componentId` so repeated components can be deduplicated by callers.

The MCP layer additionally guards response size: pretty JSON is used up to 30K chars, compact JSON above that, and trees over 70K chars are degraded to a structural skeleton with `truncated: true` (see `formatTreePayload` in `shared.js`).

### `figma/tokens`

Purpose: extract reusable design tokens (colors, fontSizes, fontWeights, radii, spacing) from a Figma design.

```bash
opencli figma tokens <url> -f json
```

### `figma/asset`

Purpose: download SVG/PNG/JPG renders or image fills from a specific Figma node.

```bash
opencli figma asset <url> --node 1:2 --type svg --out ./assets -f json
```

### `figma/comments`

Purpose: extract comments from a Figma design URL, including target node ID, relative pin offset, resolved status, and replies.

```bash
opencli figma comments <url> --node 1:2 --unresolved-only -f json
```

### `figma/annotations`

Purpose: extract Dev Mode annotations (designer notes + pinned property types) grouped by node. Returns `nodeId`, `nodeName`, `nodeType`, layer `path`, and the raw `annotations` array.

```bash
opencli figma annotations <url> [--node 1:2] -f json
```

An empty result is a normal answer (the file simply has no annotations or the token lacks Dev Mode access), unlike the other adapters which raise `EmptyResultError`. `annotations` is only present on annotated nodes — Figma caps it at 1 per node — and the field shape is passed through verbatim because Figma's published OpenAPI schema lags the wire format.

## MCP Tools

MCP server entrypoint: `server.js`. Install in Claude Code with:

```bash
claude mcp add -s project figma -- node ./server.js
```

Exposed tools:

- `figma_get_design`
- `figma_detect_workspace`
- `figma_list_pages`
- `figma_list_layers` (`types`, `query` filters)
- `figma_get_node_style` (`node` or batch `nodes`, `includeAnnotations`)
- `figma_get_tree` (`styleMode`, `maxDepth`, `collapseVectors`, `includeAnnotations`)
- `figma_extract_tokens`
- `figma_download_asset`
- `figma_get_comments`
- `figma_get_annotations`
- `figma_sync_project`
- `figma_search_designs`
- `figma_get_tree_by_name`

Each MCP tool calls the matching OpenCLI command and returns sanitized JSON. `figma_sync_project` classifies frames via `classify.js` (purpose/platform/theme/state/group/confidence from frame name + size; manual corrections with `classificationSource: "manual"` survive re-sync) and writes `.figma-mcp/index.md` alongside catalog.json (version 2). `figma_search_designs` filters by classification and hides 说明/纯样式/废弃 from fuzzy matches; `figma_get_tree_by_name` resolves variants via platform/theme/group and warns `non_implementation` instead of fetching spec/style-guide/archived trees unless allowed. `figma_get_node_style`, `figma_get_tree`, and `figma_get_tree_by_name` are cached for one hour in `<workspace>/.figma-mcp/cache/`; pass `refresh: true` to bypass. Tree responses from `figma_get_tree` and `figma_get_tree_by_name` go through `formatTreePayload`, which compacts JSON above 30K chars and degrades to a skeleton above 70K chars.
