import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type JsonSchema = Record<string, any>;

export interface OpenApiOperation {
  operationId?: string;
  parameters?: Array<{ name: string; in: string; required?: boolean; description?: string; schema?: JsonSchema }>;
  requestBody?: { required?: boolean; content?: Record<string, { schema?: JsonSchema }> };
  responses?: Record<string, any>;
}

export interface OpenApiSpec {
  openapi: string;
  info: { title: string; version: string };
  paths: Record<string, Record<string, OpenApiOperation>>;
  components?: { schemas?: Record<string, JsonSchema> };
}

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** Fetches {panelUrl}/openapi.json. Falls back to the bundled snapshot taken at build time
 * if the panel is unreachable (e.g. running offline against a recorded spec for tests). */
export async function loadOpenApiSpec(panelUrl: string): Promise<OpenApiSpec> {
  const url = `${panelUrl}/openapi.json`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as OpenApiSpec;
  } catch (err) {
    const snapshotPath = bundledSnapshotPath();
    if (fs.existsSync(snapshotPath)) {
      console.error(
        `[calagopus-mcp] Could not fetch ${url} (${(err as Error).message}); using bundled openapi.snapshot.json instead.`,
      );
      return JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    }
    throw new Error(`Failed to fetch OpenAPI spec from ${url}: ${(err as Error).message}`);
  }
}

function bundledSnapshotPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/spec.js -> ../openapi.snapshot.json ; src/spec.ts (tsx dev) -> ../openapi.snapshot.json
  return path.join(here, '..', 'openapi.snapshot.json');
}

export function isHttpMethod(m: string): m is HttpMethod {
  return (HTTP_METHODS as readonly string[]).includes(m);
}
