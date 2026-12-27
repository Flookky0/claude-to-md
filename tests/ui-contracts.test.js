import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULTS, PRESETS } from '../converter.js';
import {
  buildSingleChatZip,
  buildStudioQuery,
  detectPreset,
  encodeMarkdownHref,
  formatBatchIndexRow,
  planBatchChatPaths,
} from '../ui-shared.js';

const ROOT = resolve(import.meta.dirname, '..');

function collectIds(html) {
  return new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
}

function assertStrictCspHtml(html, fileName) {
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?\S/i, `${fileName} must not contain inline scripts`);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${fileName} must not contain inline event handlers`);
  assert.doesNotMatch(html, /<style\b/i, `${fileName} must not contain inline <style> tags`);
  assert.doesNotMatch(html, /javascript:/i, `${fileName} must not contain javascript: URLs`);
}

test('manifest.json and manifest.firefox.json are valid MV3 with matching versions, shared metadata, minimal permissions, and existing assets', () => {
  const chromeManifest = JSON.parse(readFileSync(resolve(ROOT, 'manifest.json'), 'utf8'));
  const firefoxManifest = JSON.parse(readFileSync(resolve(ROOT, 'manifest.firefox.json'), 'utf8'));

  assert.equal(chromeManifest.version, firefoxManifest.version);
  assert.equal(chromeManifest.name, firefoxManifest.name);
  assert.equal(chromeManifest.description, firefoxManifest.description);
  assert.deepEqual(chromeManifest.content_security_policy, firefoxManifest.content_security_policy);
  assert.deepEqual(chromeManifest.action, firefoxManifest.action);
  assert.equal(chromeManifest.browser_specific_settings, undefined);
  assert.equal(firefoxManifest.minimum_chrome_version, undefined);
  assert.ok(firefoxManifest.browser_specific_settings?.gecko?.id);
  assert.ok(Number.parseFloat(firefoxManifest.browser_specific_settings?.gecko?.strict_min_version) >= 140);
  assert.deepEqual(firefoxManifest.browser_specific_settings?.gecko?.data_collection_permissions?.required, ['none']);

  for (const manifest of [chromeManifest, firefoxManifest]) {
    assert.equal(manifest.manifest_version, 3);
    assert.deepEqual(manifest.permissions, ['scripting']);
    assert.deepEqual(manifest.host_permissions, ['https://claude.ai/*']);
    assert.ok(existsSync(resolve(ROOT, manifest.action.default_popup)));
    for (const iconPath of Object.values(manifest.icons)) {
      assert.ok(existsSync(resolve(ROOT, iconPath)), `missing icon ${iconPath}`);
    }
  }

  for (const jsName of ['claude-client.js', 'popup.js', 'studio.js', 'ui-shared.js', 'read-chat.js']) {
    const js = readFileSync(resolve(ROOT, jsName), 'utf8');
    assert.doesNotMatch(
      js,
      /\b(?:chrome|browser)\.(?:tabs|scripting|runtime|permissions|downloads|storage)\b/,
      `${jsName} should use getExt() instead of raw chrome.*/browser.*`
    );
  }
});

test('popup HTML/JS IDs, option keys, presets, and CSP compliance match', () => {
  const html = readFileSync(resolve(ROOT, 'popup.html'), 'utf8');
  const js = readFileSync(resolve(ROOT, 'popup.js'), 'utf8');
  assertStrictCspHtml(html, 'popup.html');

  const ids = collectIds(html);
  for (const m of js.matchAll(/\$\(\s*'([^']+)'\s*\)/g)) {
    assert.ok(ids.has(m[1]), `popup.js references missing id #${m[1]}`);
  }

  for (const m of html.matchAll(/<input[^>]*type="checkbox"[^>]*name="([^"]+)"/g)) {
    assert.ok(m[1] in DEFAULTS, `popup.html checkbox name "${m[1]}" missing from DEFAULTS`);
  }

  const presetValues = [...html.matchAll(/<option value="([^"]+)">/g)].map((m) => m[1]);
  for (const val of presetValues) {
    assert.ok(val === 'custom' || val in PRESETS, `popup.html preset "${val}" missing from PRESETS`);
  }
});

test('studio HTML/JS IDs, ARIA controls, option bindings, presets, and CSP compliance match', () => {
  const html = readFileSync(resolve(ROOT, 'studio.html'), 'utf8');
  const js = readFileSync(resolve(ROOT, 'studio.js'), 'utf8');
  assertStrictCspHtml(html, 'studio.html');

  const ids = collectIds(html);
  for (const m of js.matchAll(/\$\(\s*'([^']+)'\s*\)/g)) {
    assert.ok(ids.has(m[1]), `studio.js references missing id #${m[1]}`);
  }

  for (const m of html.matchAll(/aria-controls="([^"]+)"/g)) {
    assert.ok(ids.has(m[1]), `studio.html aria-controls="${m[1]}" targets missing id`);
  }

  for (const m of html.matchAll(/data-opt(?:|-select|-text)="([^"]+)"/g)) {
    assert.ok(m[1] in DEFAULTS, `studio.html binding "${m[1]}" missing from DEFAULTS`);
  }

  const presetBlock = html.match(/<select id="opt-preset"[\s\S]*?<\/select>/)?.[0] ?? '';
  const presetValues = [...presetBlock.matchAll(/<option value="([^"]+)">/g)].map((m) => m[1]);
  for (const val of presetValues) {
    assert.ok(val === 'custom' || val in PRESETS, `studio.html preset "${val}" missing from PRESETS`);
  }
});

