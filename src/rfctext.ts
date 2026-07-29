/**
 * Parsing of the canonical plain-text RFC rendering.
 *
 * Two eras of formatting have to be handled:
 *
 *   - Pre-2019 RFCs are *paginated*: every 58 lines there is a footer
 *     ("Fielding, et al.  Standards Track  [Page 12]"), a form feed (\f) and a
 *     running header ("RFC 2616  HTTP/1.1  June 1999"). Left in place, that
 *     noise lands in the middle of sentences and wrecks any section slicing.
 *   - RFCs published from the xml2rfc v3 toolchain onwards have no page breaks
 *     at all, but are much longer (RFC 9110 is ~500 KB), so callers need
 *     section-level access rather than the whole document.
 *
 * Everything here is pure string handling so it can be unit tested without a
 * Worker runtime.
 */

/** A heading discovered in the document body. */
export interface Section {
  /** Canonical id: "4.2.1", "A", "Appendix B", "Abstract", ... */
  id: string;
  /** Heading text without the numbering prefix. */
  title: string;
  /** Nesting depth, 1-based. */
  level: number;
  /** Character offset of the heading line within the de-paginated text. */
  start: number;
  /** Character offset just past the last character of the section body. */
  end: number;
}

/** Page footers look like "Fielding, et al.     Standards Track     [Page 4]". */
const PAGE_FOOTER = /\[Page\s+[\divxlcIVXLC]+\]\s*$/;

/** Running headers repeat the doc id and the publication date. */
const RUNNING_HEADER = /^(RFC\s+\d+|Internet-Draft|draft-[\w.-]+)\s+\S/i;

/**
 * Table-of-contents rows carry dot leaders and a trailing page number
 * ("3.  SPECIFICATION ......... 11"). Real headings never do.
 */
const TOC_ROW = /\.{3,}\s*\d+\s*$/;

/** "4.2.1.  Foo" / "4.2.1 Foo" / "12. Bar" */
const NUMBERED_HEADING = /^(\d+(?:\.\d+)*)\.?[ \t]+(\S.*?)[ \t]*$/;

/** "Appendix A.  Foo" / "Appendix A: Foo" */
const APPENDIX_HEADING = /^Appendix[ \t]+([A-Z][\w.]*?)\.?[ \t]*[.:]?[ \t]+(\S.*?)[ \t]*$/;

/** Bare letter appendices used by older RFCs: "A.  Foo", "B.1.  Bar" */
const LETTER_HEADING = /^([A-Z](?:\.\d+)*)\.[ \t]+(\S.*?)[ \t]*$/;

