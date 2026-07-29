/**
 * Human-facing page served at `/`.
 *
 * A remote MCP server has no UI, but people do land on its root URL — usually
 * to find out what it is and how to connect. Serving the connection snippet
 * from the deployment itself means the URL is always correct, including on
 * preview deployments, because it is read from the request origin.
 */

const TOOLS: [string, string][] = [
  ["search_rfcs", "Find RFCs by title or abstract text"],
  ["get_rfc_metadata", "Status, authors, abstract, relationships"],
  ["list_rfc_sections", "Section outline of a document"],
  ["get_rfc_section", "One section, including its subsections"],
  ["get_rfc", "Full text, windowed by offset/limit"],
  ["resolve_reference", "BCP/STD/FYI numbers and draft names to RFCs"],
  ["get_rfc_relations", "Obsoletes/updates chain to the current document"],
  ["get_rfc_errata", "Published errata with original and corrected text"],
  ["search_internet_drafts", "Work in progress, not yet published"],
];

export function landingPage(origin: string): string {
  const endpoint = `${origin}/mcp`;

  const rows = TOOLS.map(
    ([name, description]) => `<tr><td><code>${name}</code></td><td>${description}</td></tr>`,
  ).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>IETF RFC MCP Server</title>
<style>
  :root { color-scheme: light dark; --fg: #16181d; --bg: #fbfbfa; --muted: #6b7280; --line: #e3e3e0; --accent: #b0451e; }
  @media (prefers-color-scheme: dark) {
    :root { --fg: #e8e6e3; --bg: #16181d; --muted: #9aa0a6; --line: #2c2f36; --accent: #e08a5f; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 3rem 1.25rem 5rem; background: var(--bg); color: var(--fg);
         font: 16px/1.65 ui-sans-serif, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 46rem; margin: 0 auto; }
  h1 { font-size: 1.6rem; margin: 0 0 .35rem; letter-spacing: -.02em; }
  h2 { font-size: .8rem; text-transform: uppercase; letter-spacing: .09em;
       color: var(--muted); margin: 2.75rem 0 .85rem; font-weight: 600; }
  p.lede { color: var(--muted); margin: 0 0 2rem; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .875em; }
  pre { background: color-mix(in srgb, var(--fg) 5%, transparent); border: 1px solid var(--line);
        border-radius: 8px; padding: .9rem 1rem; overflow-x: auto; margin: 0 0 1rem; }
  .endpoint { font-size: 1.05rem; color: var(--accent); font-weight: 600; word-break: break-all; }
  table { width: 100%; border-collapse: collapse; }
  td { border-top: 1px solid var(--line); padding: .5rem .75rem .5rem 0; vertical-align: top; }
  td:first-child { white-space: nowrap; width: 1%; }
  td:last-child { color: var(--muted); }
  footer { margin-top: 3.5rem; padding-top: 1.25rem; border-top: 1px solid var(--line);
           color: var(--muted); font-size: .875rem; }
  a { color: var(--accent); }
</style>
</head>
<body>
<main>
  <h1>IETF RFC MCP Server</h1>
  <p class="lede">Model Context Protocol access to RFCs, Internet-Drafts, the STD/BCP series and published errata.</p>

  <h2>Endpoint</h2>
  <p class="endpoint">${endpoint}</p>

  <h2>Claude Code</h2>
  <pre><code>claude mcp add --transport http ietf-rfc ${endpoint}</code></pre>

  <h2>Claude Desktop / other clients</h2>
  <pre><code>{
  "mcpServers": {
    "ietf-rfc": {
      "type": "http",
      "url": "${endpoint}"
    }
  }
}</code></pre>

  <h2>Tools</h2>
  <table><tbody>
${rows}
  </tbody></table>

  <footer>
    Data from <a href="https://www.rfc-editor.org/">rfc-editor.org</a> and the
    <a href="https://datatracker.ietf.org/">IETF Datatracker</a>. Not affiliated with the IETF.
    &middot; <a href="https://github.com/acquo/ietf-rfc-mcp">Source</a>
  </footer>
</main>
</body>
</html>`;
}
