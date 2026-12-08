import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cachedOpenCli } from './cache.js';
import {
  extractLayers,
  extractNodeStyle,
  extractTree,
  formatTreePayload,
} from './adapters/figma/shared.js';

function makeSampleDocument() {
  return {
    document: {
      children: [
        {
          id: '0:1',
          name: 'Page 1',
          type: 'CANVAS',
          children: [
            {
              id: '1:10',
              name: 'Main Page',
              type: 'FRAME',
              absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 },
              layoutMode: 'VERTICAL',
              itemSpacing: 12,
              fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }],
              children: [
                {
                  id: '1:20',
                  name: 'User Card',
                  type: 'INSTANCE',
                  componentId: '2:1',
                  absoluteBoundingBox: { x: 16, y: 20, width: 343, height: 80 },
                  layoutMode: 'HORIZONTAL',
                  itemSpacing: 8,
                  effects: [{ type: 'DROP_SHADOW', offset: { x: 0, y: 2 }, radius: 8, color: { r: 0, g: 0, b: 0, a: 0.1 } }],
                  annotations: [{ label: 'Card spacing note' }],
                  children: [
                    {
                      id: '1:21',
                      name: 'Search Icon',
                      type: 'FRAME',
                      absoluteBoundingBox: { x: 24, y: 32, width: 24, height: 24 },
                      children: [
                        { id: '1:22', name: 'Ring', type: 'VECTOR', absoluteBoundingBox: { x: 26, y: 34, width: 16, height: 16 } },
                        { id: '1:23', name: 'Handle', type: 'LINE', absoluteBoundingBox: { x: 40, y: 48, width: 6, height: 6 } },
                      ],
                    },
                    {
                      id: '1:24',
                      name: 'User Name',
                      type: 'TEXT',
                      characters: 'Alice',
                      absoluteBoundingBox: { x: 56, y: 34, width: 120, height: 20 },
                      fills: [{ type: 'SOLID', color: { r: 0.1, g: 0.1, b: 0.1, a: 1 } }],
                      style: { fontSize: 16, fontWeight: 600, fontFamily: 'Inter', lineHeightPx: 24 },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

test('extractTree compact mode strips redundancy, collapses vectors, and keeps annotations when requested', () => {
  const doc = makeSampleDocument();
  const compact = extractTree(doc, '1:20', {
    withStyle: true,
    styleType: 'unocss',
    includeAnnotations: true,
  });

  assert.equal(compact.length, 1);
  const card = compact[0];
  assert.equal(card.componentId, '2:1');
  assert.deepEqual(card.annotations, [{ label: 'Card spacing note' }]);
  assert.equal(card.unocss, undefined);
  assert.equal(card.css, undefined);
  assert.ok(Array.isArray(card.classes));
  assert.ok(card.classes.includes('flex'));
  assert.equal(card.style.boxShadow, '0px 2px 8px 0px rgba(0, 0, 0, 0.1)');
  assert.equal(card.style.background, undefined);

  const icon = card.children[0];
  assert.equal(icon.vectorCollapsed, true);
  assert.equal(icon.childCount, 2);
  assert.equal(icon.children, undefined);

  const text = card.children[1];
  assert.equal(text.text, 'Alice');
  assert.equal(text.style.fontFamily, 'Inter');
  assert.equal(text.style.lineHeight, 24);
  assert.ok(text.classes.includes('text-16px'));

  const expanded = extractTree(doc, '1:20', {
    withStyle: true,
    styleMode: 'full',
    styleType: 'unocss',
    collapseVectors: false,
  });
  assert.equal(expanded[0].children[0].children.length, 2);
  assert.equal(expanded[0].style.css, undefined);
  assert.ok(expanded[0].css);
});

test('extractTree marks childCount on maxDepth truncation', () => {
  const tree = extractTree(makeSampleDocument(), '1:10', { maxDepth: 1 });
  const card = tree[0].children[0];
  assert.equal(card.children, undefined);
  assert.equal(card.childCount, 2);
});

test('formatTreePayload uses compact JSON for medium trees and degrades oversized trees to skeleton', () => {
  const small = [{ id: '1:1', name: 'Small', type: 'FRAME', x: 0, y: 0, width: 10, height: 10 }];
  assert.match(formatTreePayload(small, { prettyLimit: 500, maxChars: 1000 }), /\n  /);

  const medium = [{
    id: '1:2',
    name: 'Medium',
    type: 'FRAME',
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    classes: ['flex', 'flex-col', 'gap-12px', 'bg-[#ffffff]', 'rounded-8px'],
  }];
  const mediumOut = formatTreePayload(medium, { prettyLimit: 50, maxChars: 1000 });
  assert.doesNotMatch(mediumOut, /\n  /);
  assert.deepEqual(JSON.parse(mediumOut)[0].classes, medium[0].classes);

  const largeTree = [{
    id: '1:10',
    name: 'Big Page',
    type: 'FRAME',
    x: 0,
    y: 0,
    width: 375,
    height: 812,
    classes: ['flex', 'flex-col'],
    children: Array.from({ length: 40 }, (_, i) => ({
      id: `1:${1000 + i}`,
      name: `Row ${i}`,
      type: 'INSTANCE',
      componentId: '2:1',
      x: 0,
      y: i * 40,
      width: 375,
      height: 40,
      classes: ['flex', 'items-center', 'px-16px', 'bg-[#ffffff]', 'text-[#111111]', 'text-14px'],
      style: { fontFamily: 'Inter', boxShadow: '0px 1px 2px 0px rgba(0,0,0,0.05)' },
      children: [
        { id: `1:${2000 + i}`, name: 'Title', type: 'TEXT', text: `Item ${i}`, x: 16, y: i * 40, width: 200, height: 20 },
      ],
    })),
  }];

  const degraded = JSON.parse(formatTreePayload(largeTree, {
    wrapper: { status: 'ok', workspaceDir: '/tmp/app', design: { id: '1:10', name: 'Big Page' } },
    prettyLimit: 500,
    maxChars: 2500,
  }));
  assert.equal(degraded.status, 'ok');
  assert.equal(degraded.truncated, true);
  assert.ok(degraded.tree[0].children?.length === 40 || degraded.tree[0].childCount === 40);
  assert.equal(degraded.tree[0].classes, undefined);
});

test('extractLayers supports nested frames and filters by types and query before limit', () => {
  const doc = makeSampleDocument();
  const textLayers = extractLayers(doc, '1:20', 10, { types: ['text'], query: 'user' });
  assert.equal(textLayers.length, 1);
  assert.equal(textLayers[0].id, '1:24');

  const instances = extractLayers(doc, null, 1, { types: ['INSTANCE'] });
  assert.equal(instances.length, 1);
  assert.equal(instances[0].id, '1:20');
});

test('extractNodeStyle attaches subtree annotations when includeAnnotations is true', () => {
  const rows = extractNodeStyle(makeSampleDocument(), '1:20', {
    styleType: 'unocss',
    includeAnnotations: true,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].annotations.length, 1);
  assert.equal(rows[0].annotations[0].nodeId, '1:20');
});

test('MCP server supports batch nodes, whole-file maxDepth default, and oversized tree degradation', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'figma-mcp-opt-test-'));
  const toolDir = dirname(fileURLToPath(import.meta.url));
  const url = 'https://www.figma.com/design/abcdefghijklmnopqrstuv/example';
  const common = { workspace, toolDir, sanitize: (v) => v };

  await cachedOpenCli({
    ...common,
    command: 'style',
    args: [url, '--nodes', '1:2,1:3', '--style-type', 'auto', '--workspace', workspace, '--include-annotations'],
    run: async () => [{ id: '1:2', name: 'A' }, { id: '1:3', name: 'B' }],
  });

  await cachedOpenCli({
    ...common,
    command: 'tree',
    args: [url, '--max-depth', '3', '--style-type', 'auto', '--workspace', workspace],
    run: async () => [{
      id: '0:1',
      name: 'Huge Page',
      type: 'CANVAS',
      x: 0,
      y: 0,
      width: 1440,
      height: 900,
      children: Array.from({ length: 400 }, (_, i) => ({
        id: `1:${i}`,
        name: `Node ${i}`,
        type: 'FRAME',
        x: 0,
        y: i * 10,
        width: 100,
        height: 10,
        classes: ['flex', 'gap-8px', 'bg-[#ffffff]', 'text-[#333333]', 'rounded-4px'],
        style: { boxShadow: '0px 2px 4px 0px rgba(0, 0, 0, 0.1)', fontFamily: 'Inter' },
      })),
    }],
  });

  const client = new Client({ name: 'opt-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(toolDir, 'server.js')], cwd: workspace });
  t.after(async () => {
    await client.close();
    await rm(workspace, { recursive: true, force: true });
  });
  await client.connect(transport);

  const tools = await client.listTools();
  const layersTool = tools.tools.find((item) => item.name === 'figma_list_layers');
  assert.ok(layersTool.inputSchema.properties.types);
  assert.ok(layersTool.inputSchema.properties.query);

  const batchStyle = await client.callTool({
    name: 'figma_get_node_style',
    arguments: { url, nodes: ['1:2', '1:3'], includeAnnotations: true, workspaceDir: workspace },
  });
  assert.deepEqual(JSON.parse(batchStyle.content[0].text).map((n) => n.id), ['1:2', '1:3']);

  const degradedTree = await client.callTool({
    name: 'figma_get_tree',
    arguments: { url, workspaceDir: workspace },
  });
  const text = degradedTree.content[0].text;
  assert.ok(text.length <= 70_000);
  const parsed = JSON.parse(text);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.tree[0].id, '0:1');
});
