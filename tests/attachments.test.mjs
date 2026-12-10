import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachmentInfoText,
  formatBytes,
  imageAlt,
  isImageType,
  isTextLike,
  safeAttachmentName,
} from '../src/attachments.js';

test('only provider-supported image types count as images', () => {
  assert.equal(isImageType('image/png'), true);
  assert.equal(isImageType('image/jpeg'), true);
  assert.equal(isImageType('image/webp'), true);
  assert.equal(isImageType('image/gif'), true);
  assert.equal(isImageType('image/svg+xml'), false);
  assert.equal(isImageType('application/pdf'), false);
});

test('text detection uses media type and extension', () => {
  assert.equal(isTextLike('text/plain', 'a.bin'), true);
  assert.equal(isTextLike('application/json', 'a.bin'), true);
  assert.equal(isTextLike('application/octet-stream', 'server.mjs'), true);
  assert.equal(isTextLike('application/octet-stream', 'notes.md'), true);
  assert.equal(isTextLike('application/octet-stream', 'photo.png'), false);
  assert.equal(isTextLike('application/pdf', 'doc.pdf'), false);
});

test('attachment names cannot escape the directory', () => {
  assert.equal(safeAttachmentName('../../etc/passwd'), 'passwd');
  assert.equal(safeAttachmentName('a/b/c.txt'), 'c.txt');
  assert.equal(safeAttachmentName('bad\u0000name?.txt'), 'bad_name_.txt');
  assert.equal(safeAttachmentName(''), 'file');
});

test('sizes and alt text are human readable', () => {
  assert.equal(formatBytes(12), '12 Б');
  assert.equal(formatBytes(2048), '2.0 КБ');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 МБ');
  assert.equal(imageAlt('a[b].png'), 'ab.png');
  assert.equal(imageAlt(''), 'изображение');
});

test('attachment info includes a clickable link and absolute path', () => {
  const text = attachmentInfoText({
    name: 'notes.txt',
    type: 'text/plain',
    size: 12,
    file: '/root/.jcode/web-attachments/id-notes.txt',
    url: '/attachments/id/notes.txt',
  });
  assert.match(text, /notes\.txt/);
  assert.match(text, /\/attachments\/id\/notes\.txt/);
  assert.match(text, /\/root\/\.jcode\/web-attachments\/id-notes\.txt/);
  assert.match(text, /12 Б/);
});
