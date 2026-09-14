import type { JsonSchema } from './spec.js';

const REF_PREFIX = '#/components/schemas/';

/** Deep-clones `schema`, rewriting every `#/components/schemas/X` ref to `#/$defs/X`,
 * and collects the transitive closure of referenced defs into `collected`.
 * Tracks `inProgress` to break cycles: when a ref points to a def currently being
 * expanded, we emit a plain type annotation instead of a `$ref` to avoid recursive
 * schemas that clients cannot parse. */
function rewriteAndCollect(
  schema: JsonSchema,
  allDefs: Record<string, JsonSchema>,
  collected: Record<string, JsonSchema>,
  inProgress: Set<string>,
): JsonSchema {
  if (Array.isArray(schema)) {
    return schema.map((s) => rewriteAndCollect(s, allDefs, collected, inProgress));
  }
  if (schema && typeof schema === 'object') {
    if (typeof schema.$ref === 'string' && schema.$ref.startsWith(REF_PREFIX)) {
      const name = schema.$ref.slice(REF_PREFIX.length);
      if (inProgress.has(name)) {
        // Circular reference detected — emit a plain object type instead of a $ref.
        return { type: 'object' };
      }
      if (!collected[name] && allDefs[name]) {
        inProgress.add(name);
        collected[name] = {}; // placeholder to break cycles before recursing
        collected[name] = rewriteAndCollect(allDefs[name], allDefs, collected, inProgress);
        inProgress.delete(name);
      }
      return { $ref: `#/$defs/${name}` };
    }
    const out: JsonSchema = {};
    for (const [k, v] of Object.entries(schema)) {
      out[k] = rewriteAndCollect(v, allDefs, collected, inProgress);
    }
    return out;
  }
  return schema;
}

/** Inlines only the components.schemas definitions actually referenced (transitively)
 * by `rootSchemas`, so each generated tool ships a minimal, self-contained JSON Schema
 * instead of the whole 700KB spec's worth of defs. */
export function pruneDefs(rootSchemas: JsonSchema[], allDefs: Record<string, JsonSchema>): { schemas: JsonSchema[]; defs: Record<string, JsonSchema> } {
  const collected: Record<string, JsonSchema> = {};
  const schemas = rootSchemas.map((s) => rewriteAndCollect(s, allDefs, collected, new Set()));
  return { schemas, defs: collected };
}
