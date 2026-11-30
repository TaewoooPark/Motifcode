/**
 * `@` mentions in the draft.
 *
 * Claude Code's convention: `@` followed by a path attaches that file to the
 * message, and typing it opens a picker. The `@` must start a word, so an
 * email address does not count as a mention. A picked path is quoted when
 * the unquoted form would split it or change the path.
 */

export interface Mention {
  /** Code-point index of the `@`. */
  start: number;
  /** Code-point index just past the token. */
  end: number;
  /** What follows the `@`, up to the cursor. */
  query: string;
}

export interface ParsedMention {
  value: string;
  quoted: boolean;
}

/** The mention the cursor is inside, or null. */
export function mentionAt(text: string, cursor: number): Mention | null {
  const chars = [...text];
  const at = Math.min(cursor, chars.length);
  let end = at;
  while (end < chars.length && !/\s/.test(chars[end]!)) end++;
  // Completing a directory keeps the picker open. Match a closed quoted
  // prefix here so even a directory with spaces can be narrowed by typing.
  const directory = /(?:^|\s)(@"((?:[^"\\\n]|\\.)*\/)"(\S*))$/.exec(chars.slice(0, at).join(""));
  if (directory) {
    return {
      start: at - [...directory[1]!].length,
      end,
      query: decodeQuotedPath(directory[2]!) + directory[3]!,
    };
  }
  let start = at;
  while (start > 0 && !/\s/.test(chars[start - 1]!)) start--;
  if (chars[start] !== "@") return null;
  return { start, end, query: chars.slice(start + 1, at).join("") };
}

/** Separate prose punctuation from an unquoted mention. */
export function stripMentionPunctuation(value: string): string {
  return value.replace(/[.,;:!?)]+$/, "");
}

/** How a chosen path is written after `@`. */
export function formatMention(path: string): string {
  // A literal `"` would otherwise be read as the quoting itself, so it is
  // quoted and escaped too: `"notes"` becomes `@"\"notes\""`.
  if (!/[\s"]/.test(path) && stripMentionPunctuation(path) === path) return path;
  return `"${path.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

function decodeQuotedPath(path: string): string {
  // Leave backslashes that are part of the path, such as C:\my dir\a.txt.
  return path.replace(/\\(["\\])/g, "$1");
}

/** Every `@token` in a message, retaining quoted paths as literal values. */
export function parseMentions(text: string): ParsedMention[] {
  const out: ParsedMention[] = [];
  for (const [, encoded, plain] of text.matchAll(/(?:^|\s)@(?:"((?:[^"\\\n]|\\.)+)"(?=$|\s)|(\S+))/g)) {
    if (encoded === undefined) out.push({ value: plain!, quoted: false });
    else out.push({ value: decodeQuotedPath(encoded), quoted: true });
  }
  return out;
}

/** The values of the mentions in a message. */
export function mentionsIn(text: string): string[] {
  return parseMentions(text).map(({ value }) => value);
}
