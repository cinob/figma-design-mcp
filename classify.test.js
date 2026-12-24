import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyClassificationOverride, classifyDesign, renderIndexMarkdown } from './classify.js';

test('platform/state/theme encoded in frame names are parsed and grouped', () => {
  const pc = classifyDesign({ name: 'PC / Identity Verification', type: 'frame', width: 1440, height: 900 });
  assert.equal(pc.purpose, '实现页');
  assert.equal(pc.platform, 'PC');
  assert.equal(pc.theme, '亮');
  assert.equal(pc.group, 'Identity Verification');
  assert.equal(pc.state, '');

  const h5Dark = classifyDesign({ name: 'H5 / Both sides uploaded / Dark', type: 'frame', width: 390, height: 844 });
  assert.equal(h5Dark.platform, '移动');
  assert.equal(h5Dark.theme, '暗');
  assert.equal(h5Dark.group, 'Both sides uploaded');
  assert.equal(h5Dark.purpose, '实现页');

  const failed = classifyDesign({ name: 'PC / Uploading / failed', type: 'frame', width: 1440 });
  assert.equal(failed.group, 'Uploading');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.purpose, '状态变体');
});

test('spec, style-guide, component, flow and archived frames are not implementation pages', () => {
  assert.equal(classifyDesign({ name: '设计说明', type: 'frame' }).purpose, '说明');
  assert.equal(classifyDesign({ name: '样式规范 / 色板', type: 'frame' }).purpose, '纯样式');
  assert.equal(classifyDesign({ name: 'Design Tokens', type: 'frame' }).purpose, '纯样式');
  assert.equal(classifyDesign({ name: 'Button', type: 'component' }).purpose, '组件');
  assert.equal(classifyDesign({ name: '登录流程图', type: 'frame' }).purpose, '流程图');
  assert.equal(classifyDesign({ name: '首页 (archived)', type: 'frame' }).purpose, '废弃');
  assert.equal(classifyDesign({ name: 'Page 1', type: 'page' }).purpose, '页面');
});

test('width is the platform fallback when the name has no platform token', () => {
  assert.equal(classifyDesign({ name: '登录', type: 'frame', width: 1440 }).platform, 'PC');
  assert.equal(classifyDesign({ name: '登录', type: 'frame', width: 375 }).platform, '移动');
  const unknown = classifyDesign({ name: '登录', type: 'frame' });
  assert.equal(unknown.platform, '通用');
  assert.equal(unknown.confidence, 'low');
});

test('manual corrections survive re-sync', () => {
  const auto = classifyDesign({ name: 'PC / 登录', type: 'frame', width: 1440 });
  const kept = applyClassificationOverride(auto, {
    classificationSource: 'manual', purpose: '说明', platform: '通用', theme: '亮', state: '', group: '登录说明',
  });
  assert.equal(kept.purpose, '说明');
  assert.equal(kept.group, '登录说明');
  assert.equal(kept.classificationSource, 'manual');

  const viaOverride = applyClassificationOverride(auto, { override: { purpose: '纯样式' } });
  assert.equal(viaOverride.purpose, '纯样式');
  assert.equal(viaOverride.platform, 'PC');

  assert.equal(applyClassificationOverride(auto, null).classificationSource, 'auto');
});

test('index markdown groups variants and lists classification', () => {
  const md = renderIndexMarkdown({
    updatedAt: '2026-12-24T00:00:00.000Z',
    designs: [
      { id: '1:2', name: 'PC / 登录', type: 'frame', purpose: '实现页', platform: 'PC', theme: '亮', state: '', group: '登录', width: 1440, height: 900, confidence: 'medium' },
      { id: '1:3', name: 'H5 / 登录 / Dark', type: 'frame', purpose: '实现页', platform: '移动', theme: '暗', state: '', group: '登录', width: 390, height: 844, confidence: 'medium' },
      { id: '1:1', name: 'Page 1', type: 'page', purpose: '页面', group: 'Page 1' },
    ],
  });
  assert.match(md, /\*\*登录\*\*/);
  assert.match(md, /PC \/ 登录 \| 实现页 \| PC \| 亮/);
  assert.match(md, /1440×900/);
  assert.doesNotMatch(md, /Page 1/);
});

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('search filters by classification and tree_by_name warns on spec frames', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'figma-classify-test-'));
  const toolDir = dirname(fileURLToPath(import.meta.url));
  const url = 'https://www.figma.com/design/abcdefghijklmnopqrstuv/example';
  const designs = [
    { id: '1:2', name: 'PC / 登录', type: 'frame', url, purpose: '实现页', platform: 'PC', theme: '亮', state: '', group: '登录' },
    { id: '1:3', name: 'H5 / 登录 / Dark', type: 'frame', url, purpose: '实现页', platform: '移动', theme: '暗', state: '', group: '登录' },
    { id: '1:4', name: '登录说明', type: 'frame', url, purpose: '说明', platform: '通用', theme: '亮', state: '', group: '登录说明' },
  ];
  await mkdir(join(workspace, '.figma-mcp'), { recursive: true });
  await writeFile(join(workspace, '.figma-mcp', 'catalog.json'), JSON.stringify({ version: 2, designs }));

  const client = new Client({ name: 'classify-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(toolDir, 'server.js')], cwd: workspace });
  t.after(async () => {
    await client.close();
    await rm(workspace, { recursive: true, force: true });
  });
  await client.connect(transport);
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);

  // Fuzzy search hides the spec frame; platform filter picks one variant.
  const fuzzy = await call('figma_search_designs', { query: '登录', workspaceDir: workspace });
  assert.deepEqual(fuzzy.matches.map((m) => m.id).sort(), ['1:2', '1:3']);
  const mobile = await call('figma_search_designs', { query: '登录', workspaceDir: workspace, platform: '移动', theme: '暗' });
  assert.deepEqual(mobile.matches.map((m) => m.id), ['1:3']);
  const specs = await call('figma_search_designs', { query: '登录', workspaceDir: workspace, purpose: '说明' });
  assert.deepEqual(specs.matches.map((m) => m.id), ['1:4']);

  // Group name alone is ambiguous across variants; spec frame warns instead of fetching.
  const ambiguous = await call('figma_get_tree_by_name', { name: '登录', workspaceDir: workspace });
  assert.equal(ambiguous.status, 'ambiguous');
  const warned = await call('figma_get_tree_by_name', { name: '登录说明', workspaceDir: workspace });
  assert.equal(warned.status, 'non_implementation');
  assert.equal(warned.design.purpose, '说明');
});
