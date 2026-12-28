// JSON files in the user-data folder, written atomically (temp file, then rename).
import fs from 'node:fs';
import path from 'node:path';
import { type HistoryEntry, isHistoryEntry } from '../core/history';

/** File text without the UTF-8 BOM that Notepad and PowerShell write, which JSON.parse rejects. */
function readText(file: string): string {
  return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
}

export function readJson(file: string): unknown {
  try {
    return JSON.parse(readText(file));
  } catch {
    return undefined;
  }
}

/** Copies a damaged file to `<file>.bad` (never over an older copy), since the next save replaces it. Says where. */
function keepBad(file: string): string {
  let bad = `${file}.bad`;
  if (fs.existsSync(bad)) bad = `${file}.bad-${Date.now()}`;
  try {
    fs.copyFileSync(file, bad);
    return bad;
  } catch {
    return '(could not copy it)';
  }
}

/** Like readJson, for files the person may edit (settings, history): one that cannot be parsed is logged and kept as .bad. */
export function loadJson(file: string, log: (level: 'warn', msg: string) => void): unknown {
  let text: string;
  try {
    text = readText(file);
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    log('warn', `${file} is not valid JSON (${(err as Error).message}); using defaults, the file is kept as ${keepBad(file)}`);
    return undefined;
  }
}

/** The entries of history.json. Damaged ones are left out, and then the file is kept as .bad. */
export function loadHistory(file: string, log: (level: 'warn', msg: string) => void): HistoryEntry[] {
  const data = loadJson(file, log);
  if (data === undefined) return [];
  const all: unknown[] = Array.isArray(data) ? data : [data];
  const entries = all.filter(isHistoryEntry);
  if (entries.length < all.length) log('warn', `${file} has ${all.length - entries.length} damaged of ${all.length} entries, left out; the file is kept as ${keepBad(file)}`);
  return entries;
}

export function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Coalesces bursts of saves (history edits, slider drags) into one write. A delayed write has no caller to catch its
 * error (a full disk), and Electron answers an uncaught one with a dialog, so it is logged; the next save tries again.
 */
export function debouncedWriter(file: string, get: () => unknown, log: (level: 'error', msg: string) => void, ms = 300): { save: () => void; flush: () => void; now: () => void } {
  let t: ReturnType<typeof setTimeout> | undefined;
  const now = () => {
    clearTimeout(t);
    t = undefined;
    writeJson(file, get());
  };
  const later = () => {
    try {
      now();
    } catch (err) {
      log('error', `could not save ${file}: ${(err as Error).message}`);
    }
  };
  return {
    save: () => {
      clearTimeout(t);
      t = setTimeout(later, ms);
    },
    flush: () => {
      if (t) later();
    },
    /** Writes at once, cancelling any pending write; throws if the write fails. */
    now,
  };
}