test('batch path planning, href encoding, _index.md escaping, and Studio URL builder behave safely', () => {
  const longTitle = 'A very long conversation title exceeding seventy characters easily for testing';
  const used = new Set();
  const dirs = [];
  for (let i = 0; i < 2; i++) {
    const plan = planBatchChatPaths(
      { name: longTitle, created_at: '2026-06-01T00:00:00Z' },
      { project_name: '' },
      used,
      { byProject: false, datePrefix: false, extractArtifacts: true }
    );
    dirs.push(plan.chatArtifactsDir);
  }
  assert.notEqual(dirs[0], dirs[1]);
  assert.ok(dirs[1].length <= 80);

  // Special characters in _index.md links must percent-encode cleanly and escape pipes/HTML
  const evilTitle = 'C# & 100% Notes [v1](bad) | <script>alert(1)</script>';
  const href = encodeMarkdownHref('Proj/C# & 100% Notes [v1](bad).md');
  assert.equal(href, 'Proj/C%23%20%26%20100%25%20Notes%20%5Bv1%5D%28bad%29.md');

  const row = formatBatchIndexRow({
    title: evilTitle,
    mdPath: 'Proj/C# & 100% Notes [v1](bad).md',
    projectName: 'A | B',
    messageCount: 4,
    updatedAt: '2026-06-01T12:00:00Z',
  });
  assert.ok(row.includes(`](${href})`));
  assert.doesNotMatch(row, /(?:^|[^\\])<script>/);
  assert.ok(row.includes('\\<script>alert(1)\\</script>'));
  assert.ok(row.includes('\\[v1\\]'));
  assert.ok(row.includes('A \\| B'));

  // Studio URL builder preserves org for batch/export-all but omits chat/share and strips org for import
  const exportAllQs = buildStudioQuery({
    mode: 'batch',
    autoExport: 'all',
    tabId: 42,
    orgId: 'org-1',
    kind: 'chat',
    id: 'chat-1',
  });
  assert.equal(exportAllQs.get('mode'), 'batch');
  assert.equal(exportAllQs.get('autoExport'), 'all');
  assert.equal(exportAllQs.get('tab'), '42');
  assert.equal(exportAllQs.get('org'), 'org-1');
  assert.equal(exportAllQs.get('chat'), null);

  const importQs = buildStudioQuery({ mode: 'import', orgId: 'org-1' });
  assert.equal(importQs.get('org'), null);

  // Ensure Studio strips autoExport after reading so reloads do not re-trigger batch downloads
  const studioJs = readFileSync(resolve(ROOT, 'studio.js'), 'utf8');
  assert.match(studioJs, /cleanQs\.delete\('autoExport'\)/);
  assert.match(studioJs, /history\.replaceState/);

  // Guard edge cases in ui-shared helpers
  assert.equal(detectPreset(null), 'custom');
  assert.equal(detectPreset(undefined), 'custom');

  const injRow = formatBatchIndexRow({
    title: 'Ok',
    mdPath: 'Ok.md',
    projectName: '   ',
    messageCount: 1,
    updatedAt: '2026|\n|bad',
  });
  assert.ok(injRow.includes('| — | 1 | 2026\\| \\|bad |'));
  assert.doesNotMatch(injRow, /\n/);

  const zwjChat = { name: '👨‍👩‍👧‍👦'.repeat(20), created_at: '2026-06-01T00:00:00Z' };
  const zwjPlan = planBatchChatPaths(zwjChat, { project_name: '' }, new Set(), { datePrefix: false });
  assert.ok(!zwjPlan.mdPath.endsWith('\u200d.md'), 'ZWJ grapheme cluster must not split mid-emoji');
});

test('buildSingleChatZip deduplicates root markdown vs artifact path collisions', async () => {
  const chat = {
    name: 'Readme',
    current_leaf_message_uuid: 'm1',
    chat_messages: [{
      uuid: 'm1',
      parent_message_uuid: 'root',
      sender: 'assistant',
      content: [{ type: 'tool_use', id: 'f1', name: 'create_file', input: { path: 'Readme.md', file_text: 'artifact' } }],
    }],
  };
  const { fileCount } = await buildSingleChatZip(chat, '', 'Readme', { ...DEFAULTS, creationsDir: '.' });
  assert.equal(fileCount, 2);
});
