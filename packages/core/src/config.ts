/**
 * Where the endpoint, the model id and the API key come from.
 *
 * Motif-3 is reached through a hosted OpenAI-compatible endpoint now, and a
 * hosted endpoint has a credential. That changes two things a local server
 * never had to think about.
 *
 * The key must not leak. It is read here and handed to the transport as a
 * value; it is never written into `process.env`, because everything the agent
 * runs — `bash`, `term`, `git apply`, project hooks — inherits that
 * environment, and a model that runs `env` to look around would otherwise put
 * the credential into a tool result, and from there into the journal. The CLI
 * goes one step further and removes the provider keys from its own environment
 * once it has been read; see `withholdSecrets`.
 *
 * It has to be findable. A `.env` file next to where the command is typed, or
 * under `~/.motif/`, is read for connection settings and provider keys,
 * without copying anything into the environment. Precedence is
 * the usual one: an explicit flag, then the process environment, then the
 * files in order.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { updatePrivateFile } from "./private-file.js";

/** The hosted endpoint Motif-3 is served from. The `/v1` is added per request. */
export const DEFAULT_ENDPOINT = "https://openrouter.ai/api";
/** The model id the hosted endpoint routes to Motif-3. */
export const DEFAULT_MODEL = "motif-technologies/motif-3";
const LEGACY_MODEL = "motif/motif-3";

export const ENV_ENDPOINT = "MOTIF_ENDPOINT";
export const ENV_MODEL = "MOTIF_MODEL";
export const ENV_API_KEY = "MOTIF_API_KEY";
export const ENV_OPENROUTER_API_KEY = "OPENROUTER_API_KEY";
export const ENV_MORPHFACTORY_API_KEY = "MOTIF_MORPHFACTORY_API_KEY";

export type ProviderId = "openrouter" | "infron" | "morphfactory";

export const PROVIDERS = {
  openrouter: {
    label: "OpenRouter",
    endpoint: DEFAULT_ENDPOINT,
    model: DEFAULT_MODEL,
    apiKeyEnv: ENV_OPENROUTER_API_KEY,
    keyPage: "https://openrouter.ai/settings/keys",
  },
  infron: {
    label: "Infron",
    endpoint: "https://llm.onerouter.pro",
    model: LEGACY_MODEL,
    apiKeyEnv: ENV_API_KEY,
    keyPage: "https://infron.ai/dashboard/apiKeys",
  },
  morphfactory: {
    label: "Morphfactory (BETA)",
    endpoint: "https://api-cbt.morphfactory.io",
    model: LEGACY_MODEL,
    apiKeyEnv: ENV_MORPHFACTORY_API_KEY,
    keyPage: "https://cbt.morphfactory.io/console?view=keys",
  },
} as const satisfies Record<ProviderId, { label: string; endpoint: string; model: string; apiKeyEnv: string; keyPage: string }>;

export interface EndpointConfig {
  endpoint: string;
  model: string;
  apiKey?: string;
  /** Where each value came from, so a wrong file is findable from the output. */
  sources: { endpoint: string; model: string; apiKey?: string };
}

export interface ResolveOptions {
  flags?: { endpoint?: string; model?: string };
  env?: NodeJS.ProcessEnv;
  /**
   * What to fall back to when nothing else names a value — a settings file's
   * choice, below the environment and the flags. Absent, the built-in
   * defaults apply.
   */
  defaults?: { endpoint?: string; model?: string };
  /**
   * `.env` files to read, in order of precedence. Defaults to `.env` in the
   * current directory and then `~/.motif/.env`. A path that does not exist is
   * skipped; one that exists but does not parse is an error, because a key
   * that silently fails to load surfaces later as a 401 with no explanation.
   */
  dotenvPaths?: string[];
}

