/**
 * Tool definitions for the IETF RFC MCP server.
 *
 * Tool descriptions are load-bearing: they are the only thing a model reads
 * when choosing between `get_rfc` and `get_rfc_section`, so each one states not
 * just what the tool does but when to reach for it instead of a sibling.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { z } from "zod";

import { IndexUnavailableError, loadErrata, loadSeriesIndex } from "./kvindex";
import { findSection, sliceSubtree } from "./rfctext";
import type { DatatrackerDoc, Env, Erratum, RfcMetadata } from "./types";
import {
  UpstreamError,
  fetchDraft,
  fetchParsedRfc,
  fetchRfcMetadata,
  parseRfcNumber,
  rfcDocId,
  searchDocuments,
} from "./upstream";

export const SERVER_NAME = "ietf-rfc";
export const SERVER_VERSION = "0.1.0";

/** Default slice size for `get_rfc`, in characters. */
const DEFAULT_TEXT_WINDOW = 20_000;
const MAX_TEXT_WINDOW = 100_000;

type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const fail = (text: string): ToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

/**
 * Convert thrown errors into tool results.
 *
 * An MCP tool that throws surfaces as a protocol error, which most clients show
 * as an opaque failure. Returning `isError` instead keeps the explanation in the
 * conversation where the model can act on it — retrying with a different RFC
 * number, say, rather than giving up.
 */
async function guard(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof UpstreamError || error instanceof IndexUnavailableError) {
      return fail(error.message);
    }
    const message = error instanceof Error ? error.message : String(error);
    return fail(`Unexpected error: ${message}`);
  }
}

const rfcArg = z
  .union([z.string(), z.number()])
  .describe('RFC number, e.g. 9110, "9110" or "RFC 9110".');

function formatMetadata(meta: RfcMetadata, series: string[]): string {
  const number = meta.doc_id.replace(/^RFC0*/, "");
  const lines = [
    `# RFC ${number}: ${meta.title}`,
    "",
    `- **Status**: ${meta.status}`,
    `- **Published**: ${meta.pub_date}`,
    `- **Authors**: ${meta.authors.join(", ")}`,
    `- **Pages**: ${meta.page_count}`,
    `- **Stream**: ${meta.source}`,
  ];

  if (series.length > 0) lines.push(`- **Also**: ${series.join(", ")}`);
  if (meta.draft) lines.push(`- **From draft**: ${meta.draft}`);
  if (meta.doi) lines.push(`- **DOI**: ${meta.doi}`);

  const relation = (label: string, values: string[]) => {
    if (values.length > 0) lines.push(`- **${label}**: ${values.join(", ")}`);
  };
  relation("Obsoletes", meta.obsoletes);
  relation("Obsoleted by", meta.obsoleted_by);
  relation("Updates", meta.updates);
  relation("Updated by", meta.updated_by);

  lines.push(`- **URL**: https://www.rfc-editor.org/rfc/rfc${number}.html`);

  if (meta.abstract) {
    lines.push("", "## Abstract", "", meta.abstract.trim());
  }
  if (meta.keywords && meta.keywords.length > 0) {
    lines.push("", `**Keywords**: ${meta.keywords.join(", ")}`);
  }

  return lines.join("\n");
}

function formatSearchHit(doc: DatatrackerDoc): string {
  if (doc.rfc_number) {
    return `- **RFC ${doc.rfc_number}** — ${doc.title}`;
  }
  const revision = doc.rev ? `-${doc.rev}` : "";
  return `- **${doc.name}${revision}** — ${doc.title}`;
}

function formatErratum(erratum: Erratum): string {
  const lines = [
    `### Erratum ${erratum.errata_id} — ${erratum.status} (${erratum.type})`,
  ];
  if (erratum.section) lines.push(`**Section**: ${erratum.section}`);
  if (erratum.submitter_name) {
    const verified = erratum.verifier_name ? `, verified by ${erratum.verifier_name}` : "";
    lines.push(`**Reported by**: ${erratum.submitter_name}${verified}`);
  }
  if (erratum.orig_text) {
    lines.push("", "**Original text**:", "```", erratum.orig_text.trim(), "```");
  }
  if (erratum.correct_text) {
    lines.push("", "**Corrected text**:", "```", erratum.correct_text.trim(), "```");
  }
  if (erratum.notes) lines.push("", `**Notes**: ${erratum.notes.trim()}`);
  return lines.join("\n");
}

