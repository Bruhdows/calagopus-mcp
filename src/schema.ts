import type { JsonSchema } from './spec.js';

const REF_PREFIX = '#/components/schemas/';

/** Rewrite component refs to local $defs; replace cycles with an object type for client compatibility. */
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
      // Some panel versions reference definitions absent from their own spec.
      if (!Object.hasOwn(allDefs, name)) {
        const { $ref, ...constraints } = schema;
        return rewriteAndCollect(constraints, allDefs, collected, inProgress);
      }
      if (inProgress.has(name)) {
        return { type: 'object' };
      }
      if (!collected[name] && allDefs[name]) {
        inProgress.add(name);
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

/** Include only definitions referenced by these schemas. */
export function pruneDefs(rootSchemas: JsonSchema[], allDefs: Record<string, JsonSchema>): { schemas: JsonSchema[]; defs: Record<string, JsonSchema> } {
  const collected: Record<string, JsonSchema> = {};
  const schemas = rootSchemas.map((s) => rewriteAndCollect(s, allDefs, collected, new Set()));
  return { schemas, defs: collected };
}
