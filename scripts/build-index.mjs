#!/usr/bin/env node
/**
 * Build the KV lookup index from the two bulk RFC Editor datasets.
 *
 *   node scripts/build-index.mjs           # build into .index-out/, no upload
 *   node scripts/build-index.mjs --push    # build, then upload to KV
 *
 * This runs offline — in CI or on a laptop — precisely so the Worker never has
 * to. Parsing 25 MB of XML and JSON is a few seconds of Node time but would
 * blow through a Worker's CPU budget on every single request.
 *
 * Output keys:
 *   series:v1        STD/BCP membership + draft -> RFC map   (one value, ~1 MB)
 *   errata:v1:<n>    errata for RFCs [n*100, n*100+100)      (~100 values)
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RFC_INDEX_URL = "https://www.rfc-editor.org/rfc-index.xml";
const ERRATA_URL = "https://www.rfc-editor.org/errata.json";
const OUT_DIR = ".index-out";
const ERRATA_SHARD_SIZE = 100;

/** Keep bulk uploads comfortably under the KV API's 100 MB / 10,000 key caps. */
const BULK_BATCH_BYTES = 40 * 1024 * 1024;

const push = process.argv.includes("--push");

async function download(url) {
  process.stdout.write(`  fetching ${url} ... `);
  const started = Date.now();
  const response = await fetch(url, {
    headers: { "user-agent": "ietf-rfc-mcp index builder" },
  });
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status} ${response.statusText}`);
  }
  const body = await response.text();
  const mb = (body.length / 1024 / 1024).toFixed(1);
  console.log(`${mb} MB in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return body;
}

const tag = (block, name) => {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block);
  return match ? match[1].trim() : null;
};

const docIds = (block) =>
  [...block.matchAll(/<doc-id>([^<]+)<\/doc-id>/g)].map((m) => m[1].trim());

/**
 * Turn rfc-index.xml into the series index.
 *
 * The XML is read with regular expressions rather than a DOM parser purely for
 * memory: the document is a flat list of sibling entries with no nesting we
 * care about, so a streaming scan over `<x-entry>` blocks is both adequate and
 * an order of magnitude cheaper than materialising 14 MB as a tree.
 */
function buildSeriesIndex(xml) {
  const series = {};
  const rfcSeries = {};
  const drafts = {};

  for (const kind of ["std", "bcp", "fyi"]) {
    for (const match of xml.matchAll(
      new RegExp(`<${kind}-entry>([\\s\\S]*?)</${kind}-entry>`, "g"),
    )) {
      const block = match[1];
      const [id, ...members] = docIds(block);
      if (!id) continue;
      // The entry's own doc-id leads the list; the rest are its member RFCs.
      series[id] = members;
    }
  }

  let rfcCount = 0;
  for (const match of xml.matchAll(/<rfc-entry>([\s\S]*?)<\/rfc-entry>/g)) {
    const block = match[1];
    const id = tag(block, "doc-id");
    if (!id) continue;
    rfcCount++;

    const isAlso = /<is-also>([\s\S]*?)<\/is-also>/.exec(block);
    if (isAlso) {
      const members = docIds(isAlso[1]);
      if (members.length > 0) rfcSeries[id] = members;
    }

    const draft = tag(block, "draft");
    if (draft) {
      // Index the draft without its revision suffix; that is how people cite it.
      drafts[draft.replace(/-\d{2}$/, "")] = Number(id.replace(/^RFC0*/, ""));
    }
  }

  return {
    index: {
      built_at: new Date().toISOString(),
      series,
      rfc_series: rfcSeries,
      drafts,
    },
    stats: {
      rfcCount,
      seriesCount: Object.keys(series).length,
      draftCount: Object.keys(drafts).length,
    },
  };
}

