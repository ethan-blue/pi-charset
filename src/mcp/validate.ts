// Schema-driven argument validation shared by every tools/call before any work is scheduled.
// A wrong-typed or unknown argument must fail here, with no side effect: the published inputSchema
// promises these types (`additionalProperties: false`), and the native core enforces the same rules.
export interface JsonSchemaLike {
  type?: string;
  /** Array arguments may also arrive as one object, which is wrapped into a one-element array. */
  "x-single-object"?: boolean;
  required?: readonly string[];
  enum?: readonly unknown[];
  properties?: Record<string, JsonSchemaLike>;
  items?: JsonSchemaLike;
  minItems?: number;
  maxItems?: number;
  additionalProperties?: boolean | JsonSchemaLike;
}

export class InputValidationError extends Error {
  constructor(message: string) {
    super(`[INVALID_INPUT; not_applied] ${message}`);
    this.name = "InputValidationError";
  }
}

const describe = (v: unknown): string => (typeof v === "string" ? JSON.stringify(v) : Array.isArray(v) ? "array" : v === null ? "null" : typeof v);

function typeMatches(v: unknown, type: string): boolean {
  switch (type) {
    case "object": return !!v && typeof v === "object" && !Array.isArray(v);
    case "array": return Array.isArray(v);
    case "string": return typeof v === "string";
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "integer": return typeof v === "number" && Number.isInteger(v);
    case "boolean": return typeof v === "boolean";
    default: return true;
  }
}

function typeName(v: unknown): string {
  return Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
}

/** Validate `value` against the subset of JSON Schema the tool schemas use. Throws on the first violation. */
export function validateAgainstSchema(value: unknown, schema: JsonSchemaLike, path: string): void {
  if (schema.type && !typeMatches(value, schema.type)) {
    throw new InputValidationError(`"${path}" must be a ${schema.type} (received ${describe(value)}).`);
  }
  if (schema.enum && !schema.enum.some((e) => e === value)) {
    throw new InputValidationError(`"${path}" must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")} (received ${describe(value)}).`);
  }
  if (schema.type === "object" && value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (obj[key] === undefined) throw new InputValidationError(`"${key}" is required.`);
    }
    if (schema.properties || schema.additionalProperties !== undefined) {
      for (const [key, child] of Object.entries(obj)) {
        const childPath = path ? `${path}.${key}` : key;
        const childSchema = schema.properties?.[key];
        if (childSchema) {
          validateAgainstSchema(child, childSchema, childPath);
        } else if (schema.additionalProperties === false) {
          throw new InputValidationError(`Unknown argument "${key}".`);
        } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
          validateAgainstSchema(child, schema.additionalProperties, childPath);
        }
      }
    }
  }
  if (schema.type === "array" && Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      throw new InputValidationError(`"${path}" must contain at least ${schema.minItems} item(s) (received ${value.length}).`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      throw new InputValidationError(`"${path}" must contain at most ${schema.maxItems} item(s) (received ${value.length}).`);
    }
    if (schema.items) {
      const items = schema.items;
      value.forEach((item, i) => validateAgainstSchema(item, items, `${path}[${i}]`));
    }
  }
}

/**
 * Normalize the documented LLM-argument coercions before validation: an array argument may arrive as a
 * JSON-encoded array string, and an array flagged x-single-object may arrive as one object. Returns a new
 * object; the original arguments are never mutated. Throws on a string that is not a JSON array.
 */
export function normalizeToolArguments(schema: JsonSchemaLike, args: unknown, path: string): unknown {
  if (schema.type === "array") {
    if (typeof args === "string") {
      let parsed: unknown;
      try { parsed = JSON.parse(args); } catch { parsed = undefined; }
      if (Array.isArray(parsed)) args = parsed;
      else if (schema["x-single-object"] && parsed && typeof parsed === "object") args = [parsed];
      else throw new InputValidationError(`"${path}" must be an array (received a string that is not a JSON array).`);
    } else if (schema["x-single-object"] && args && typeof args === "object" && !Array.isArray(args)) {
      args = [args];
    }
    if (Array.isArray(args) && schema.items) {
      const items = schema.items;
      args = args.map((item, i) => normalizeToolArguments(items, item, `${path}[${i}]`));
    }
    return args;
  }
  if (schema.type === "object" && args && typeof args === "object" && !Array.isArray(args) && schema.properties) {
    const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
    for (const [key, child] of Object.entries(out)) {
      const childSchema = schema.properties[key];
      if (childSchema) out[key] = normalizeToolArguments(childSchema, child, path ? `${path}.${key}` : key);
    }
    return out;
  }
  return args;
}

/** Validate the arguments of one tool by name against `tools`; returns the normalized arguments. Throws InputValidationError. */
export function validateToolArguments(tools: readonly { name: string; inputSchema?: JsonSchemaLike }[], toolName: string, args: unknown): Record<string, unknown> {
  if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args))) {
    throw new InputValidationError(`"arguments" must be an object (received ${typeName(args)}).`);
  }
  const tool = tools.find((t) => t.name === toolName);
  if (!tool || !tool.inputSchema) return (args ?? {}) as Record<string, unknown>;
  const normalized = normalizeToolArguments(tool.inputSchema, args ?? {}, "arguments");
  validateAgainstSchema(normalized, tool.inputSchema, "arguments");
  return normalized as Record<string, unknown>;
}
