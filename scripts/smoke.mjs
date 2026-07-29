#!/usr/bin/env node
/**
 * End-to-end smoke test against a running deployment.
 *
 *   node scripts/smoke.mjs                        # production
 *   MCP_URL=http://localhost:8787/mcp node scripts/smoke.mjs
 *
 * The unit tests cover text parsing in isolation; this covers everything they
 * cannot — the MCP wire protocol, both upstream APIs and the KV index. Those
 * are the parts that break without any code change, when an upstream service
 * alters a response, so the assertions check real document content rather than
 * merely that a call returned something.
 */

const MCP_URL = process.env.MCP_URL ?? "https://rfc.banbanlab.xyz/mcp";
const MAX_ATTEMPTS = 3;

async function rpc(method, params, attempt = 1) {
  const response = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

  const text = await response.text();
  if (!response.ok) {
    if (attempt < MAX_ATTEMPTS) return rpc(method, params, attempt + 1);
    throw new Error(`HTTP ${response.status}: ${text.slice(0, 160)}`);
  }

  const body = JSON.parse(text);
  if (body.error) throw new Error(`RPC error: ${JSON.stringify(body.error)}`);
  return body.result;
}

async function callTool(name, args) {
  const result = await rpc("tools/call", { name, arguments: args });
  return {
    text: result.content.map((part) => part.text).join("\n"),
    isError: Boolean(result.isError),
  };
}

let failures = 0;

async function check(label, args, expected, { expectError = false } = {}) {
  try {
    const { text, isError } = await callTool(args.name, args.arguments);
    const missed = expected.filter((pattern) => !pattern.test(text));
    const passed = missed.length === 0 && isError === expectError;

    console.log(`${passed ? "✓" : "✗"} ${label} (${text.length}B)`);
    if (!passed) {
      failures++;
      if (missed.length > 0) console.log(`    missing: ${missed.join(", ")}`);
      if (isError !== expectError) console.log(`    isError was ${isError}`);
      console.log(`    got: ${JSON.stringify(text.slice(0, 200))}`);
    }
  } catch (error) {
    failures++;
    console.log(`✗ ${label}\n    ${error.message}`);
  }
}

const t = (name, args) => ({ name, arguments: args });

const init = await rpc("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "smoke", version: "1.0" },
});
console.log(`${MCP_URL}\n${init.serverInfo.name} v${init.serverInfo.version}\n`);

const { tools } = await rpc("tools/list", {});
console.log(`${tools.length} tools registered\n`);

await check("search_rfcs ranks the real QUIC specs first", t("search_rfcs", { query: "QUIC", limit: 6 }), [
  /RFC 9000/,
  /most relevant first/,
]);
await check("get_rfc_metadata resolves series membership", t("get_rfc_metadata", { rfc: 9110 }), [
  /HTTP Semantics/,
  /INTERNET STANDARD/,
  /STD97/,
]);
await check("get_rfc_metadata accepts prose references", t("get_rfc_metadata", { rfc: "RFC 2119" }), [
  /BCP14/,
]);
await check("list_rfc_sections outlines a modern RFC", t("list_rfc_sections", { rfc: 8446 }), [
  /4\.1\.2/,
  /sections/,
]);
await check("get_rfc_section returns the right subtree", t("get_rfc_section", { rfc: 8446, section: "4.1.2" }), [
  /ClientHello/,
]);
await check("get_rfc_section finds front matter", t("get_rfc_section", { rfc: 9110, section: "Abstract" }), [
  /Hypertext Transfer Protocol/,
]);
await check("get_rfc windows long text", t("get_rfc", { rfc: 2119, limit: 1500 }), [/characters/]);
await check("resolve_reference expands a BCP", t("resolve_reference", { reference: "BCP 14" }), [
  /RFC 2119/,
  /RFC 8174/,
]);
await check("resolve_reference expands an STD", t("resolve_reference", { reference: "STD 97" }), [/RFC 9110/]);
await check(
  "resolve_reference maps a draft to its RFC",
  t("resolve_reference", { reference: "draft-ietf-httpbis-semantics" }),
  [/RFC 9110/],
);
await check("get_rfc_relations follows supersession", t("get_rfc_relations", { rfc: 793 }), [
  /RFC 9293/,
  /current document/,
]);
await check("get_rfc_errata reads the KV index", t("get_rfc_errata", { rfc: 2616, status: "Verified", limit: 3 }), [
  /Erratum \d+/,
  /Verified/,
]);
await check("search_internet_drafts returns drafts", t("search_internet_drafts", { query: "post-quantum", limit: 5 }), [
  /draft-/,
]);
await check("unknown RFC reports cleanly", t("get_rfc_metadata", { rfc: 99999 }), [/does not exist/], {
  expectError: true,
});
await check("unknown section lists the alternatives", t("get_rfc_section", { rfc: 2119, section: "42.9" }), [
  /no section/,
], { expectError: true });

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