/** Group every erratum by RFC number, then shard those groups for KV. */
function buildErrataShards(errataJson) {
  const byRfc = new Map();

  for (const entry of errataJson) {
    const docId = entry["doc-id"];
    if (typeof docId !== "string" || !docId.startsWith("RFC")) continue;

    const number = Number(docId.slice(3));
    if (!Number.isInteger(number)) continue;

    const record = {
      errata_id: entry.errata_id,
      status: entry.errata_status_code,
      type: entry.errata_type_code,
      section: entry.section || null,
      orig_text: entry.orig_text || null,
      correct_text: entry.correct_text || null,
      notes: entry.notes || null,
      submit_date: entry.submit_date || null,
      submitter_name: entry.submitter_name || null,
      verifier_name: entry.verifier_name || null,
    };

    const list = byRfc.get(number);
    if (list) list.push(record);
    else byRfc.set(number, [record]);
  }

  const shards = new Map();
  for (const [number, records] of byRfc) {
    const key = `errata:v1:${Math.floor(number / ERRATA_SHARD_SIZE)}`;
    const shard = shards.get(key) ?? {};
    shard[String(number)] = records;
    shards.set(key, shard);
  }

  return { shards, rfcsWithErrata: byRfc.size, total: errataJson.length };
}

/** Split the key/value pairs into bulk files small enough for one API call. */
function writeBulkFiles(pairs) {
  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(OUT_DIR, { recursive: true });

  const files = [];
  let batch = [];
  let bytes = 0;

  const flush = () => {
    if (batch.length === 0) return;
    const path = join(OUT_DIR, `bulk-${files.length}.json`);
    writeFileSync(path, JSON.stringify(batch));
    files.push(path);
    batch = [];
    bytes = 0;
  };

  for (const pair of pairs) {
    if (bytes > 0 && bytes + pair.value.length > BULK_BATCH_BYTES) flush();
    batch.push(pair);
    bytes += pair.value.length;
  }
  flush();

  return files;
}

async function main() {
  console.log("Building IETF RFC lookup index\n");

  const [xml, errataRaw] = await Promise.all([
    download(RFC_INDEX_URL),
    download(ERRATA_URL),
  ]);

  console.log("\n  parsing rfc-index.xml ...");
  const { index, stats } = buildSeriesIndex(xml);
  console.log(
    `    ${stats.rfcCount} RFCs, ${stats.seriesCount} STD/BCP/FYI entries, ` +
      `${stats.draftCount} draft mappings`,
  );

  console.log("  parsing errata.json ...");
  const errata = buildErrataShards(JSON.parse(errataRaw));
  console.log(
    `    ${errata.total} errata across ${errata.rfcsWithErrata} RFCs ` +
      `-> ${errata.shards.size} shards`,
  );

  // A tiny summary key so /health can report freshness without reading — and
  // parsing — the megabyte-sized series index on every probe.
  const meta = {
    built_at: index.built_at,
    rfcs: stats.rfcCount,
    series: stats.seriesCount,
    draft_mappings: stats.draftCount,
    errata: errata.total,
    rfcs_with_errata: errata.rfcsWithErrata,
    errata_shards: errata.shards.size,
  };

  const pairs = [
    { key: "meta:v1", value: JSON.stringify(meta) },
    { key: "series:v1", value: JSON.stringify(index) },
    ...[...errata.shards].map(([key, shard]) => ({
      key,
      value: JSON.stringify(shard),
    })),
  ];

  const files = writeBulkFiles(pairs);
  const totalMb = (
    pairs.reduce((sum, p) => sum + p.value.length, 0) /
    1024 /
    1024
  ).toFixed(1);
  console.log(
    `\n  wrote ${pairs.length} keys (${totalMb} MB) across ${files.length} bulk file(s) in ${OUT_DIR}/`,
  );

  if (!push) {
    console.log("\nDone. Re-run with --push to upload to KV.");
    return;
  }

  console.log("\n  uploading to KV ...");
  for (const [i, file] of files.entries()) {
    process.stdout.write(`    ${file} (${i + 1}/${files.length}) ... `);
    execFileSync(
      "npx",
      ["wrangler", "kv", "bulk", "put", file, "--binding", "RFC_INDEX", "--remote"],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    console.log("ok");
  }

  console.log(`\nDone. ${pairs.length} keys uploaded.`);
}

main().catch((error) => {
  console.error(`\nFailed: ${error.message}`);
  process.exit(1);
});
