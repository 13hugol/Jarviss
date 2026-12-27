// Pure app-level undo stack: tracks recent reversible actions (file writes, snippet saves/deletes, timer changes).
// File rollbacks re-verify safety.mjs checkWrite before touching disk so _raw and secret/system paths stay protected.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { SAFE, ASK } from './safety.mjs';

const MAX_BACKUP_BYTES = 1024 * 1024;
const newId = () => `un${crypto.randomBytes(3).toString('hex')}`;

export function createUndo({ dir = null, checkWrite, home = '', getReadOnly = () => [], own = null, now = Date.now, limit = 40 } = {}) {
  const stack = []; // oldest → newest

  const trim = async () => {
    while (stack.length > limit) {
      const drop = stack.shift();
      if (drop?.backupFile) await fs.unlink(drop.backupFile).catch(() => {});
    }
  };

  async function recordFileWrite({ filePath, existed, prevBuffer = null, readOnly = null }) {
    const ro = readOnly ?? getReadOnly();
    const verdict = checkWrite(filePath, home, { exists: !!existed, own, readOnly: ro });
    if (verdict.level !== SAFE && verdict.level !== ASK) return null;
    if (existed && (!prevBuffer || prevBuffer.length > MAX_BACKUP_BYTES)) return null;
    let backupFile = null;
    if (existed && dir) {
      await fs.mkdir(dir, { recursive: true });
      backupFile = path.join(dir, `${newId()}.bak`);
      await fs.writeFile(backupFile, prevBuffer);
    }
    const id = newId();
    const entry = {
      id,
      kind: existed ? 'file_overwrite' : 'file_create',
      label: `${existed ? 'Restore' : 'Remove created'} ${path.basename(filePath)}`,
      filePath,
      existed: !!existed,
      backupFile,
      inlineBackup: !backupFile && existed ? Buffer.from(prevBuffer) : null,
      readOnly: Array.isArray(ro) ? [...ro] : [],
      at: now(),
    };
    stack.push(entry);
    await trim();
    return id;
  }

  function recordCustom({ kind = 'action', label, undoFn }) {
    if (typeof undoFn !== 'function') return null;
    const id = newId();
    stack.push({ id, kind, label: String(label || kind).slice(0, 100), undoFn, at: now() });
    trim().catch(() => {});
    return id;
  }

  function list(max = 15) {
    return stack
      .slice()
      .reverse()
      .slice(0, Math.max(1, Math.min(40, Number(max) || 15)))
      .map(({ id, kind, label, at }) => ({ id, kind, label, at }));
  }

  async function undo(id = null) {
    if (!stack.length) throw new Error('Nothing to undo yet.');
    const idx = id ? stack.findIndex((x) => x.id === id) : stack.length - 1;
    if (idx < 0) throw new Error(`No undo entry with id ${id}.`);
    const entry = stack[idx];

    if (entry.kind === 'file_overwrite' || entry.kind === 'file_create') {
      const verdict = checkWrite(entry.filePath, home, { exists: true, own, readOnly: getReadOnly() });
      if (verdict.level !== SAFE && verdict.level !== ASK) {
        throw new Error(`Blocked for safety: ${verdict.reason || 'cannot modify that path.'}`);
      }
      if (entry.existed) {
        const data = entry.backupFile ? await fs.readFile(entry.backupFile) : entry.inlineBackup;
        await fs.mkdir(path.dirname(entry.filePath), { recursive: true });
        await fs.writeFile(entry.filePath, data);
      } else {
        await fs.unlink(entry.filePath).catch((err) => {
          if (err?.code !== 'ENOENT') throw err;
        });
      }
      stack.splice(idx, 1);
      if (entry.backupFile) await fs.unlink(entry.backupFile).catch(() => {});
      return entry.existed
        ? `Restored previous contents of ${entry.filePath}.`
        : `Removed newly created file ${entry.filePath}.`;
    }

    const res = await entry.undoFn();
    stack.splice(idx, 1);
    return typeof res === 'string' && res ? res : `Undid: ${entry.label}.`;
  }

  async function clear() {
    for (const e of stack.splice(0)) {
      if (e.backupFile) await fs.unlink(e.backupFile).catch(() => {});
    }
  }

  return { recordFileWrite, recordCustom, list, undo, clear, size: () => stack.length };
}
