/**
 * Read side of the pre-built lookup index.
 *
 * Two upstream datasets have no per-document endpoint — you can only download
 * them whole:
 *
 *   rfc-index.xml   ~14 MB   STD/BCP membership, draft -> RFC mapping
 *   errata.json     ~11 MB   every erratum ever filed, for every RFC
 *
 * Downloading and parsing either one inside a request is not viable, so
 * `scripts/build-index.mjs` does it offline and uploads the result to KV. The
 * Worker then reads exactly one small value per lookup.
 *
 * Errata are sharded by RFC number in blocks of 100. That number is a
 * compromise between two limits pulling in opposite directions: one key per RFC
 * would be ~2,500 writes per rebuild (over the 1,000/day KV free-tier write
 * allowance), while a single key would force the Worker to parse several
 * megabytes of JSON on every errata lookup.
 */

import type { Erratum, SeriesIndex } from "./types";

export const SERIES_KEY = "series:v1";
export const ERRATA_SHARD_SIZE = 100;

export function errataShardKey(rfcNumber: number): string {
  return `errata:v1:${Math.floor(rfcNumber / ERRATA_SHARD_SIZE)}`;
}

/** Raised when a lookup needs the index but it has never been uploaded. */
export class IndexUnavailableError extends Error {
  constructor() {
    super(
      "The lookup index has not been built yet. Run `npm run push-index` (or " +
        "trigger the refresh-index GitHub Action) to populate it.",
    );
    this.name = "IndexUnavailableError";
  }
}

export async function loadSeriesIndex(kv: KVNamespace): Promise<SeriesIndex> {
  const index = await kv.get<SeriesIndex>(SERIES_KEY, "json");
  if (!index) throw new IndexUnavailableError();
  return index;
}

/**
 * Errata for one RFC.
 *
 * A missing shard means "no RFC in this block has errata", which is common and
 * entirely normal — it is reported as an empty list rather than an error. Only
 * a missing *series* index indicates the index was never built.
 */
export async function loadErrata(
  kv: KVNamespace,
  rfcNumber: number,
): Promise<Erratum[]> {
  const shard = await kv.get<Record<string, Erratum[]>>(
    errataShardKey(rfcNumber),
    "json",
  );
  return shard?.[String(rfcNumber)] ?? [];
}