export function createServer(env: Env): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      // Ajv, the SDK default, compiles schemas with `new Function`, which the
      // Workers runtime forbids. The cfworker provider interprets schemas
      // instead of generating code.
      jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
      instructions:
        "Tools for looking up IETF RFCs, Internet-Drafts, STD/BCP series " +
        "membership and published errata. RFCs are long — prefer " +
        "list_rfc_sections followed by get_rfc_section over pulling whole " +
        "documents with get_rfc.",
    },
  );

  const readOnly = { readOnlyHint: true, openWorldHint: true } as const;

  server.registerTool(
    "search_rfcs",
    {
      title: "Search RFCs",
      description:
        "Find published RFCs whose title (optionally also abstract) contains " +
        "the given text. Use this when you know roughly what a document is " +
        "about but not its number. Matching is substring-based, not semantic, " +
        "so prefer short distinctive terms such as \"QUIC\" or \"OAuth\" over " +
        "full questions.",
      inputSchema: {
        query: z.string().min(2).describe("Text to look for, e.g. \"HTTP caching\"."),
        limit: z.number().int().min(1).max(50).default(10),
        offset: z.number().int().min(0).default(0),
        search_abstracts: z
          .boolean()
          .default(false)
          .describe("Also match abstracts. Broader, but noisier."),
      },
      annotations: readOnly,
    },
    async ({ query, limit, offset, search_abstracts }) =>
      guard(async () => {
        const { docs, total, truncated } = await searchDocuments({
          query,
          limit,
          offset,
          type: "rfc",
          searchAbstracts: search_abstracts,
        });

        if (docs.length === 0) {
          return ok(
            total > 0
              ? `No further matches for "${query}" past offset ${offset} (${total} total).`
              : `No RFCs matched "${query}".`,
          );
        }

        const header =
          `Found ${total} RFC(s) matching "${query}"; showing ${docs.length} from offset ${offset}, ` +
          `most relevant first.` +
          (truncated ? " Ranking covered the first 200 matches only — narrow the query." : "");

        return ok([header, "", ...docs.map(formatSearchHit)].join("\n"));
      }),
  );

  server.registerTool(
    "get_rfc_metadata",
    {
      title: "Get RFC metadata",
      description:
        "Status, publication date, authors, abstract, keywords, STD/BCP " +
        "membership and the obsoletes/updates relationships for one RFC. " +
        "Start here before fetching any body text — the abstract alone often " +
        "answers the question.",
      inputSchema: { rfc: rfcArg },
      annotations: readOnly,
    },
    async ({ rfc }) =>
      guard(async () => {
        const number = parseRfcNumber(rfc);
        const meta = await fetchRfcMetadata(number);
        const series = await lookupSeries(env, number);
        return ok(formatMetadata(meta, series));
      }),
  );

  server.registerTool(
    "list_rfc_sections",
    {
      title: "List RFC sections",
      description:
        "Return the section outline of an RFC: numbers, titles and sizes. " +
        "This is the cheap way to navigate a long document — call it first, " +
        "then pull only the sections you need with get_rfc_section.",
      inputSchema: { rfc: rfcArg },
      annotations: readOnly,
    },
    async ({ rfc }) =>
      guard(async () => {
        const number = parseRfcNumber(rfc);
        const { text, sections } = await fetchParsedRfc(number);

        if (sections.length === 0) {
          return ok(
            `No section headings were detected in RFC ${number}. The full text is ` +
              `${text.length} characters; fetch it with get_rfc.`,
          );
        }

        const rows = sections.map((section) => {
          const indent = "  ".repeat(Math.max(0, section.level - 1));
          const size = section.end - section.start;
          return `${indent}- ${section.id}  ${section.title}  (${size} chars)`;
        });

        return ok(
          [
            `RFC ${number} — ${sections.length} sections, ${text.length} characters total.`,
            "",
            ...rows,
          ].join("\n"),
        );
      }),
  );

  server.registerTool(
    "get_rfc_section",
    {
      title: "Get one RFC section",
      description:
        "Return the text of a single section, including its subsections. " +
        "Accepts \"4\", \"4.2.1\", \"Appendix A\" or a front-matter heading such " +
        "as \"Abstract\". This is the preferred way to read an RFC.",
      inputSchema: {
        rfc: rfcArg,
        section: z
          .string()
          .describe('Section identifier, e.g. "4.2", "Appendix B", "References".'),
      },
      annotations: readOnly,
    },
    async ({ rfc, section }) =>
      guard(async () => {
        const number = parseRfcNumber(rfc);
        const { text, sections } = await fetchParsedRfc(number);

        const target = findSection(sections, section);
        if (!target) {
          const available = sections.map((s) => s.id).join(", ");
          return fail(
            `RFC ${number} has no section "${section}". Available: ${available || "(none detected)"}.`,
          );
        }

        return ok(sliceSubtree(text, sections, target));
      }),
  );

  server.registerTool(
    "get_rfc",
    {
      title: "Get full RFC text",
      description:
        "Return the plain text of an RFC, with page headers and footers " +
        "removed. RFCs routinely exceed 100,000 characters, so output is " +
        "windowed via offset/limit. Reach for list_rfc_sections and " +
        "get_rfc_section unless you genuinely need the whole document.",
      inputSchema: {
        rfc: rfcArg,
        offset: z.number().int().min(0).default(0).describe("Start character offset."),
        limit: z
          .number()
          .int()
          .min(1000)
          .max(MAX_TEXT_WINDOW)
          .default(DEFAULT_TEXT_WINDOW)
          .describe("Maximum characters to return."),
      },
      annotations: readOnly,
    },
    async ({ rfc, offset, limit }) =>
      guard(async () => {
        const number = parseRfcNumber(rfc);
        const { text } = await fetchParsedRfc(number);

        if (offset >= text.length) {
          return fail(
            `Offset ${offset} is past the end of RFC ${number} (${text.length} characters).`,
          );
        }

        const slice = text.slice(offset, offset + limit);
        const end = offset + slice.length;
        const footer =
          end < text.length
            ? `\n\n---\n[${end} of ${text.length} characters. Continue with offset=${end}.]`
            : `\n\n---\n[End of RFC ${number}, ${text.length} characters.]`;

        return ok(slice + footer);
      }),
  );

  server.registerTool(
    "resolve_reference",
    {
      title: "Resolve a document reference",
      description:
        "Turn any IETF document reference into the RFC(s) it denotes. Handles " +
        "STD/BCP/FYI series numbers (\"BCP 14\" -> RFC 2119 + RFC 8174), " +
        "Internet-Draft names (\"draft-ietf-httpbis-semantics\" -> RFC 9110) " +
        "and plain RFC numbers. Use this whenever a specification cites a " +
        "series number rather than an RFC number.",
      inputSchema: {
        reference: z
          .string()
          .describe('e.g. "BCP 14", "STD 97", "draft-ietf-quic-transport", "RFC 2119".'),
      },
      annotations: readOnly,
    },
    async ({ reference }) => guard(() => resolveReference(env, reference)),
  );

  server.registerTool(
    "get_rfc_relations",
    {
      title: "Get RFC supersession chain",
      description:
        "Show what an RFC obsoletes, what obsoletes it, and what updates it — " +
        "then follow the 'obsoleted by' links to the document that is current " +
        "today. Use this before quoting an older RFC, to check it has not been " +
        "replaced.",
      inputSchema: {
        rfc: rfcArg,
        follow_chain: z
          .boolean()
          .default(true)
          .describe("Follow 'obsoleted by' links to the current document."),
      },
      annotations: readOnly,
    },
    async ({ rfc, follow_chain }) =>
      guard(async () => {
        const number = parseRfcNumber(rfc);
        const meta = await fetchRfcMetadata(number);

        const lines = [`# RFC ${number}: ${meta.title}`, "", `**Status**: ${meta.status}`, ""];

        const relation = (label: string, values: string[]) =>
          lines.push(
            values.length > 0 ? `**${label}**: ${values.join(", ")}` : `**${label}**: none`,
          );

        relation("Obsoletes", meta.obsoletes);
        relation("Obsoleted by", meta.obsoleted_by);
        relation("Updates", meta.updates);
        relation("Updated by", meta.updated_by);

        if (follow_chain) {
          const chain = await followObsoletionChain(number, meta);
          lines.push("");
          if (chain.length === 0) {
            lines.push(`RFC ${number} is current — nothing obsoletes it.`);
          } else {
            lines.push(`**Superseded by**: ${chain.map((c) => `RFC ${c.number}`).join(" -> ")}`);
            const current = chain[chain.length - 1]!;
            lines.push("", `The current document is **RFC ${current.number}: ${current.title}**.`);
          }
        }

        return ok(lines.join("\n"));
      }),
  );

  server.registerTool(
    "get_rfc_errata",
    {
      title: "Get RFC errata",
      description:
        "Return errata filed against an RFC: the original text, the correction " +
        "and its verification status. Consult this before relying on the exact " +
        "wording of a specification — verified errata are corrections the RFC " +
        "text itself does not carry.",
      inputSchema: {
        rfc: rfcArg,
        status: z
          .enum(["all", "Verified", "Reported", "Held for Document Update", "Rejected"])
          .default("all")
          .describe("Filter by verification status."),
        limit: z.number().int().min(1).max(50).default(20),
      },
      annotations: readOnly,
    },
    async ({ rfc, status, limit }) =>
      guard(async () => {
        const number = parseRfcNumber(rfc);
        const all = await loadErrata(env.RFC_INDEX, number);

        const matching = status === "all" ? all : all.filter((e) => e.status === status);

        if (matching.length === 0) {
          const scope = status === "all" ? "" : ` with status "${status}"`;
          return ok(
            `No errata${scope} are recorded for RFC ${number}.` +
              (all.length > 0 ? ` (${all.length} erratum/errata exist with other statuses.)` : ""),
          );
        }

        const shown = matching.slice(0, limit);
        const header =
          `RFC ${number} — ${matching.length} erratum/errata` +
          (shown.length < matching.length ? `, showing ${shown.length}` : "") +
          `. Source: https://www.rfc-editor.org/errata/rfc${number}`;

        return ok([header, "", ...shown.map(formatErratum)].join("\n\n"));
      }),
  );

  server.registerTool(
    "search_internet_drafts",
    {
      title: "Search Internet-Drafts",
      description:
        "Find Internet-Drafts (work in progress, not yet RFCs) by title text. " +
        "Use this for specifications that have not been published as an RFC, or " +
        "to see current work in an area. Drafts expire after six months and are " +
        "not stable references.",
      inputSchema: {
        query: z.string().min(2).describe("Text to look for in draft titles."),
        limit: z.number().int().min(1).max(50).default(10),
        offset: z.number().int().min(0).default(0),
      },
      annotations: readOnly,
    },
    async ({ query, limit, offset }) =>
      guard(async () => {
        const { docs, total, truncated } = await searchDocuments({
          query,
          limit,
          offset,
          type: "draft",
        });

        if (docs.length === 0) {
          return ok(
            total > 0
              ? `No further drafts matching "${query}" past offset ${offset} (${total} total).`
              : `No Internet-Drafts matched "${query}".`,
          );
        }

        const rows = docs.map((doc) => {
          const url = `https://datatracker.ietf.org/doc/${doc.name}/`;
          return `${formatSearchHit(doc)}\n  ${url}`;
        });

        return ok(
          [
            `Found ${total} draft(s) matching "${query}"; showing ${docs.length} from offset ${offset}, ` +
              `most relevant first.` +
              (truncated ? " Ranking covered the first 200 matches only." : ""),
            "",
            ...rows,
          ].join("\n"),
        );
      }),
  );

  return server;
}

