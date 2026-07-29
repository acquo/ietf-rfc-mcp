import { describe, expect, it } from "vitest";

import {
  depaginate,
  findSection,
  parseSections,
  sliceSubtree,
} from "../src/rfctext";

/** A miniature pre-2019 RFC: two pages, footer + form feed + running header. */
const PAGINATED = [
  "RFC 2616                        HTTP/1.1                       June 1999",
  "",
  "1. Introduction",
  "",
  "   This document defines the protocol referred to as HTTP/1.1, and is a",
  "   continuation of a sentence that",
  "",
  "Fielding, et al.            Standards Track                     [Page 1]",
  "\fRFC 2616                        HTTP/1.1                       June 1999",
  "",
  "   spans the page boundary.",
  "",
  "2. Notational Conventions",
  "",
  "   Nothing to see here.",
  "",
  "Fielding, et al.            Standards Track                     [Page 2]",
].join("\n");

describe("depaginate", () => {
  it("removes page footers, form feeds and running headers", () => {
    const text = depaginate(PAGINATED);

    expect(text).not.toContain("\f");
    expect(text).not.toContain("[Page 1]");
    expect(text).not.toContain("[Page 2]");
    // Only the very first running header survives — it is the document header,
    // not a repeat.
    expect(text.match(/HTTP\/1\.1\s+June 1999/g)).toHaveLength(1);
  });

  it("rejoins a sentence that runs over the bottom of a page", () => {
    const text = depaginate(PAGINATED);
    expect(text).toContain("a sentence that\n   spans the page boundary.");
  });

  it("keeps the paragraph break when a page ends on a finished sentence", () => {
    const text = depaginate(
      [
        "   A paragraph that ends cleanly.",
        "",
        "Author, et al.              Standards Track                     [Page 1]",
        "\fRFC 1234                      Example                       March 2001",
        "",
        "   A new paragraph begins here.",
      ].join("\n"),
    );

    expect(text).toContain("ends cleanly.\n\n   A new paragraph begins here.");
  });

  it("leaves modern unpaginated text intact apart from blank-line runs", () => {
    const modern = "1.  Introduction\n\n   Body text.\n\n\n\n\n2.  Next\n";
    expect(depaginate(modern)).toBe("1.  Introduction\n\n   Body text.\n\n\n2.  Next\n");
  });
});

describe("parseSections", () => {
  it("finds numbered headings at column zero", () => {
    const sections = parseSections(depaginate(PAGINATED));
    expect(sections.map((s) => s.id)).toEqual(["1", "2"]);
    expect(sections[0]!.title).toBe("Introduction");
    expect(sections[0]!.level).toBe(1);
  });

  it("ignores indented body text that looks like a heading", () => {
    const text = ["1.  Real", "", "   2.  This is a list item, not a section.", ""].join("\n");
    expect(parseSections(text).map((s) => s.id)).toEqual(["1"]);
  });

  it("ignores table-of-contents rows with dot leaders", () => {
    const text = [
      "Table of Contents",
      "",
      "1.  INTRODUCTION ..................................................... 1",
      "2.  OVERVIEW ......................................................... 5",
      "",
      "1.  INTRODUCTION",
      "",
      "  Actual body.",
      "",
      "2.  OVERVIEW",
      "",
      "  More body.",
    ].join("\n");

    const sections = parseSections(text);
    expect(sections.map((s) => s.id)).toEqual(["Table of Contents", "1", "2"]);
    // The body heading wins over the flush-left TOC row that precedes it.
    expect(text.slice(sections[1]!.start)).toMatch(/^1\.\s+INTRODUCTION\n\n  Actual body/);
  });

  it("recognises appendices and named front matter", () => {
    const text = [
      "Abstract",
      "",
      "   Summary.",
      "",
      "Appendix A.  Collected ABNF",
      "",
      "   grammar",
      "",
      "Acknowledgements",
      "",
      "   thanks",
    ].join("\n");

    expect(parseSections(text).map((s) => s.id)).toEqual([
      "Abstract",
      "Appendix A",
      "Acknowledgements",
    ]);
  });

  // RFC 791 and its contemporaries centre top-level headings while setting
  // body text at column 2, so the column-0 rule alone misses them entirely.
  it("recognises the centred headings used by the earliest RFCs", () => {
    const text = [
      "                            1.  INTRODUCTION",
      "",
      "1.1.  Motivation",
      "",
      "  The Internet Protocol is designed for use in interconnected systems.",
    ].join("\n");

    expect(parseSections(text).map((s) => s.id)).toEqual(["1", "1.1"]);
  });

  it("does not mistake aligned table rows for centred headings", () => {
    // Consecutive rows from a registry table: centred-looking, but neighbours
    // of each other rather than isolated, and column-aligned.
    const text = [
      "          101  Switching Protocols (status code)  Section 15.2.2",
      "          205  Reset Content (status code)        Section 15.3.6",
      "          206  Partial Content (status code)      Section 15.3.7",
    ].join("\n");

    expect(parseSections(text)).toEqual([]);
  });

  it("does not mistake a wrapped sentence for a centred heading", () => {
    const text = ["", "        28 bytes generated by a secure random number generator.", ""].join(
      "\n",
    );
    expect(parseSections(text)).toEqual([]);
  });

  it("assigns nesting levels from the numbering depth", () => {
    const text = ["1.  A", "", "1.2.  B", "", "1.2.3.  C", ""].join("\n");
    expect(parseSections(text).map((s) => s.level)).toEqual([1, 2, 3]);
  });
});

describe("findSection", () => {
  const sections = parseSections(
    ["1.  A", "", "1.2.  B", "", "Appendix A.  C", "", "Abstract", ""].join("\n"),
  );

  it("matches exactly", () => {
    expect(findSection(sections, "1.2")?.title).toBe("B");
  });

  it("tolerates the ways people write a section reference", () => {
    expect(findSection(sections, "Section 1.2")?.title).toBe("B");
    expect(findSection(sections, "1.2.")?.title).toBe("B");
    expect(findSection(sections, "appendix a")?.title).toBe("C");
    expect(findSection(sections, "A")?.title).toBe("C");
    expect(findSection(sections, "abstract")?.title).toBe("Abstract");
  });

  it("returns undefined for an unknown section", () => {
    expect(findSection(sections, "9.9")).toBeUndefined();
  });
});

describe("sliceSubtree", () => {
  const text = [
    "4.  Parent",
    "",
    "   preamble",
    "",
    "4.1.  Child",
    "",
    "   child body",
    "",
    "4.1.1.  Grandchild",
    "",
    "   deep body",
    "",
    "5.  Sibling",
    "",
    "   other",
  ].join("\n");

  const sections = parseSections(text);

  it("includes every nested subsection", () => {
    const slice = sliceSubtree(text, sections, findSection(sections, "4")!);
    expect(slice).toContain("preamble");
    expect(slice).toContain("child body");
    expect(slice).toContain("deep body");
    expect(slice).not.toContain("other");
  });

  it("stops at the next heading of equal depth", () => {
    const slice = sliceSubtree(text, sections, findSection(sections, "4.1")!);
    expect(slice).toContain("deep body");
    expect(slice).not.toContain("preamble");
    expect(slice).not.toContain("other");
  });
});