/** Front/back matter that carries no number but is worth addressing by name. */
const NAMED_HEADING =
  /^(Abstract|Status of This Memo|Copyright Notice|Table of Contents|Acknowledge?ments?|Acknowledgments|Contributors|References|Normative References|Informative References|Author'?s? Address(?:es)?|Authors'? Addresses|Editor'?s? Address(?:es)?|Index|Full Copyright Statement|Intellectual Property)[ \t]*$/i;

/**
 * Strip pagination artefacts.
 *
 * Splitting on the form feed is what makes this reliable: the footer is always
 * the last non-blank line *before* the break and the running header is always
 * the first non-blank line *after* it, so neither needs to be pattern-matched
 * against the whole document (where "[Page 3]" could legitimately appear in a
 * quoted example).
 */
export function depaginate(raw: string): string {
  const text = raw.replace(/\r\n?/g, "\n").replace(/^﻿/, "");

  if (!text.includes("\f")) {
    return text.replace(/\n{4,}/g, "\n\n\n");
  }

  const pages = text.split("\f").map((page, index) => {
    const lines = page.split("\n");

    // Drop the footer that terminates this page, then the blank padding that
    // separated it from the last line of prose. Leaving that padding behind
    // would read as a paragraph break in the middle of a sentence that merely
    // happened to run over the bottom of a page.
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
    if (lines.length > 0 && PAGE_FOOTER.test(lines[lines.length - 1]!)) lines.pop();
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();

    // Drop the header that opens it, along with the blank line beneath it that
    // is part of the same page furniture (the first page has neither).
    if (index > 0) {
      while (lines.length > 0 && lines[0]!.trim() === "") lines.shift();
      if (lines.length > 0 && RUNNING_HEADER.test(lines[0]!)) lines.shift();
      while (lines.length > 0 && lines[0]!.trim() === "") lines.shift();
    }

    return lines.join("\n");
  });

  // Stripping the padding removes the blank line that a *genuine* paragraph
  // break at a page boundary needs. Terminal punctuation on the last line is
  // the only signal available for telling the two cases apart: a sentence
  // continuing onto the next page practically never ends on one.
  let joined = pages[0] ?? "";
  for (let i = 1; i < pages.length; i++) {
    const page = pages[i]!;
    const continues = joined.length > 0 && !/[.!?:;]["')\]]?\s*$/.test(joined);
    joined += (continues ? "\n" : "\n\n") + page;
  }

  return joined.replace(/\n{4,}/g, "\n\n\n");
}

/** RFCs are typeset to a 72-column measure; centring is symmetric about it. */
const RFC_LINE_WIDTH = 72;

/**
 * Decide whether a line can be a heading at all, and return it trimmed.
 *
 * Body prose is indented, so column-0 lines are structural — that single rule
 * removes almost every false positive in RFCs from the 1990s onward. The
 * earliest RFCs, though, *centre* their top-level headings (RFC 791 sets
 * "1.  INTRODUCTION" at column 28 while its body sits at column 2), so an
 * indented line is also accepted when it is centred on the 72-column measure.
 *
 * Centring alone is far too weak a signal: the rows of a numbered table happen
 * to look centred too, which is why the caller must also confirm the line
 * stands alone between blank lines. Registry tables (RFC 9110's status codes),
 * bit-pattern tables (RFC 791) and ASCII diagrams (RFC 9293) all have
 * neighbours, and are rejected on that basis.
 */
function headingCandidate(line: string, isolated: boolean): string | null {
  if (line.length === 0 || line.length > 200) return null;

  const trimmed = line.trim();
  if (trimmed.length === 0) return null;

  const indent = line.length - line.trimStart().length;
  if (indent === 0) return trimmed;
  if (indent < 12 || !isolated) return null;

  const rightMargin = RFC_LINE_WIDTH - indent - trimmed.length;
  return Math.abs(indent - rightMargin) <= 4 ? trimmed : null;
}

/**
 * Reject centred matches that behave like data rather than a heading.
 *
 * Two tells survive the isolation check: a run of two or more spaces inside the
 * text, which is column alignment rather than prose, and a terminating full
 * stop, which belongs to a wrapped sentence rather than a title.
 */
function plausibleCentredTitle(title: string): boolean {
  return !/\s{2,}/.test(title) && !/[.;,]$/.test(title);
}

/** Classify a single line as a heading, or return null. */
function matchHeading(
  rawLine: string,
  isolated: boolean,
): { id: string; title: string; level: number } | null {
  const line = headingCandidate(rawLine, isolated);
  if (line === null) return null;
  if (TOC_ROW.test(line)) return null;

  const centred = line.length !== rawLine.length;
  const accept = (heading: { id: string; title: string; level: number }) =>
    centred && !plausibleCentredTitle(heading.title) ? null : heading;

  const appendix = APPENDIX_HEADING.exec(line);
  if (appendix) {
    return accept({
      id: `Appendix ${appendix[1]!}`,
      title: appendix[2]!,
      level: appendix[1]!.split(".").length,
    });
  }

  const numbered = NUMBERED_HEADING.exec(line);
  if (numbered) {
    return accept({
      id: numbered[1]!,
      title: numbered[2]!,
      level: numbered[1]!.split(".").length,
    });
  }

  const letter = LETTER_HEADING.exec(line);
  if (letter) {
    return accept({
      id: letter[1]!,
      title: letter[2]!,
      level: letter[1]!.split(".").length,
    });
  }

  const named = NAMED_HEADING.exec(line);
  if (named) {
    return { id: named[1]!, title: named[1]!, level: 1 };
  }

  return null;
}

/**
 * Extract the section outline from already de-paginated text.
 *
 * Duplicate ids are resolved in favour of the *last* occurrence: a handful of
 * older RFCs (RFC 791, for one) render their table of contents flush left
 * without dot leaders, so the first hit for "3." can be the TOC row rather than
 * the section itself.
 */
export function parseSections(text: string): Section[] {
  const found: Section[] = [];
  const lines = text.split("\n");
  let offset = 0;

  for (const [i, line] of lines.entries()) {
    const before = lines[i - 1];
    const after = lines[i + 1];
    const isolated =
      (before === undefined || before.trim() === "") &&
      (after === undefined || after.trim() === "");

    const heading = matchHeading(line, isolated);
    if (heading) {
      found.push({ ...heading, start: offset, end: text.length });
    }
    offset += line.length + 1;
  }

  const byId = new Map<string, Section>();
  for (const section of found) byId.set(section.id, section);
  const sections = [...byId.values()].sort((a, b) => a.start - b.start);

  for (let i = 0; i < sections.length - 1; i++) {
    sections[i]!.end = sections[i + 1]!.start;
  }

  return sections;
}

/** Normalise user input ("4.2", "Section 4.2", "appendix a") to an index key. */
function normaliseSectionId(input: string): string {
  const trimmed = input.trim().replace(/^section[\s.]+/i, "").replace(/\.$/, "");
  const appendix = /^appendix[\s.]+([a-z][\w.]*)$/i.exec(trimmed);
  if (appendix) return `appendix ${appendix[1]!}`.toLowerCase();
  return trimmed.toLowerCase();
}

/** Look up a section by id, tolerating the usual ways people write one. */
export function findSection(sections: Section[], id: string): Section | undefined {
  const wanted = normaliseSectionId(id);

  const exact = sections.find((s) => s.id.toLowerCase() === wanted);
  if (exact) return exact;

  // "A" should also find "Appendix A", and vice versa.
  const bare = wanted.replace(/^appendix\s+/, "");
  return sections.find(
    (s) => s.id.toLowerCase().replace(/^appendix\s+/, "") === bare,
  );
}

/**
 * Slice a section plus every subsection nested underneath it.
 *
 * `parseSections` ends a section where the *next* heading of any depth begins,
 * so "4" alone would return only its preamble. Callers almost always want the
 * whole subtree, which is the range up to the next heading at the same or
 * shallower depth.
 */
export function sliceSubtree(text: string, sections: Section[], section: Section): string {
  const index = sections.indexOf(section);
  let end = text.length;

  for (let i = index + 1; i < sections.length; i++) {
    const next = sections[i]!;
    if (!isDescendant(section.id, next.id)) {
      end = next.start;
      break;
    }
  }

  return text.slice(section.start, end).replace(/\s+$/, "");
}

/** True when `child` is nested under `parent` ("4.2.1" under "4.2"). */
function isDescendant(parent: string, child: string): boolean {
  return child.startsWith(`${parent}.`);
}
