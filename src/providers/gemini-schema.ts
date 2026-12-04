import { compareCodeUnits, sortJsonKeys } from './cache-pinning.js';
import type { ToolSpec } from './types.js';

/**
 * Gemini function-declaration `parameters` accept only an OpenAPI 3.0 subset
 * (the Schema object), while our tool schemas are JSON Schema draft-7 from zod:
 * `additionalProperties: false` on every strict object, `type: [...]` unions,
 * `propertyNames` on records, `oneOf`, `const`, boolean exclusive bounds, and
 * format values Gemini does not know. Gemini rejects several of those with a
 * 400, so schemas are rewritten into the subset here.
 *
 * The rewrite only widens or drops constraints (a record becomes a plain
 * object, a numeric enum becomes min/max branches): the harness still
 * validates tool arguments against the real zod schema when a call comes back.
 */

type Schema = Record<string, unknown>;

/** Keys Gemini's Schema object understands; everything else is dropped. */
const ALLOWED_KEYS = new Set([
  'type',
  'format',
  'title',
  'description',
  'nullable',
  'default',
  'items',
  'properties',
  'required',
  'enum',
  'anyOf',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'pattern',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
  'propertyOrdering',
]);

/** Format values Gemini accepts, per schema type. Anything else is dropped. */
const ALLOWED_FORMATS: Record<string, ReadonlySet<string>> = {
  string: new Set(['enum', 'date-time', 'byte']),
  integer: new Set(['int32', 'int64']),
  number: new Set(['float', 'double']),
};

const MAX_REF_DEPTH = 10;

