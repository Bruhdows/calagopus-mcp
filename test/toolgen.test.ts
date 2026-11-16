import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { generateTools } from '../src/toolgen.js';
import type { OpenApiSpec } from '../src/spec.js';

const spec: OpenApiSpec = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'openapi.snapshot.json'), 'utf8'),
);

describe('generateTools', () => {
  const tools = generateTools(spec);

  it('generates a tool for every /api/client and /api/admin operation, none for /api/auth or /api/remote', () => {
    let expected = 0;
    for (const [p, methods] of Object.entries(spec.paths)) {
      if (!p.startsWith('/api/client') && !p.startsWith('/api/admin')) continue;
      expected += Object.keys(methods).filter((m) => ['get', 'post', 'put', 'patch', 'delete'].includes(m)).length;
    }
    expect(tools.length).toBe(expected);
    expect(tools.length).toBeGreaterThan(400);
  });

  it('produces compilable schemas for every bundled operation', () => {
    const validator = new AjvJsonSchemaValidator();
    for (const tool of tools) {
      expect(() => validator.getValidator(tool.inputSchema), tool.name).not.toThrow();
    }
  });

  it('preserves constraints next to an unresolved schema reference', () => {
    const incompleteSpec: OpenApiSpec = {
      openapi: '3.1.0', info: { title: 'Test', version: '1' },
      paths: { '/api/client/account': { get: { parameters: [
        { name: 'value', in: 'query', required: true, schema: { $ref: '#/components/schemas/Missing', type: 'string' } },
      ] } } },
    };
    const tool = generateTools(incompleteSpec)[0];
    const validate = new AjvJsonSchemaValidator().getValidator(tool.inputSchema);
    expect(validate({ value: 42 }).valid).toBe(false);
    expect(validate({ value: 'valid' }).valid).toBe(true);
  });

  it('produces globally unique tool names', () => {
    const names = tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('every tool name is a valid identifier (namespace_verb style)', () => {
    for (const t of tools) {
      expect(t.name).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  it('marks DELETE operations, and only DELETE-shaped mutations, as destructive', () => {
    const del = tools.find((t) => t.name === 'files_delete');
    expect(del?.destructive).toBe(true);
    const list = tools.find((t) => t.name === 'server_list');
    expect(list?.destructive).toBe(false);
  });

  it('destructive tools require confirm:true in their input schema', () => {
    const destructiveTools = tools.filter((t) => t.destructive);
    expect(destructiveTools.length).toBeGreaterThan(0);
    for (const t of destructiveTools) {
      expect(t.inputSchema.properties.confirm).toBeDefined();
      expect(t.inputSchema.required).toContain('confirm');
    }
  });

  it('non-destructive tools do not require confirm', () => {
    const t = tools.find((t) => t.name === 'server_list');
    expect(t?.inputSchema.required ?? []).not.toContain('confirm');
  });

  it('power_action is flagged destructive (can kill a running server)', () => {
    const t = tools.find((t) => t.name === 'power_action');
    expect(t?.destructive).toBe(true);
  });

  it('name-override destructive tools stay flagged even when their generated name has no delete/kill/restore word', () => {
    const t = tools.find((t) => t.name === 'databases_rotate_password_create');
    expect(t?.destructive).toBe(true);
  });

  it('resolves $ref schemas into a self-contained $defs block per tool', () => {
    const t = tools.find((t) => t.name === 'power_action')!;
    expect(t.inputSchema.$defs?.ServerPowerAction?.enum).toEqual(['start', 'stop', 'restart', 'kill']);
    expect(t.inputSchema.properties.action.$ref).toBe('#/$defs/ServerPowerAction');
  });

  it('flattens the JSON request body object into the tool input alongside path/query params', () => {
    const t = tools.find((t) => t.name === 'backups_create')!;
    expect(t.inputSchema.properties.server).toBeDefined();
    expect(t.inputSchema.properties.ignored_files).toBeDefined();
  });

  it('handles text/plain request bodies as a "content" string field', () => {
    const t = tools.find((t) => t.name === 'files_write')!;
    expect(t.bodyMode).toBe('text');
    expect(t.inputSchema.properties.content).toBeDefined();
  });

  it('covers every required category from the spec', () => {
    const names = new Set(tools.map((t) => t.name));
    const mustExist = [
      'server_list', 'server_get', 'power_action',
      'files_list', 'files_read', 'files_write', 'files_delete', 'files_compress', 'files_decompress', 'files_search',
      'backups_list', 'backups_create', 'backups_get', 'backups_delete', 'backups_download', 'backups_restore_create',
      'databases_list', 'databases_create', 'databases_delete', 'databases_rotate_password_create',
      'schedules_list', 'schedules_create', 'schedules_delete', 'schedules_trigger',
      'subusers_list', 'subusers_create', 'subusers_update', 'subusers_delete',
      'network_list', 'network_create', 'network_update', 'network_delete',
      'startup_variables_list', 'startup_variables_update',
      'admin_users_list', 'admin_nodes_list', 'admin_locations_list', 'admin_nests_list',
    ];
    for (const n of mustExist) {
      expect(names.has(n), `expected tool "${n}" to exist`).toBe(true);
    }
  });
});
