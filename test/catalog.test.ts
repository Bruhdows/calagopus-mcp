import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { generateTools } from '../src/toolgen.js';
import type { ToolDef } from '../src/toolgen.js';
import {
  describeOperation,
  searchOperations,
  shortcutTools,
  suggestOperations,
  summarizeTool,
} from '../src/catalog.js';
import type { OpenApiSpec } from '../src/spec.js';

const spec: OpenApiSpec = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'openapi.snapshot.json'), 'utf8'),
);
const registry = generateTools(spec);
const byName = new Map(registry.map((t) => [t.name, t]));

describe('shortcutTools', () => {
  it('exposes exactly the 7 curated shortcuts in stable order', () => {
    const names = shortcutTools(byName).map((t) => t.name);
    expect(names).toEqual([
      'server_list',
      'server_get',
      'power_action',
      'files_list',
      'files_read',
      'files_write',
      'console_send_command',
    ]);
  });

  it('keeps destructive flags and confirm gating on the shortcuts', () => {
    const byShortcut = new Map(shortcutTools(byName).map((t) => [t.name, t]));
    expect(byShortcut.get('power_action')?.destructive).toBe(true);
    expect(byShortcut.get('files_write')?.destructive).toBe(true);
    expect(byShortcut.get('power_action')?.inputSchema.required).toContain('confirm');
    expect(byShortcut.get('server_list')?.destructive).toBe(false);
  });

  it('skips shortcuts missing from the registry instead of crashing', () => {
    expect(shortcutTools(new Map<string, ToolDef>())).toEqual([]);
  });
});

describe('searchOperations', () => {
  it('finds operations by multi-word query', () => {
    const { total, results } = searchOperations(registry, 'backup restore');
    expect(total).toBeGreaterThan(0);
    expect(results[0].operation).toBe('backups_restore_create');
  });

  it('requires every query token to match', () => {
    const { total } = searchOperations(registry, 'backup zzz-no-such-thing');
    expect(total).toBe(0);
  });

  it('supports group filtering', () => {
    const { total, results } = searchOperations(registry, '', { group: 'schedules', limit: 30 });
    expect(total).toBeGreaterThan(0);
    for (const r of results) expect(r.operation.startsWith('schedules')).toBe(true);
  });

  it('caps results at max 30', () => {
    const { results } = searchOperations(registry, 'list', { limit: 999 });
    expect(results.length).toBeLessThanOrEqual(30);
  });

  it('reports destructive flags without shipping schemas', () => {
    const { results } = searchOperations(registry, 'power_action');
    const hit = results.find((r) => r.operation === 'power_action')!;
    expect(hit.destructive).toBe(true);
    expect(hit).toEqual({
      operation: 'power_action',
      method: 'post',
      path: '/api/client/servers/{server}/power',
      destructive: true,
    });
  });
});

describe('describeOperation', () => {
  it('returns full detail plus a call hint for a known operation', () => {
    const d = describeOperation(byName, 'backups_restore_create')!;
    expect(d.method).toBe('post');
    expect(d.destructive).toBe(true);
    expect(d.inputSchema.properties.confirm).toBeDefined();
    expect(d.callHint).toContain('panel_call');
    expect(d.callHint).toContain('confirm');
  });

  it('returns null for unknown operations', () => {
    expect(describeOperation(byName, 'nope_not_real')).toBeNull();
  });
});

describe('suggestOperations', () => {
  it('suggests the right name for a typo', () => {
    expect(suggestOperations(registry, 'backups_restor')).toContain('backups_restore_create');
  });

  it('returns empty for empty input', () => {
    expect(suggestOperations(registry, '')).toEqual([]);
  });
});

describe('summarizeTool', () => {
  it('keeps summaries free of schemas', () => {
    const s = summarizeTool(byName.get('server_list')!);
    expect(s).toEqual({
      operation: 'server_list',
      method: 'get',
      path: '/api/client/servers',
      destructive: false,
    });
    expect(JSON.stringify(s).length).toBeLessThan(200);
  });
});
