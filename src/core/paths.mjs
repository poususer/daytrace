import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function getDataRoot() {
  if (process.env.DAYTRACE_HOME) {
    return path.resolve(process.env.DAYTRACE_HOME);
  }
  const home = os.homedir();
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return path.join(localAppData, 'daytrace');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'daytrace');
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(xdg, 'daytrace');
}

export function getBookDir(bookId = 'work', dataRoot = getDataRoot()) {
  const safeId = sanitizeBookId(bookId);
  return path.join(dataRoot, 'books', safeId);
}

export function getLedgerPath(bookId = 'work', dataRoot = getDataRoot()) {
  return path.join(getBookDir(bookId, dataRoot), 'ledger.sqlite3');
}

export function getSettingsPath(dataRoot = getDataRoot()) {
  return path.join(dataRoot, 'settings.json');
}

export function getBookConfigPath(bookId = 'work', dataRoot = getDataRoot()) {
  return path.join(getBookDir(bookId, dataRoot), 'config.json');
}

export function getArchivesRoot(dataRoot = getDataRoot()) {
  return path.join(dataRoot, 'archives');
}

export function getArchiveStateDir(dataRoot = getDataRoot()) {
  return path.join(dataRoot, 'archive-state');
}

export function getTemplatesDir(dataRoot = getDataRoot()) {
  return path.join(dataRoot, 'templates');
}

export function sanitizeBookId(bookId) {
  const cleaned = String(bookId || 'work')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`Invalid book id: ${bookId}`);
  }
  return cleaned;
}

export function normalizeFsPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  let value = rawPath.trim();
  if (!value) return '';

  if (/^file:\/\//i.test(value)) {
    try {
      value = fileURLToPath(value);
    } catch {
      return '';
    }
  }

  // Strip Windows extended-length path prefixes (e.g. \\?\C:\foo or \\?\UNC\server\share)
  if (value.startsWith('\\\\?\\UNC\\')) {
    value = '\\\\' + value.slice(8);
  } else if (value.startsWith('\\\\?\\')) {
    value = value.slice(4);
  }

  try {
    return path.resolve(value);
  } catch {
    return value;
  }
}

export function canonicalPathKey(rawPath) {
  const normalized = normalizeFsPath(rawPath);
  if (!normalized) return '';
  const unified = normalized.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? unified.toLowerCase() : unified;
}

export function findGitRoot(startDir) {
  let current = normalizeFsPath(startDir);
  if (!current) return null;

  try {
    const st = fs.statSync(current);
    if (!st.isDirectory()) {
      current = path.dirname(current);
    }
  } catch {
    return null;
  }

  for (let depth = 0; depth < 24; depth++) {
    const gitEntry = path.join(current, '.git');
    if (fs.existsSync(gitEntry)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export function deriveProjectName(rawPath) {
  const normalized = normalizeFsPath(rawPath);
  if (!normalized) return 'general';
  const base = path.basename(normalized);
  if (/^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(base)) {
    const parent = path.basename(path.dirname(normalized));
    if (parent) return parent;
  }
  return base || 'general';
}

export function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}
