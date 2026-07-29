/**
 * Access to the two upstream services this server proxies.
 *
 *   - www.rfc-editor.org  — canonical metadata (.json) and body text (.txt)
 *   - datatracker.ietf.org — the IETF Datatracker REST API, used for search
 *
 * Every subrequest is pinned to the Cloudflare edge cache via `cf.cacheTtl`.
 * Published RFCs are immutable, so their text can be held for a long time;
 * search results and draft state change, so they are held only briefly. This
 * keeps us a polite consumer of two volunteer-run services no matter how much
 * traffic the MCP endpoint sees.
 */

import type { DatatrackerDoc, RfcMetadata } from "./types";
import { depaginate, parseSections, type Section } from "./rfctext";

const RFC_EDITOR = "https://www.rfc-editor.org";
const DATATRACKER = "https://datatracker.ietf.org";

const USER_AGENT =
  "ietf-rfc-mcp/0.1 (+https://github.com/acquo/ietf-rfc-mcp)";

const HOUR = 3600;
const DAY = 24 * HOUR;

/** An upstream call failed in a way worth reporting verbatim to the caller. */
export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "UpstreamError";
  }
}

async function edgeFetch(url: string, cacheTtl: number): Promise<Response> {
  const response = await fetch(url, {
    headers: { "user-agent": USER_AGENT, accept: "*/*" },
    cf: { cacheEverything: true, cacheTtl },
  });

  if (!response.ok) {
    throw new UpstreamError(
      `Upstream request failed: ${response.status} ${response.statusText} for ${url}`,
      response.status,
    );
  }

  return response;
}

/**
 * Accept every shape a person or model might write an RFC reference in:
 * "9110", "rfc9110", "RFC 9110", "RFC-9110", "rfc9110.txt".
 */
export function parseRfcNumber(input: string | number): number {
  if (typeof input === "number") {
    if (!Number.isInteger(input) || input < 1) {
      throw new UpstreamError(`Not a valid RFC number: ${input}`, 400);
    }
    return input;
  }

  const match = /^\s*(?:rfc)?[\s-]*0*(\d{1,5})\s*(?:\.\w+)?\s*$/i.exec(input);
  if (!match) {
    throw new UpstreamError(
      `Could not read "${input}" as an RFC number. Use e.g. "9110" or "RFC 9110".`,
      400,
    );
  }

  return Number(match[1]);
}

/** Zero-padded document id used across rfc-editor.org URLs and index keys. */
export function rfcDocId(number: number): string {
  return `RFC${String(number).padStart(4, "0")}`;
}

export async function fetchRfcMetadata(number: number): Promise<RfcMetadata> {
  let response: Response;
  try {
    response = await edgeFetch(`${RFC_EDITOR}/rfc/rfc${number}.json`, 7 * DAY);
  } catch (error) {
    if (error instanceof UpstreamError && error.status === 404) {
      throw new UpstreamError(`RFC ${number} does not exist.`, 404);
    }
    throw error;
  }

  return (await response.json()) as RfcMetadata;
}

/**
 * Fetch the plain-text rendering, already stripped of pagination artefacts.
 *
 * Note that `.txt` is not offered for a small number of very recent RFCs that
 * are published as XML/HTML only; the error surfaces that rather than pretending
 * the document is empty.
 */
export async function fetchRfcText(number: number): Promise<string> {
  let response: Response;
  try {
    response = await edgeFetch(`${RFC_EDITOR}/rfc/rfc${number}.txt`, 30 * DAY);
  } catch (error) {
    if (error instanceof UpstreamError && error.status === 404) {
      throw new UpstreamError(
        `No plain-text rendering is published for RFC ${number}.`,
        404,
      );
    }
    throw error;
  }

  return depaginate(await response.text());
}

/**
 * Text plus outline, memoised per isolate.
 *
 * Section browsing is inherently a repeated operation — a model lists the
 * outline, then pulls two or three sections — and re-parsing half a megabyte
 * each time is the single most expensive thing this Worker does. The cache is
 * deliberately tiny: a handful of documents is enough to cover one
 * conversation, and holding more risks the isolate's memory limit.
 */
interface ParsedRfc {
  text: string;
  sections: Section[];
}

const PARSE_CACHE_LIMIT = 4;
const parseCache = new Map<number, ParsedRfc>();

export async function fetchParsedRfc(number: number): Promise<ParsedRfc> {
  const cached = parseCache.get(number);
  if (cached) {
    // Refresh recency: re-inserting moves the key to the end of the Map order.
    parseCache.delete(number);
    parseCache.set(number, cached);
    return cached;
  }

  const text = await fetchRfcText(number);
  const parsed: ParsedRfc = { text, sections: parseSections(text) };

  parseCache.set(number, parsed);
  if (parseCache.size > PARSE_CACHE_LIMIT) {
    const oldest = parseCache.keys().next();
    if (!oldest.done) parseCache.delete(oldest.value);
  }

  return parsed;
}