function isRecord(v: unknown): v is Schema {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Local `$ref` target (`#/$defs/Name`, `#/definitions/Name`), or undefined. */
function refTarget(ref: unknown, defs: Schema): Schema | undefined {
  if (typeof ref !== 'string') return undefined;
  const m = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(ref);
  if (!m?.[1]) return undefined;
  const target = defs[decodeURIComponent(m[1])];
  return isRecord(target) ? target : undefined;
}

/** Enum values as Gemini can express them: string enums natively, the rest as branches. */
function enumFields(values: readonly unknown[]): Schema {
  const strings = values.filter((v): v is string => typeof v === 'string');
  const numbers = values.filter((v): v is number => typeof v === 'number');
  const hasBool = values.some((v) => typeof v === 'boolean');
  const nullable = values.some((v) => v === null);
  const branches: Schema[] = [];
  if (strings.length) branches.push({ type: 'string', enum: strings });
  for (const n of numbers)
    branches.push({
      type: Number.isInteger(n) ? 'integer' : 'number',
      minimum: n,
      maximum: n,
    });
  if (hasBool) branches.push({ type: 'boolean' });
  if (!branches.length) return nullable ? { nullable: true } : {};
  const out: Schema =
    branches.length === 1 ? { ...branches[0] } : { anyOf: branches };
  if (nullable) out.nullable = true;
  return out;
}

/** Merge `allOf` object subschemas into one object schema; undefined when they don't merge. */
function mergeAllOf(parts: readonly Schema[]): Schema | undefined {
  const merged: Schema = { type: 'object', properties: {}, required: [] };
  const props = merged.properties as Schema;
  const required = new Set<string>();
  for (const part of parts) {
    if (part.type !== undefined && part.type !== 'object') return undefined;
    if (isRecord(part.properties))
      for (const [k, v] of Object.entries(part.properties)) props[k] = v;
    if (Array.isArray(part.required))
      for (const r of part.required) if (typeof r === 'string') required.add(r);
    for (const [k, v] of Object.entries(part)) {
      if (k === 'type' || k === 'properties' || k === 'required') continue;
      if (k in merged) return undefined;
      merged[k] = v;
    }
  }
  merged.required = [...required];
  if (!Object.keys(props).length) delete merged.properties;
  if (!required.size) delete merged.required;
  return merged;
}

function sanitize(node: unknown, defs: Schema, depth: number): Schema {
  if (!isRecord(node)) return {};
  if (depth > MAX_REF_DEPTH) return {};

  const target = refTarget(node.$ref, defs);
  if (target) {
    const resolved = sanitize(target, defs, depth + 1);
    const siblings: Schema = { ...node };
    delete siblings.$ref;
    return { ...resolved, ...sanitize(siblings, defs, depth + 1) };
  }
  if (typeof node.$ref === 'string') return {}; // unresolvable ref: widen to anything

  const out: Schema = {};
  for (const [key, value] of Object.entries(node)) {
    if (!ALLOWED_KEYS.has(key)) continue;
    out[key] = value;
  }

  // allOf / oneOf: Gemini has neither; merge objects, otherwise widen to anyOf.
  const combinator = Array.isArray(node.allOf)
    ? node.allOf
    : Array.isArray(node.oneOf)
      ? node.oneOf
      : undefined;
  if (combinator) {
    const parts = combinator.map((p) => sanitize(p, defs, depth + 1));
    const merged = Array.isArray(node.allOf) ? mergeAllOf(parts) : undefined;
    if (merged) Object.assign(out, merged);
    else out.anyOf = parts;
  }
  if (Array.isArray(node.anyOf)) out.anyOf = node.anyOf.map((p) => sanitize(p, defs, depth + 1));

  // const / enum: Gemini enums are string-only, so route through enumFields.
  const enumValues = Array.isArray(node.enum)
    ? node.enum
    : 'const' in node
      ? [node.const]
      : undefined;
  if (enumValues) {
    const fields = enumFields(enumValues);
    delete out.enum;
    Object.assign(out, fields);
  }

  // type: a single string, or an array (union, possibly with null).
  if (Array.isArray(node.type)) {
    const types = node.type.filter((t): t is string => typeof t === 'string');
    const nonNull = types.filter((t) => t !== 'null');
    if (types.includes('null')) out.nullable = true;
    if (nonNull.length === 1) out.type = nonNull[0];
    else if (nonNull.length > 1) {
      delete out.type;
      out.anyOf = nonNull.map((t) => ({ type: t }));
    } else delete out.type;
  } else if (node.type === 'null') {
    delete out.type;
    out.nullable = true;
  } else if (typeof out.type !== 'string') {
    // No usable type on the node itself; keep one enumFields may have assigned.
    delete out.type;
  }

  if (typeof out.format === 'string') {
    const allowed = typeof out.type === 'string' ? ALLOWED_FORMATS[out.type] : undefined;
    if (!allowed?.has(out.format)) delete out.format;
  }

  // Boolean exclusive bounds are draft-7; Gemini takes numbers. Dropping widens by a hair.
  if (typeof out.exclusiveMinimum !== 'number') delete out.exclusiveMinimum;
  if (typeof out.exclusiveMaximum !== 'number') delete out.exclusiveMaximum;

  if (isRecord(node.properties)) {
    const props: Schema = {};
    for (const [k, v] of Object.entries(node.properties)) props[k] = sanitize(v, defs, depth + 1);
    out.properties = props;
    out.propertyOrdering = Object.keys(props).sort(compareCodeUnits);
    if (out.type === undefined && out.anyOf === undefined) out.type = 'object';
  }
  if (Array.isArray(node.required)) {
    const required = node.required.filter((r): r is string => typeof r === 'string');
    if (required.length) out.required = required;
    else delete out.required;
  }
  if (Array.isArray(node.items)) {
    // Tuple form: Gemini items is a single schema; widen to anyOf of the tuple entries.
    out.items = { anyOf: node.items.map((p) => sanitize(p, defs, depth + 1)) };
  } else if (node.items !== undefined) {
    out.items = sanitize(node.items, defs, depth + 1);
  }

  return out;
}

/**
 * Rewrite a JSON Schema (draft-7, as zod emits) into Gemini's OpenAPI subset.
 * The result is a function-declaration `parameters` object: always an object
 * schema, keys ready for stable serialization by the caller.
 */
export function sanitizeGeminiSchema(schema: unknown): Schema {
  const root = isRecord(schema) ? schema : {};
  const defs: Schema = {
    ...(isRecord(root.$defs) ? root.$defs : {}),
    ...(isRecord(root.definitions) ? root.definitions : {}),
  };
  const out = sanitize(root, defs, 0);
  if (out.type !== 'object') {
    const rest: Schema = { ...out };
    delete rest.type;
    return { type: 'object', properties: {}, ...rest };
  }
  if (!isRecord(out.properties)) out.properties = {};
  return out;
}

/** Gemini `tools` payload: declarations sorted by name, schemas sanitized and key-sorted. */
export function toGeminiTools(
  tools: readonly ToolSpec[],
): { functionDeclarations: { name: string; description: string; parameters: Schema }[] }[] {
  if (!tools.length) return [];
  return [
    {
      functionDeclarations: [...tools]
        .sort((a, b) => compareCodeUnits(a.name, b.name))
        .map((t) => ({
          name: t.name,
          description: t.description,
          parameters: sortJsonKeys(sanitizeGeminiSchema(t.inputSchema)) as Schema,
        })),
    },
  ];
}
