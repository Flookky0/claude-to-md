import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildZipBytes, crc32 } from '../zip.js';

test('crc32 matches standard test vector', () => {
  const bytes = new TextEncoder().encode('123456789');
  assert.equal(crc32(bytes), 0xcbf43926);
});

test('buildZipBytes handles empty files, epoch timestamps, and verifies CRC with Python zipfile', async () => {
  const longText = '# Claude Export\n\n' + 'Repeated markdown content for deflate compression.\n'.repeat(40);
  const zipBytes = await buildZipBytes([
    { path: 'notes/chat.md', content: longText, date: '2026-06-01T12:30:00Z' },
    { path: 'notes/empty.txt', content: '', date: 0 },
    { path: 'notes/ملاحظة-🚀.md', content: 'Unicode content ✅', date: '2026-06-01T12:30:00Z' },
    { path: '../../evil/escape.txt', content: 'sanitized path' },
  ]);

  const tmpZip = join(tmpdir(), `claude-to-md-test-${Date.now()}.zip`);
  writeFileSync(tmpZip, zipBytes);

  try {
    const pyCheck = `
import zipfile, json, sys
with zipfile.ZipFile(sys.argv[1], 'r') as zf:
    bad = zf.testzip()
    assert bad is None, f"CRC mismatch on {bad}"
    data = {name: zf.read(name).decode('utf-8') for name in zf.namelist()}
    info = zf.getinfo('notes/empty.txt')
    assert info.date_time[0] == 1980, info.date_time
    print(json.dumps(data))
`;
    const out = execFileSync('python3', ['-c', pyCheck, tmpZip], { encoding: 'utf8' });
    const extracted = JSON.parse(out);

    assert.equal(extracted['notes/chat.md'], longText);
    assert.equal(extracted['notes/empty.txt'], '');
    assert.equal(extracted['notes/ملاحظة-🚀.md'], 'Unicode content ✅');
    assert.equal(extracted['evil/escape.txt'], 'sanitized path');
  } finally {
    unlinkSync(tmpZip);
  }
});

test('buildZipBytes rejects duplicate case-insensitive paths', async () => {
  await assert.rejects(
    () => buildZipBytes([
      { path: 'Chat.md', content: 'a' },
      { path: 'chat.md', content: 'b' },
    ]),
    /Duplicate ZIP entry path/
  );
});