/**
 * Parse a dotenv file.
 *
 * `KEY=value`, `export KEY=value`, single or double quotes, `#` comments, and
 * a trailing ` # comment` on an unquoted value. Anything else — a stray line
 * of Python, say — is ignored rather than rejected, so a file that carries
 * notes alongside the keys still loads.
 */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!;
    let value = m[2]!.trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\n/g, "\n").replace(/\\"/g, '"');
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    } else {
      const hash = value.search(/\s#/);
      if (hash !== -1) value = value.slice(0, hash).trim();
    }
    out[key] = value;
  }
  return out;
}

/**
 * The base URL a request is built on.
 *
 * Trailing slashes go, and so does a trailing `/v1`: the OpenAI SDKs take the
 * base URL *with* `/v1`, so that is the form people copy out of a vendor's
 * example, and the transport appends `/v1/chat/completions` itself. Accepting
 * both means the pasted value works instead of producing `/v1/v1/...` and a
 * 404 that reads as the endpoint being down.
 */
export function normalizeEndpoint(raw: string): string {
  return raw.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** Only the official Infron base URL supports its credits/accounting API. */
export function isInfronEndpoint(endpoint: string): boolean {
  const value = endpoint.trim();
  const origin = /^https:\/\/llm\.onerouter\.pro(?=\/|$)/i.exec(value)?.[0];
  return origin !== undefined && ["", "/", "/v1", "/v1/"].includes(value.slice(origin.length));
}

/** Identify a supported provider without matching lookalike hosts or custom paths. */
export function providerForEndpoint(endpoint: string): ProviderId | undefined {
  if (isInfronEndpoint(endpoint)) return "infron";
  try {
    const url = new URL(normalizeEndpoint(endpoint));
    if (url.username || url.password || url.search || url.hash) return undefined;
    const base = url.origin + url.pathname.replace(/\/$/, "");
    if (base === PROVIDERS.openrouter.endpoint) return "openrouter";
    if (base === PROVIDERS.morphfactory.endpoint) return "morphfactory";
  } catch { /* A custom or invalid endpoint is not a provider preset. */ }
  return undefined;
}

/** Transports append /v1 to their already-normalized base when making the request. */
export function isOpenRouterTransportEndpoint(base: string): boolean {
  return providerForEndpoint(base + "/v1") === "openrouter";
}

/** Custom servers retain the legacy key. Each preset reads its own credential. */
export function apiKeyEnvForEndpoint(endpoint: string): string {
  const provider = providerForEndpoint(endpoint);
  return provider ? PROVIDERS[provider].apiKeyEnv : ENV_API_KEY;
}

function defaultModelForEndpoint(endpoint: string): string {
  const provider = providerForEndpoint(endpoint);
  return provider ? PROVIDERS[provider].model : LEGACY_MODEL;
}

/** Keep a custom model, but translate a previous endpoint's Motif-3 preset. */
export function modelForEndpointChange(model: string, previousEndpoint: string | undefined, endpoint: string): string {
  if (!previousEndpoint || model !== defaultModelForEndpoint(previousEndpoint)) return model;
  return defaultModelForEndpoint(endpoint);
}

export function defaultDotenvPaths(cwd = process.cwd()): string[] {
  return [join(cwd, ".env"), join(homedir(), ".motif", ".env")];
}

function readDotenv(path: string): Record<string, string> | undefined {
  if (!existsSync(path)) return undefined;
  return parseDotenv(readFileSync(path, "utf8"));
}

export function resolveEndpointConfig(opts: ResolveOptions = {}): EndpointConfig {
  const env = opts.env ?? process.env;
  const files: { path: string; values: Record<string, string> }[] = [];
  for (const path of opts.dotenvPaths ?? defaultDotenvPaths()) {
    const values = readDotenv(path);
    if (values) files.push({ path, values });
  }

  const pick = (
    flag: string | undefined,
    key: string,
    setting?: string,
  ): { value: string; source: string; pairedEndpoint?: string } | undefined => {
    if (flag !== undefined && flag !== "") return { value: flag, source: "flag" };
    const fromEnv = env[key];
    if (fromEnv !== undefined && fromEnv !== "") return { value: fromEnv, source: `environment ${key}` };
    for (const f of files) {
      const v = f.values[key];
      if (v !== undefined && v !== "") return { value: v, source: `${f.path} (${key})`, pairedEndpoint: f.values[ENV_ENDPOINT] };
    }
    return setting === undefined ? undefined : { value: setting, source: "settings", pairedEndpoint: opts.defaults?.endpoint };
  };

  // A key-only installation can keep using its provider before it saves a preset.
  const endpoint = pick(opts.flags?.endpoint, ENV_ENDPOINT, opts.defaults?.endpoint) ?? {
    value: Object.values(PROVIDERS).find(provider => pick(undefined, provider.apiKeyEnv))?.endpoint ?? DEFAULT_ENDPOINT,
    source: "default",
  };
  const normalizedEndpoint = normalizeEndpoint(endpoint.value);
  // A provider selection saves its endpoint and model together. When an
  // endpoint override supersedes that pair, use the new provider's slug.
  // An explicit model flag or environment variable has no paired endpoint.
  const selectedModel = pick(opts.flags?.model, ENV_MODEL, opts.defaults?.model);
  const model = selectedModel
    ? modelForEndpointChange(selectedModel.value, selectedModel.pairedEndpoint, normalizedEndpoint)
    : defaultModelForEndpoint(normalizedEndpoint);
  const apiKey = pick(undefined, apiKeyEnvForEndpoint(normalizedEndpoint));

  return {
    endpoint: normalizedEndpoint,
    model,
    ...(apiKey ? { apiKey: apiKey.value } : {}),
    sources: {
      endpoint: endpoint.source,
      model: selectedModel?.value === model ? selectedModel.source : "default",
      ...(apiKey ? { apiKey: apiKey.source } : {}),
    },
  };
}

/**
 * Remove the credential from an environment that child processes will inherit.
 *
 * Called by the CLI once the key has been read. The tools the model drives run
 * with the harness's environment, and so does `git apply`; a key left in it is
 * one `env` away from a tool result, and tool results are journalled.
 */
export function withholdSecrets(env: NodeJS.ProcessEnv): void {
  delete env[ENV_OPENROUTER_API_KEY];
  delete env[ENV_API_KEY];
  delete env[ENV_MORPHFACTORY_API_KEY];
}

/** Names a person lists to let a credential through to the tools anyway. */
export const ENV_SHELL_PASS = "MOTIF_SHELL_PASS_ENV";

/**
 * Parts of a variable name that mark it as a credential, matched anywhere in
 * the upper-cased name. `PASS` on its own is deliberately not one of them:
 * `GIT_ASKPASS` and `SSH_ASKPASS` hold the path of a program git needs to ask
 * for a password, not a password.
 */
const SECRET_NAME_PARTS = ["TOKEN", "SECRET", "PASSWORD", "PASSWD", "PASSPHRASE", "CREDENTIAL", "API_KEY", "APIKEY", "PRIVATE_KEY", "ACCESS_KEY"];
/** Credentials whose names carry none of those parts. */
const SECRET_NAMES = new Set(["MYSQL_PWD", "NPM_CONFIG__AUTH"]);

/**
 * The environment a command the agent runs is given: `bash`, `term`,
 * `git apply` and a `!command` typed at the prompt.
 *
 * `withholdSecrets` removes the model keys, but the person's shell usually
 * holds more than that — a `GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY`, an
 * `NPM_TOKEN` — and every one of them was one `env` away from a tool result,
 * the next model request and the journal.
 *
 * A denylist, where the hook environment is an allowlist. A hook is a
 * formatter with no reason to see anything but `PATH`; `bash` is the person's
 * own development shell, and it needs whatever they set up for it: `NVM_DIR`,
 * `JAVA_HOME`, `GOPATH`, a proxy, a `PKG_CONFIG_PATH`. An allowlist would break
 * builds in ways nobody could predict from the list. So the names that look
 * like credentials go, and everything else stays. `SSH_AUTH_SOCK` stays: its
 * value is the path of a socket, not a key, and `git push` over SSH needs it.
 *
 * A credential the person does want the agent to use — `gh` or `npm publish`
 * driven through `bash` — is let through by naming it in
 * `MOTIF_SHELL_PASS_ENV` (`GITHUB_TOKEN,NPM_TOKEN`). That is read from the
 * process environment only: a `.env` is never copied into it, so a cloned
 * repository cannot opt itself in. The model keys stay out regardless; they
 * have already been withheld, and naming them changes nothing.
 */
export function toolEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const pass = new Set((env[ENV_SHELL_PASS] ?? "").split(/[\s,]+/).filter((name) => name !== ""));
  const modelKeys = new Set<string>([ENV_OPENROUTER_API_KEY, ENV_API_KEY, ENV_MORPHFACTORY_API_KEY]);
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (modelKeys.has(upper)) continue;
    const secret = SECRET_NAMES.has(upper) || SECRET_NAME_PARTS.some((part) => upper.includes(part));
    if (secret && !pass.has(name)) continue;
    out[name] = value;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* writing the credential                                              */
/* ------------------------------------------------------------------ */

/** Where a key typed at the terminal is kept: `~/.motif/.env`. */
export function defaultEnvPath(home = homedir()): string {
  return join(home, ".motif", ".env");
}

function quoteDotenvValue(value: string): string {
  return /[\s#"'\\]/.test(value) ? `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : value;
}

function editDotenvKey(text: string, key: string, replacement?: string): string {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  let found = false;
  const edited = text.replace(/^[^\n]+(?:\n|$)/gm, row => {
    const name = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(row.trim())?.[1];
    if (name !== key) return row;
    if (found || replacement === undefined) return "";
    found = true;
    const ending = row.endsWith("\r\n") ? "\r\n" : row.endsWith("\n") ? "\n" : newline;
    return replacement + ending;
  });
  if (found || replacement === undefined) return edited;
  return edited + (edited && !edited.endsWith("\n") ? newline : "") + replacement + newline;
}

/** Replace the first active assignment and remove duplicates that could override it. */
export function upsertDotenv(text: string, key: string, value: string): string {
  return editDotenvKey(text, key, key + "=" + quoteDotenvValue(value));
}

/** Remove every active assignment for this key, preserving unrelated bytes. */
export function removeDotenvKey(text: string, key: string): string {
  return editDotenvKey(text, key);
}

/**
 * Write the API key to a dotenv file, creating `~/.motif` on the way.
 *
 * The directory is made 0700 and the file 0600: the key is the one thing in
 * this harness that must not be readable by another account on the machine.
 * An existing file keeps its other lines. Returns the path written.
 */
export function saveApiKey(apiKey: string, path = defaultEnvPath(), provider: ProviderId = "infron"): string {
  saveApiKeyWithRollback(apiKey, path, provider);
  return path;
}

/** Save a verified candidate; its undo restores only this provider while that candidate is still current. */
export function saveApiKeyWithRollback(apiKey: string, path: string, provider: ProviderId): () => boolean {
  const name = PROVIDERS[provider].apiKeyEnv;
  let previous: string | undefined;
  updatePrivateFile(path, existing => {
    previous = parseDotenv(existing ?? "")[name];
    return upsertDotenv(existing ?? "", name, apiKey);
  });
  return () => {
    if (previous === apiKey || !existsSync(path)) return false;
    return updatePrivateFile(path, existing => {
      if (existing === undefined || parseDotenv(existing)[name] !== apiKey) return undefined;
      return previous === undefined ? removeDotenvKey(existing, name) : upsertDotenv(existing, name, previous);
    });
  };
}

/** Remove the API key from the file; true when there was one to remove. */
export function forgetApiKey(path = defaultEnvPath(), provider: ProviderId = "infron"): boolean {
  if (!existsSync(path)) return false;
  return updatePrivateFile(path, existing => {
    if (existing === undefined) return undefined;
    const next = removeDotenvKey(existing, PROVIDERS[provider].apiKeyEnv);
    return next === existing ? undefined : next;
  });
}
