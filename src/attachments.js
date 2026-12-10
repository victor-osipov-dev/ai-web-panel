import path from 'node:path';

/** Image formats that the providers accept as multimodal input. */
export const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonc', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx',
  'py', 'rb', 'go', 'rs', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'sh',
  'bash', 'zsh', 'fish', 'ps1', 'sql', 'yml', 'yaml', 'toml', 'ini', 'cfg',
  'conf', 'xml', 'html', 'htm', 'css', 'scss', 'less', 'csv', 'tsv', 'log',
  'diff', 'patch', 'env', 'gitignore', 'dockerfile', 'makefile', 'lock',
]);

export function isImageType(type) {
  return IMAGE_TYPES.has(String(type || '').toLowerCase());
}

export function isTextLike(type, name) {
  const media = String(type || '').toLowerCase();
  if (media.startsWith('text/')) return true;
  if (/^application\/(json|xml|x-yaml|yaml|javascript|typescript|sql|x-sh|x-httpd-php)$/.test(media)) {
    return true;
  }
  if (media === 'application/octet-stream') {
    const ext = path.extname(String(name || '')).slice(1).toLowerCase();
    return TEXT_EXTENSIONS.has(ext);
  }
  const ext = path.extname(String(name || '')).slice(1).toLowerCase();
  return TEXT_EXTENSIONS.has(ext);
}

/** Keep a display/download name safe for the filesystem and headers. */
export function safeAttachmentName(value) {
  const base = path
    .basename(String(value || 'file'))
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return (base || 'file').slice(0, 120);
}

export function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} МБ`;
}

/** Alt text for a markdown image: no brackets that would break the syntax. */
export function imageAlt(name) {
  return String(name || 'изображение').replace(/[[\]]/g, '').trim() || 'изображение';
}

/** Human/model readable reference for a non-image attachment. */
export function attachmentInfoText(attachment) {
  const type = attachment.type || 'файл';
  return [
    `📎 ${attachment.name}`,
    `[открыть](${attachment.url})`,
    `Тип: ${type}, размер: ${formatBytes(attachment.size)}`,
    `Путь: \`${attachment.file}\``,
  ].join('\n');
}
