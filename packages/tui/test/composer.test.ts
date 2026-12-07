/**
 * The line editor and its rendering.
 *
 * Code points, not UTF-16 units, and columns, not characters: the cases that
 * matter are the ones where those differ.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer, renderComposer } from "../src/composer.js";

describe("editing", () => {
  it("inserts at the cursor and moves by code point", () => {
    const c = new Composer();
    c.insert("héllo");
    c.left();
    c.left();
    c.insert("X");
    expect(c.text).toBe("hélXlo");
    expect(c.cursor).toBe(4);
  });

  it("never splits an emoji or a Hangul syllable", () => {
    const c = new Composer();
    c.insert("a🙂b한");
    c.end();
    c.backspace();
    expect(c.text).toBe("a🙂b");
    c.left();
    c.left();
    expect(c.cursor).toBe(1);
    c.deleteForward();
    expect(c.text).toBe("ab");
  });

  it("moves and deletes by word", () => {
    const c = new Composer();
    c.insert("fix the parser now");
    c.wordLeft();
    expect(c.cursor).toBe("fix the parser ".length);
    c.deleteWordBack();
    expect(c.text).toBe("fix the now");
    c.home();
    c.wordRight();
    expect(c.cursor).toBe(3);
  });

  it("kills to either end of the current line only", () => {
    const c = new Composer();
    c.insert("first\nsecond line");
    c.left();
    c.left();
    c.left();
    c.left();
    c.killToEnd();
    expect(c.text).toBe("first\nsecond ");
    c.killToStart();
    expect(c.text).toBe("first\n");
  });

  it("moves between lines of a draft and into history at the edges", () => {
    const c = new Composer();
    c.insert("one");
    c.submit();
    c.insert("two");
    c.submit();
    c.insert("ab\ncd");
    // On the last line: down goes nowhere, up moves a line.
    expect(c.down()).toBe(false);
    expect(c.up()).toBe(true);
    expect(c.cursor).toBe(2);
    // On the first line: up browses history, keeping the draft.
    expect(c.up()).toBe(true);
    expect(c.text).toBe("two");
    expect(c.up()).toBe(true);
    expect(c.text).toBe("one");
    expect(c.up()).toBe(false);
    expect(c.down()).toBe(true);
    expect(c.down()).toBe(true);
    expect(c.text).toBe("ab\ncd");
  });

  it("restores the draft's cursor when coming back from history", () => {
    const c = new Composer();
    c.seedHistory(["older"]);
    c.insert("ab🙂cd");
    c.left();
    c.left();
    expect(c.cursor).toBe(3);
    expect(c.up()).toBe(true);
    expect(c.text).toBe("older");
    expect(c.down()).toBe(true);
    expect(c.text).toBe("ab🙂cd");
    expect(c.cursor).toBe(3);
    c.insert("X");
    expect(c.text).toBe("ab🙂Xcd");
    expect(c.cursor).toBe(4);
  });

  it("keeps the draft cursor while browsing several history entries", () => {
    const c = new Composer();
    c.seedHistory(["one", "two"]);
    c.insert("draft");
    c.left();
    c.left();
    c.up();
    c.up();
    c.up();
    expect(c.text).toBe("one");
    c.down();
    c.down();
    expect(c.text).toBe("draft");
    expect(c.cursor).toBe(3);
  });

  it("collapses a long paste to a placeholder and sends the whole thing", () => {
    const c = new Composer();
    const big = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    c.insert("look: ");
    c.paste(big);
    expect(c.text).toBe("look: [paste #1: 30 lines] ");
    c.insert("ok");
    const sent = c.submit();
    expect(sent.startsWith("look: line 0\nline 1")).toBe(true);
    expect(sent.endsWith("line 29 ok")).toBe(true);
    // A short paste is just text.
    c.paste("two\nlines");
    expect(c.text).toBe("two\nlines");
  });

  // xterm.js turns a clipboard's line breaks into CR before bracketed paste, so a
  // raw CR (or CRLF) reaches the composer and would overwrite rows when drawn.
  it("normalizes CR and CRLF line endings in a paste to the same draft as LF", () => {
    const lines = ["첫째 줄 한글🙂", "둘째 줄 café 漢字", "셋째 줄 cursor"];
    const expected = lines.join("\n");
    for (const eol of ["\n", "\r\n", "\r"]) {
      const c = new Composer();
      c.paste(lines.join(eol));
      expect(c.text).toBe(expected);
      expect(c.cursor).toBe([...expected].length);
      c.left();
      expect(c.cursor).toBe([...expected].length - 1);
      expect(c.submit()).toBe(expected);
    }
    const mixed = new Composer();
    mixed.paste("a\r\nb\rc\nd");
    expect(mixed.text).toBe("a\nb\nc\nd");
    expect(mixed.text).not.toContain("\r");
  });

  it("counts a long CR or CRLF paste in normalized lines and sends the normalized text", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    for (const eol of ["\n", "\r\n", "\r"]) {
      const c = new Composer();
      c.paste(lines.join(eol));
      expect(c.text).toBe("[paste #1: 30 lines] ");
      expect(c.submit()).toBe(lines.join("\n"));
    }
  });

  it("trims trailing whitespace on submit and skips repeats in history", () => {
    const c = new Composer();
    c.insert("task  \n");
    expect(c.submit()).toBe("task");
    c.insert("task");
    c.submit();
    c.insert("");
    expect(c.submit()).toBe("");
    expect(c.up()).toBe(true);
    expect(c.text).toBe("task");
    expect(c.up()).toBe(false);
  });
});

describe("rendering", () => {
  it("shows the placeholder with the cursor after the prompt", () => {
    const r = renderComposer({ text: "", cursor: 0 }, { width: 40, placeholder: "type here" });
    expect(r.rows).toEqual([{ prefix: "❯ ", body: "type here" }]);
    expect(r.placeholder).toBe(true);
    expect(r).toMatchObject({ cursorRow: 0, cursorCol: 2 });
  });

  it("wraps by columns and follows the cursor onto the next row", () => {
    const text = "abcdefghij"; // 10 columns, room is 8
    const r = renderComposer({ text, cursor: 10 }, { width: 10 });
    expect(r.rows.map((x) => x.body)).toEqual(["abcdefgh", "ij"]);
    expect(r.rows[1]!.prefix).toBe("  ");
    expect(r).toMatchObject({ cursorRow: 1, cursorCol: 4 });
    const mid = renderComposer({ text, cursor: 8 }, { width: 10 });
    expect(mid).toMatchObject({ cursorRow: 1, cursorCol: 2 });
  });

  it("wraps a wide character whole", () => {
    // "한" is two columns; with 3 columns of room, "ab한" cannot fit on one row.
    const r = renderComposer({ text: "ab한c", cursor: 3 }, { width: 5 });
    expect(r.rows.map((x) => x.body)).toEqual(["ab", "한c"]);
    expect(r).toMatchObject({ cursorRow: 1, cursorCol: 4 });
  });

  it("puts the cursor on a fresh row after a trailing newline", () => {
    const r = renderComposer({ text: "a\n", cursor: 2 }, { width: 20 });
    expect(r.rows.map((x) => x.body)).toEqual(["a", ""]);
    expect(r).toMatchObject({ cursorRow: 1, cursorCol: 2 });
  });

  it("starts a new row when the cursor sits at the end of a full one", () => {
    const r = renderComposer({ text: "abcdefgh", cursor: 8 }, { width: 10 });
    expect(r.rows.map((x) => x.body)).toEqual(["abcdefgh", ""]);
    expect(r).toMatchObject({ cursorRow: 1, cursorCol: 2 });
  });
});

describe("command highlighting layout", () => {
  it.each([5, 8, 20])("preserves text, wrapping and every cursor position at width %i", (width) => {
    const text = "\t\n/model 한글🙂\n/help";
    for (let cursor = 0; cursor <= [...text].length; cursor++) {
      const plain = renderComposer({ text, cursor }, { width });
      const marked = renderComposer({ text, cursor }, { width, commandRange: { start: 2, end: 8 } });
      expect({ ...marked, rows: marked.rows.map(({ commandRange, ...row }) => row) }).toEqual(plain);
      expect(marked.rows.map((r) => r.commandRange ? r.body.slice(r.commandRange.start, r.commandRange.end) : "").join("")).toBe("/model");
    }
  });

  it("converts Unicode command offsets to complete row-local slices", () => {
    const r = renderComposer({ text: "/한🙂 args", cursor: 3 }, { width: 6, commandRange: { start: 0, end: 3 } });
    expect(r.rows.map((row) => row.commandRange ? row.body.slice(row.commandRange.start, row.commandRange.end) : "").join("")).toBe("/한🙂");
    const tiny = renderComposer({ text: "/한🙂 args", cursor: 3 }, { width: 1, commandRange: { start: 0, end: 3 } });
    expect(tiny.rows.filter((row) => row.commandRange).map((row) => row.body)).toEqual(["/", "?", "?"]);
    expect(tiny.rows.filter((row) => row.commandRange).every((row) => row.commandRange!.end === row.body.length)).toBe(true);
  });
});

describe("narrow composer rendering", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("fits a long placeholder after a clipped prompt", () => {
    const rendered = renderComposer({ text: "", cursor: 0 }, { width: 3, prompt: "API key > ", placeholder: "type here" });
    expect(rendered.rows).toEqual([{ prefix: "AP", body: "…" }]);
    expect(rendered).toMatchObject({ cursorRow: 0, cursorCol: 2 });
  });

  it.each(["한a", "한a".normalize("NFD")])("projects %s in one column without changing the draft", (text) => {
    const c = new Composer();
    c.insert(text);
    c.left();
    const rendered = renderComposer(c.snapshot(), { width: 1 });
    expect(rendered.rows).toEqual([{ prefix: "", body: "?" }, { prefix: "", body: "a" }]);
    expect(rendered).toMatchObject({ cursorRow: 1, cursorCol: 0 });
    expect(c.submit()).toBe(text);
  });

  it.each([1, 2])("places the caret inside a decomposed syllable at a full %i-column row boundary", (room) => {
    const syllable = "한".normalize("NFD");
    const opts = { width: 2 + room, prompt: "> " };
    for (const tail of ["", "a", "\na"]) {
      const text = syllable + tail;
      for (const cursor of [1, 2]) {
        const before = renderComposer({ text, cursor }, opts);
        expect(before.rows.map((row) => row.body)).toEqual([room === 1 ? "?" : syllable, tail.trimStart()]);
        expect(before).toMatchObject({ cursorRow: 1, cursorCol: 2 });

        const chars = [...text];
        chars.splice(cursor, 0, "x");
        const inserted = renderComposer({ text: chars.join(""), cursor }, opts);
        expect(inserted.rows[before.cursorRow]!.body.startsWith("x")).toBe(true);
      }
    }
  });

  it("locates the caret after an ambiguous glyph under either terminal policy", () => {
    vi.stubEnv("MOTIF_AMBIGUOUS_WIDTH", "1");
    expect(renderComposer({ text: "Ωa", cursor: 1 }, { width: 4, prompt: "> " }))
      .toMatchObject({ rows: [{ prefix: "> ", body: "Ωa" }], cursorRow: 0, cursorCol: 3 });
    vi.stubEnv("MOTIF_AMBIGUOUS_WIDTH", "2");
    expect(renderComposer({ text: "Ωa", cursor: 1 }, { width: 4, prompt: "> " }))
      .toMatchObject({ rows: [{ prefix: "> ", body: "Ω" }, { prefix: "  ", body: "a" }], cursorRow: 1, cursorCol: 2 });
  });

  it("wraps a rocket emoji and keeps its editing cursor on the physical row", () => {
    const rendered = renderComposer({ text: "ab🚀x", cursor: 2 }, { width: 5, prompt: "> " });
    expect(rendered.rows).toEqual([{ prefix: "> ", body: "ab" }, { prefix: "  ", body: "🚀x" }]);
    expect(rendered).toMatchObject({ cursorRow: 1, cursorCol: 2 });
    expect(renderComposer({ text: "🚀", cursor: 1 }, { width: 1 }))
      .toMatchObject({ rows: [{ prefix: "", body: "?" }, { prefix: "", body: "" }], cursorRow: 1, cursorCol: 0 });
  });

  it("expands a pasted tab across narrow rows without changing its source or cursor index", () => {
    const c = new Composer();
    c.paste("a\tb");
    c.left();
    expect(c.cursor).toBe(2);
    expect(renderComposer(c.snapshot(), { width: 1 })).toMatchObject({
      rows: ["a", " ", " ", " ", " ", "b"].map((body) => ({ prefix: "", body })),
      cursorRow: 5, cursorCol: 0,
    });
    c.left();
    expect(renderComposer(c.snapshot(), { width: 1 })).toMatchObject({ cursorRow: 1, cursorCol: 0 });
    c.right();
    c.right();
    expect(renderComposer(c.snapshot(), { width: 7 })).toMatchObject({ cursorRow: 1, cursorCol: 3 });
    expect(c.submit()).toBe("a\tb");
  });
});

describe("pasted prompt history", () => {
  const block = Array.from({ length: 9 }, (_, i) => `line ${i}`).join("\n");

  it("recalls the expanded paste after its placeholder map is cleared", () => {
    const c = new Composer();
    c.paste(block);
    expect(c.submit()).toBe(block);
    expect(c.up()).toBe(true);
    expect(c.submit()).toBe(block);
    expect(c.historyEntries).toEqual([block]);
  });

  it("recalls a CRLF paste as the same normalized text", () => {
    const c = new Composer();
    c.paste(block.replace(/\n/g, "\r\n"));
    expect(c.submit()).toBe(block);
    expect(c.up()).toBe(true);
    expect(c.submit()).toBe(block);
    expect(c.historyEntries).toEqual([block]);
  });

  it("round-trips normal text and multiple pasted blocks", () => {
    const c = new Composer();
    c.insert("first: ");
    c.paste(block);
    c.insert("second: ");
    c.paste(block.toUpperCase());
    c.insert("done");
    const expected = `first: ${block} second: ${block.toUpperCase()} done`;
    expect(c.submit()).toBe(expected);
    c.up();
    expect(c.submit()).toBe(expected);
  });

  it("deduplicates identical content despite different placeholder identifiers", () => {
    const c = new Composer();
    c.paste(block);
    c.submit();
    c.paste(block);
    c.submit();
    expect(c.historyEntries).toEqual([block]);
  });

  it("preserves an unsent pasted draft when returning from history", () => {
    const c = new Composer();
    c.paste(block);
    c.submit();
    c.insert("draft: ");
    c.paste(block.toUpperCase());
    const shown = c.text;
    expect(c.up()).toBe(true);
    expect(c.text).toBe(block);
    expect(c.down()).toBe(true);
    expect(c.text).toBe(shown);
    expect(c.submit()).toBe(`draft: ${block.toUpperCase()}`);
  });
});
