/**
 * Shared types for the IETF RFC MCP server.
 */

export interface Env {
  /** Pre-built lookup index (STD/BCP mapping, draft->RFC map, errata shards). */
  RFC_INDEX: KVNamespace;
}

/** Metadata as served by https://www.rfc-editor.org/rfc/rfcNNNN.json */
export interface RfcMetadata {
  doc_id: string;
  title: string;
  authors: string[];
  format: string[];
  page_count: string;
  pub_status: string;
  status: string;
  source: string;
  abstract?: string;
  pub_date: string;
  keywords?: string[];
  draft?: string;
  obsoletes: string[];
  obsoleted_by: string[];
  updates: string[];
  updated_by: string[];
  see_also: string[];
  doi: string;
  errata_url: string | null;
}

/** A document record from the IETF Datatracker REST API. */
export interface DatatrackerDoc {
  name: string;
  title: string;
  abstract: string;
  rfc_number: number | null;
  rev: string;
  pages: number | null;
  time: string;
  std_level: string | null;
  stream: string | null;
  type: string;
}

/** One erratum record, as published in https://www.rfc-editor.org/errata.json */
export interface Erratum {
  errata_id: string;
  status: string;
  type: string;
  section: string | null;
  orig_text: string | null;
  correct_text: string | null;
  notes: string | null;
  submit_date: string | null;
  submitter_name: string | null;
  verifier_name: string | null;
}

/** The small, hot index shipped as a single KV value. */
export interface SeriesIndex {
  /** Build timestamp (ISO 8601). */
  built_at: string;
  /** e.g. "STD97" -> ["RFC9110", "RFC9111", ...] */
  series: Record<string, string[]>;
  /** e.g. "RFC2119" -> ["BCP14"] */
  rfc_series: Record<string, string[]>;
  /** e.g. "draft-ietf-httpbis-semantics" -> 9110 */
  drafts: Record<string, number>;
}
