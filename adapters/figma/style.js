import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, EmptyResultError } from '@jackwener/opencli/errors';
import { parseFigmaUrl, getFigmaToken, fetchFigmaNodes, detectWorkspace, extractNodeStyle, normalizeNodeId } from './shared.js';

cli({
  site: 'figma',
  name: 'style',
  description: 'Return normalized style data, CSS declarations, and framework-adaptive utility classes for one or more nodes',
  access: 'read',
  example: 'opencli figma style <url> --node 1:2 [--nodes 1:2,1:3] [--style-type auto|unocss|tailwind|css] -f json',
  domain: 'figma.com',
  strategy: Strategy.PUBLIC,
  defaultFormat: 'json',
  args: [
    { name: 'url', type: 'string', required: true, positional: true, help: 'Figma design URL or fileKey' },
    { name: 'node', type: 'string', help: 'Node ID to extract style from (e.g. 1:2 or 1-2)' },
    { name: 'nodes', type: 'string', help: 'Comma-separated node IDs to extract style from (e.g. 1:2,1:3)' },
    { name: 'style-type', type: 'string', default: 'auto', help: 'Styling engine: auto (detect from workspace), unocss, tailwind, or css' },
    { name: 'workspace', type: 'string', help: 'Target project root directory for auto-detecting framework & styling' },
    { name: 'include-annotations', type: 'boolean', default: false, help: 'Include Dev Mode annotations on each node and its subtree' },
    { name: 'token', type: 'string', help: 'Figma Personal Access Token' },
  ],
  columns: [
    'id', 'name', 'type', 'bboxX', 'bboxY', 'bboxW', 'bboxH',
    'background', 'color', 'fontSize', 'fontWeight', 'borderRadius', 'opacity', 'css', 'classes',
  ],
  func: async (args) => {
    const url = args.url;
    if (!url) throw new ArgumentError('url is required');

    const ids = parseFigmaUrl(url);
    if (!ids?.fileKey) throw new ArgumentError('Could not parse Figma file key from URL.');

    const rawList = [
      ...(args.node ? [args.node] : []),
      ...(args.nodes ? String(args.nodes).split(',') : []),
    ];
    const nodeIds = [...new Set(
      (rawList.length > 0 ? rawList : (ids.nodeId ? [ids.nodeId] : []))
        .map(normalizeNodeId)
        .filter(Boolean),
    )];
    if (nodeIds.length === 0) {
      throw new ArgumentError('--node or --nodes is required, or ?node-id=... must be present in the URL');
    }

    const token = getFigmaToken(args);
    const nodeData = await fetchFigmaNodes(ids.fileKey, nodeIds, token);
    const nodesMap = nodeData?.nodes || {};

    const workspaceDir = args.workspace || process.cwd();
    let styleType = args['style-type'] || args.styleType || 'auto';
    if (styleType === 'auto') {
      styleType = detectWorkspace(workspaceDir).styleType;
    }
    const opts = {
      styleType,
      workspaceDir,
      includeAnnotations: Boolean(args['include-annotations'] ?? args.includeAnnotations),
    };

    const rows = [];
    let foundCount = 0;
    for (const nodeId of nodeIds) {
      const targetNode = nodesMap[nodeId]?.document;
      if (!targetNode) {
        if (nodeIds.length > 1) {
          rows.push({ id: nodeId, error: `Node "${nodeId}" not found in Figma file.` });
        }
        continue;
      }
      const extracted = extractNodeStyle({ document: { children: [targetNode] } }, nodeId, opts);
      if (extracted.length > 0) {
        foundCount += 1;
        rows.push(...extracted);
      }
    }

    if (foundCount === 0) {
      throw new EmptyResultError('figma/style', `Node(s) "${nodeIds.join(', ')}" not found in Figma file.`);
    }

    return rows;
  },
});
