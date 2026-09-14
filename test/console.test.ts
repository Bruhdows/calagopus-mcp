import { describe, it, expect } from 'vitest';
import { filterLines, tailConsole, waitForLine } from '../src/console.js';

describe('filterLines', () => {
  const lines = ['[INFO] server started', '[ERROR] boom', '[WARN] low memory', '[INFO] player joined'];

  it('returns everything when no filter is given', () => {
    expect(filterLines(lines)).toEqual(lines);
  });

  it('matches as a case-insensitive substring when the filter is plain text', () => {
    expect(filterLines(lines, 'error')).toEqual(['[ERROR] boom']);
  });

  it('matches as a regex when the filter parses as one', () => {
    expect(filterLines(lines, 'ERROR|WARN')).toEqual(['[ERROR] boom', '[WARN] low memory']);
  });

  it('falls back to substring matching on invalid regex instead of throwing', () => {
    expect(filterLines(lines, '[unterminated')).toEqual([]);
    expect(() => filterLines(lines, '[unterminated')).not.toThrow();
  });
});

describe('tailConsole', () => {
  it('returns not-connected with an empty buffer when never connected', () => {
    const r = tailConsole('unknown-server-id');
    expect(r.connected).toBe(false);
    expect(r.lines).toEqual([]);
  });
});

describe('waitForLine', () => {
  it('returns not-connected immediately when never connected', async () => {
    const r = await waitForLine('unknown-server-id', 'Done', 5);
    expect(r.connected).toBe(false);
    expect(r.matched).toBe(false);
  });
});
