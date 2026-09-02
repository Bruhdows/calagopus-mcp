import type { JsonSchema } from './spec.js';

const REF_PREFIX = '#/components/schemas/';

/** Deep-clones `schema`, rewriting every `#/components/schemas/X` ref to `#/$defs/X`,
 * and collects the transitive closure of referenced defs into `collected`. */
function rewriteAndCollect(schema: JsonSchema, allDefs: Record<string, JsonSchema>, collected: Record<string, JsonSchema>): JsonSchema {
  if (Array.isArray(schema)) {
    return schema.map((s) => rewriteAndCollect(s, allDefs, collected));
  }
  if (schema && typeof schema === 'object') {
    if (typeof schema.$ref === 'string' && schema.$ref.startsWith(REF_PREFIX)) {
      const name = schema.$ref.slice(REF_PREFIX.length);
      if (!collected[name] && allDefs[name]) {
        collected[name] = {}; // placeholder to break cycles before recursing
        collected[name] = rewriteAndCollect(allDefs[name], allDefs, collected);
      }
      return { $ref: `#/$defs/${name}` };
    }
    const out: JsonSchema = {};
    for (const [k, v] of Object.entries(schema)) {
      out[k] = rewriteAndCollect(v, allDefs, collected);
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
  const schemas = rootSchemas.map((s) => rewriteAndCollect(s, allDefs, collected));
  return { schemas, defs: collected };
}