export interface SearchParams {
  query: string;
  limit: number;
  offset?: number;
  /** "rfc" searches published RFCs; "draft" searches Internet-Drafts. */
  type: "rfc" | "draft";
  /** Also match the abstract, not just the title. Slower but far broader. */
  searchAbstracts?: boolean;
}

export interface SearchResult {
  docs: DatatrackerDoc[];
  total: number;
  /** True when more matches exist than the ranking window could consider. */
  truncated: boolean;
}

/**
 * How many raw matches to pull back before ranking.
 *
 * The Datatracker offers substring filters but neither relevance ranking nor
 * ordering, and it returns rows in internal id order — which for RFCs means
 * oldest first. Searching "QUIC" therefore hands back RFC 496 and a run of
 * "Quick-Start" documents, while RFC 9000 sits far down the list. Retrieving a
 * wide window and ranking locally is the only way to fix that; 200 is enough
 * for all but the vaguest queries.
 */
const RANKING_WINDOW = 200;

/** Escape a user string for literal use inside a RegExp. */
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Score a hit against the query.
 *
 * The distinction that matters is whole word versus mere substring: "QUIC"
 * appears inside "Quick-Start" but is not the same term, and no amount of
 * date ordering will float the right document above that noise.
 */
function relevance(doc: DatatrackerDoc, query: string): number {
  const title = doc.title.toLowerCase();
  const needle = query.trim().toLowerCase();
  let score = 0;

  try {
    if (new RegExp(`\\b${escapeRegExp(needle)}\\b`).test(title)) score += 100;
  } catch {
    // A query that will not compile as a pattern simply forgoes this bonus.
  }

  if (title.startsWith(needle)) score += 20;
  return score;
}

/**
 * Search the Datatracker for RFCs or Internet-Drafts.
 *
 * Title matches are gathered first, then — when asked — abstract matches are
 * appended and de-duplicated, since a term in the title is almost always the
 * stronger signal. The combined set is ranked before `offset`/`limit` are
 * applied, so paging walks the ranked list rather than the API's raw order.
 */
export async function searchDocuments(params: SearchParams): Promise<SearchResult> {
  const { query, limit, offset = 0, type, searchAbstracts = false } = params;

  const titlePage = await datatrackerQuery({
    type,
    field: "title__icontains",
    query,
    limit: RANKING_WINDOW,
  });

  const candidates = [...titlePage.objects];
  const seen = new Set(candidates.map((doc) => doc.name));
  let total = titlePage.meta.total_count;

  if (searchAbstracts) {
    const abstractPage = await datatrackerQuery({
      type,
      field: "abstract__icontains",
      query,
      limit: RANKING_WINDOW,
    });

    for (const doc of abstractPage.objects) {
      if (!seen.has(doc.name)) {
        candidates.push(doc);
        seen.add(doc.name);
        total++;
      }
    }
  }

  candidates.sort((a, b) => {
    const byScore = relevance(b, query) - relevance(a, query);
    if (byScore !== 0) return byScore;
    // Within a relevance tier, newer documents first.
    return (b.rfc_number ?? 0) - (a.rfc_number ?? 0) || b.time.localeCompare(a.time);
  });

  return {
    docs: candidates.slice(offset, offset + limit),
    total,
    truncated: total > candidates.length,
  };
}

interface DatatrackerPage {
  meta: { total_count: number };
  objects: DatatrackerDoc[];
}

async function datatrackerQuery(options: {
  type: "rfc" | "draft";
  field: string;
  query: string;
  limit: number;
}): Promise<DatatrackerPage> {
  const url = new URL(`${DATATRACKER}/api/v1/doc/document/`);
  url.searchParams.set("format", "json");
  url.searchParams.set("type", options.type);
  url.searchParams.set(options.field, options.query);
  url.searchParams.set("limit", String(options.limit));
  // No `order_by`: the API declares no orderable fields and rejects the
  // parameter with a 400 whatever value it is given.

  const response = await edgeFetch(url.toString(), HOUR);
  return (await response.json()) as DatatrackerPage;
}

/** Look up a single Internet-Draft by its exact name. */
export async function fetchDraft(name: string): Promise<DatatrackerDoc | null> {
  const url = new URL(`${DATATRACKER}/api/v1/doc/document/`);
  url.searchParams.set("format", "json");
  url.searchParams.set("name", name.replace(/-\d{2}$/, ""));

  const response = await edgeFetch(url.toString(), HOUR);
  const page = (await response.json()) as DatatrackerPage;
  return page.objects[0] ?? null;
}
