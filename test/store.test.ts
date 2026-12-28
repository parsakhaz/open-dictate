import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { debouncedWriter, loadHistory, loadJson, readJson } from '../src/main/store';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dictate-store-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('loadJson', () => {
  it('reads a file saved with a UTF-8 BOM (Notepad, PowerShell)', () => {
    const f = path.join(dir, 'settings.json');
    fs.writeFileSync(f, `﻿${JSON.stringify({ hotkey: [165] })}`);
    expect(loadJson(f, () => undefined)).toEqual({ hotkey: [165] });
    expect(readJson(f)).toEqual({ hotkey: [165] });
  });

  it('is undefined and quiet for a missing file', () => {
    const logs: string[] = [];
    expect(loadJson(path.join(dir, 'nope.json'), (_l, m) => logs.push(m))).toBeUndefined();
    expect(logs).toEqual([]);
  });

  it('logs and keeps a .bad copy of a file it cannot parse, so the next save does not lose it', () => {
    const f = path.join(dir, 'settings.json');
    fs.writeFileSync(f, '{ "hotkey": [165], }');
    const logs: string[] = [];
    expect(loadJson(f, (l, m) => logs.push(`${l} ${m}`))).toBeUndefined();
    expect(fs.readFileSync(`${f}.bad`, 'utf8')).toBe('{ "hotkey": [165], }');
    expect(logs[0]).toMatch(/^warn .*settings\.json.*settings\.json\.bad/);
  });

  it('never overwrites an older .bad copy', () => {
    const f = path.join(dir, 'settings.json');
    fs.writeFileSync(`${f}.bad`, 'first');
    fs.writeFileSync(f, 'second {');
    loadJson(f, () => undefined);
    expect(fs.readFileSync(`${f}.bad`, 'utf8')).toBe('first');
    const copies = fs.readdirSync(dir).filter((n) => n.startsWith('settings.json.bad'));
    expect(copies).toHaveLength(2);
  });
});

describe('loadHistory', () => {
  const good = { id: 'a', at: '2026-12-01T10:00:00.000Z', raw: 'good words', text: 'Good words.', pinned: true, ms: 420 };
  function load(content: string) {
    const f = path.join(dir, 'history.json');
    fs.writeFileSync(f, content);
    const logs: string[] = [];
    const entries = loadHistory(f, (_l, m) => logs.push(m));
    const bad = `${f}.bad`;
    return { entries, logs, kept: fs.existsSync(bad) ? fs.readFileSync(bad, 'utf8') : undefined };
  }

  it('reads a good file as it is, and says nothing', () => {
    expect(load(JSON.stringify([good]))).toEqual({ entries: [good], logs: [], kept: undefined });
  });

  it.each([
    ['null', null],
    ['no time', { id: 'b', raw: 'x', text: 'x' }],
    ['no raw words, which the picker shows', { id: 'b', at: good.at, text: 'x' }],
    ['words that are not text', { id: 'b', at: good.at, raw: 'x', text: 7 }],
  ])('leaves out a damaged entry (%s), keeps the others, and keeps the file as .bad', (_why, entry) => {
    const content = JSON.stringify([entry, good]);
    const r = load(content);
    expect(r.entries).toEqual([good]);
    expect(r.kept).toBe(content);
    expect(r.logs).toEqual([expect.stringMatching(/history\.json.*1 damaged.*history\.json\.bad/)]);
  });

  it('keeps a file that is no list at all as .bad, since the next dictation replaces it', () => {
    expect(load('{"items":[]}')).toMatchObject({ entries: [], kept: '{"items":[]}' });
  });
});

describe('debouncedWriter', () => {
  it('logs a delayed save that fails, as on a full disk, and saves again once it can', async () => {
    // A folder where the file goes: the write fails on every OS.
    const f = path.join(dir, 'settings.json');
    fs.mkdirSync(path.join(f, 'in-the-way'), { recursive: true });
    const logs: string[] = [];
    const w = debouncedWriter(f, () => ({ sounds: false }), (l, m) => logs.push(`${l} ${m}`), 1);
    w.save();
    await expect.poll(() => logs).toEqual([expect.stringMatching(/^error could not save .*settings\.json/)]);
    expect(fs.readdirSync(dir)).toEqual(['settings.json']);
    w.save();
    expect(() => w.flush()).not.toThrow(); // on quit, which still has servers to stop
    expect(() => w.now()).toThrow(); // the caller that saves words before pasting them must know
    fs.rmSync(f, { recursive: true });
    w.save();
    w.flush();
    expect(readJson(f)).toEqual({ sounds: false });
  });
});