/** STD/BCP/FYI series an RFC belongs to; empty when the index is unavailable. */
async function lookupSeries(env: Env, number: number): Promise<string[]> {
  try {
    const index = await loadSeriesIndex(env.RFC_INDEX);
    return index.rfc_series[rfcDocId(number)] ?? [];
  } catch {
    // Series membership is a nice-to-have; never fail a metadata lookup for it.
    return [];
  }
}

async function resolveReference(env: Env, reference: string): Promise<ToolResult> {
  const input = reference.trim();

  const seriesMatch = /^(STD|BCP|FYI)\s*0*(\d+)$/i.exec(input);
  if (seriesMatch) {
    const id = `${seriesMatch[1]!.toUpperCase()}${seriesMatch[2]}`;
    const index = await loadSeriesIndex(env.RFC_INDEX);
    const members = index.series[id];

    if (!members) return fail(`${id} is not a known series document.`);
    if (members.length === 0) {
      return ok(`${id} exists but currently lists no member RFCs.`);
    }

    const described = await Promise.all(
      members.map(async (docId) => {
        const number = Number(docId.replace(/^RFC0*/, ""));
        const meta = await fetchRfcMetadata(number);
        return `- **RFC ${number}** — ${meta.title} (${meta.status})`;
      }),
    );

    return ok([`${id} consists of:`, "", ...described].join("\n"));
  }

  if (/^draft-/i.test(input)) {
    const bare = input.toLowerCase().replace(/-\d{2}$/, "");
    const index = await loadSeriesIndex(env.RFC_INDEX).catch(() => null);
    const published = index?.drafts[bare];

    if (published) {
      const meta = await fetchRfcMetadata(published);
      return ok(
        `\`${bare}\` was published as **RFC ${published}: ${meta.title}** (${meta.status}, ${meta.pub_date}).`,
      );
    }

    const draft = await fetchDraft(bare);
    if (!draft) return fail(`No Internet-Draft named "${bare}" was found.`);

    return ok(
      [
        `\`${bare}\` is an unpublished Internet-Draft.`,
        "",
        `- **Title**: ${draft.title}`,
        `- **Latest revision**: ${draft.rev || "unknown"}`,
        `- **URL**: https://datatracker.ietf.org/doc/${draft.name}/`,
      ].join("\n"),
    );
  }

  const number = parseRfcNumber(input);
  const meta = await fetchRfcMetadata(number);
  const series = await lookupSeries(env, number);

  const lines = [`**RFC ${number}: ${meta.title}** (${meta.status}, ${meta.pub_date})`];
  if (series.length > 0) lines.push("", `Also published as ${series.join(", ")}.`);
  if (meta.obsoleted_by.length > 0) {
    lines.push("", `Obsoleted by ${meta.obsoleted_by.join(", ")}.`);
  }

  return ok(lines.join("\n"));
}

/**
 * Walk 'obsoleted by' links to the document in force today.
 *
 * The depth cap guards against a cycle in the upstream data rather than any
 * expected depth — real chains are two or three hops at most.
 */
async function followObsoletionChain(
  start: number,
  startMeta: RfcMetadata,
): Promise<{ number: number; title: string }[]> {
  const chain: { number: number; title: string }[] = [];
  const seen = new Set<number>([start]);

  let meta = startMeta;
  for (let depth = 0; depth < 10; depth++) {
    const next = meta.obsoleted_by[0];
    if (!next) break;

    const number = Number(next.replace(/^RFC0*/, ""));
    if (!Number.isInteger(number) || seen.has(number)) break;
    seen.add(number);

    meta = await fetchRfcMetadata(number);
    chain.push({ number, title: meta.title });
  }

  return chain;
}
