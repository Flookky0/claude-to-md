import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULTS, PRESETS, inline, safeFileName, deduplicatePath } from '../converter.js';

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

test('manifest.json is valid MV3 with minimal permissions and existing assets', () => {
  const manifest = JSON.parse(readFileSync(resolve(ROOT, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['scripting']);
  assert.deepEqual(manifest.host_permissions, ['https://claude.ai/*']);
  assert.ok(existsSync(resolve(ROOT, manifest.action.default_popup)));
  for (const iconPath of Object.values(manifest.icons)) {
    assert.ok(existsSync(resolve(ROOT, iconPath)), `missing icon ${iconPath}`);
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

test('long batch title deduplication + artifact dir capping stays unique without truncation collision', () => {
  const longTitle = 'A very long conversation title exceeding seventy characters easily for testing';
  const used = new Set();
  const dirs = [];
  for (let i = 0; i < 2; i++) {
    const stemChars = Array.from(safeFileName(longTitle)).slice(0, 60);
    const mdPath = deduplicatePath(`${stemChars.join('')}.md`, used);
    const mdStem = mdPath.slice(0, -3);
    dirs.push(`${mdStem}-artifacts`);
  }
  assert.notEqual(dirs[0], dirs[1]);
  assert.ok(dirs[1].length <= 80);

  // _index.md escaping check
  const evilTitle = 'bad](https://evil.com) | <script>alert(1)</script>';
  const escaped = inline(evilTitle).replace(/\|/g, '\\|');
  assert.doesNotMatch(escaped, /(?:^|[^\\])<script>/);
  assert.doesNotMatch(escaped, /(?:^|[^\\])\|/);
  assert.doesNotMatch(escaped, /(?:^|[^\\])\]/);
});
