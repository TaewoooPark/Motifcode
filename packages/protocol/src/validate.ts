/**
 * Runtime validation of tool arguments.
 *
 * The schemas in `schemas.ts` were, until this module existed, documentation:
 * they shaped the prompt and gave the repair ladder's oracle a set of legal key
 * names, and nothing ever checked an actual call against them. So
 * `{"name":"bash","arguments":{}}` ran an empty command, a `timeout_s` of
 * `"abc"` became `NaN` milliseconds, and a tool name nobody registered reached
 * the dispatcher to be answered with a string.
 *
 * A coding harness cannot treat that as cosmetic. The repair ladder exists to
 * recover malformed output, and the more aggressively it recovers, the more
 * important it is that something downstream asks whether the recovered call
 * *means* anything. Parse success is not the goal; running the command the
 * model intended is.
 *
 * One validator, used by every path that can produce a call — strict parse,
 * repaired parse, server-extracted `tool_calls`, and the normalised actions the
 * object and raw channels build. A second implementation anywhere would be a
 * second set of rules, and the gap between them is where the bad call gets in.
 *
 * Scope is deliberately the JSON Schema subset `schemas.ts` actually uses:
 * objects with typed primitive properties, string arrays, enums, `required`,
 * and `additionalProperties: false`. Anything outside that subset is rejected
 * as an unsupported schema rather than waved through — a schema the validator
 * does not understand must not become a call it cannot check.
 */

import { unwrapTool, type JsonSchema, type Tool } from "./types.js";

export interface ValidationError {
  /** Dotted path to the offending value, e.g. `arguments.timeout_s`. */
  path: string;
  message: string;
}

export type ValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; errors: ValidationError[] };

function typeName(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function checkPrimitive(schema: JsonSchema, value: unknown, path: string): ValidationError[] {
  const errors: ValidationError[] = [];
  switch (schema.type) {
    case "string":
      if (typeof value !== "string") {
        errors.push({ path, message: `expected a string, got ${typeName(value)}` });
      }
      break;
    case "number":
    case "integer":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        // `NaN` and `Infinity` are the interesting cases: JSON cannot carry
        // them, but a coercion upstream can invent them, and a NaN timeout is a
        // command that never gets killed.
        errors.push({ path, message: `expected a finite number, got ${typeName(value)}` });
      } else if (schema.type === "integer" && !Number.isInteger(value)) {
        errors.push({ path, message: `expected an integer, got ${value}` });
      }
      break;
    case "boolean":
      if (typeof value !== "boolean") {
        errors.push({ path, message: `expected a boolean, got ${typeName(value)}` });
      }
      break;
    case "array": {
      if (!Array.isArray(value)) {
        errors.push({ path, message: `expected an array, got ${typeName(value)}` });
        break;
      }
      const items = schema.items;
      if (items) {
        value.forEach((item, i) => errors.push(...checkPrimitive(items, item, `${path}[${i}]`)));
      }
      break;
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        errors.push({ path, message: `expected an object, got ${typeName(value)}` });
      }
      break;
    }
    default:
      errors.push({ path, message: `unsupported schema type ${String(schema.type)}` });
  }
  if (errors.length === 0 && schema.enum && !schema.enum.includes(value)) {
    errors.push({ path, message: `must be one of ${schema.enum.map(String).join(", ")}` });
  }
  return errors;
}

/**
 * Control characters that, in these arguments, mean a backslash went missing.
 *
 * Motif writes shell and regex text into JSON strings and often forgets to
 * double the backslash. Most of those mistakes are invalid JSON escapes (`\s`,
 * `\$`) and the repair ladder keeps them as written. Two are not: `\b` and `\f`
 * are valid JSON escapes, so `grep -P "\bfoo\b"` with one backslash parses
 * strictly, decodes to U+0008 around `foo`, and runs as `repaired: false`: a
 * different regex nobody asked for, with nothing to say the call was touched.
 * In `\bimport\s+\{` the same string comes back half preserved and half
 * decoded. The parser cannot tell this from a deliberate `\b`; only the
 * argument's meaning can, which is why the check lives here and not in it.
 *
 * Scoped to arguments where the byte has no honest reading:
 *   - `bash.command` refuses both. A command line that needs a backspace or a
 *     form feed writes it as `printf '\b'`, which in JSON is `\\b`.
 *   - `apply_patch.patch` refuses only U+0008. A form feed on its own line is
 *     an ordinary page break in GNU and Python sources, and a correct patch
 *     against such a file has to carry it in its context lines.
 *   - `term.keystrokes` is left alone. It is sent verbatim to interactive
 *     programs, where backspace and Ctrl-L are real keys.
 *   - `write.content` is left alone. A file may hold either byte (page breaks,
 *     overstruck nroff output), and a mistake there lands in a file the model
 *     reads back, not in a command that has already run.
 */
const DECODED_ESCAPES: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  bash: { command: ["\b", "\f"] },
  apply_patch: { patch: ["\b"] },
};

const ESCAPE_HINT: Readonly<Record<string, string>> = {
  "\b": "U+0008 (backspace), which is what JSON decodes `\\b` to",
  "\f": "U+000C (form feed), which is what JSON decodes `\\f` to",
};

function checkDecodedEscapes(tool: string, key: string, value: string, path: string): ValidationError[] {
  const banned = DECODED_ESCAPES[tool]?.[key];
  if (!banned) return [];
  return banned
    .filter((ch) => value.includes(ch))
    .map((ch) => ({
      path,
      message:
        `contains ${ESCAPE_HINT[ch]}. A backslash meant for the shell or a regex ` +
        "(a `\\b` word boundary, say) must be doubled inside the JSON string: write `\\\\b`, not `\\b`",
    }));
}

export class ToolValidator {
  private readonly byName = new Map<string, JsonSchema>();

  constructor(tools: readonly Tool[]) {
    for (const t of tools) {
      const fn = unwrapTool(t);
      this.byName.set(fn.name, fn.parameters ?? { type: "object" });
    }
  }

  get names(): string[] {
    return [...this.byName.keys()];
  }

  has(name: string): boolean {
    return this.byName.has(name);
  }

  validate(name: string, args: unknown): ValidationResult {
    const schema = this.byName.get(name);
    if (!schema) {
      return {
        ok: false,
        errors: [
          {
            path: "name",
            message: `unknown tool "${name}"; registered: ${this.names.join(", ")}`,
          },
        ],
      };
    }
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      return { ok: false, errors: [{ path: "arguments", message: `expected an object, got ${typeName(args)}` }] };
    }

    const value = args as Record<string, unknown>;
    const props = schema.properties ?? {};
    const errors: ValidationError[] = [];

    for (const key of schema.required ?? []) {
      if (!(key in value) || value[key] === undefined) {
        errors.push({ path: `arguments.${key}`, message: "required" });
      }
    }

    for (const [key, raw] of Object.entries(value)) {
      const propSchema = props[key];
      if (!propSchema) {
        if (schema.additionalProperties === false) {
          errors.push({ path: `arguments.${key}`, message: "not declared by this tool" });
        }
        continue;
      }
      if (raw === undefined) continue;
      const typeErrors = checkPrimitive(propSchema, raw, `arguments.${key}`);
      errors.push(...typeErrors);
      if (typeErrors.length === 0 && typeof raw === "string") {
        errors.push(...checkDecodedEscapes(name, key, raw, `arguments.${key}`));
      }
    }

    return errors.length === 0 ? { ok: true, value } : { ok: false, errors };
  }
}

export function formatErrors(errors: readonly ValidationError[]): string {
  return errors.map((e) => `${e.path}: ${e.message}`).join("; ");
}
