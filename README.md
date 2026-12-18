# PAROS Work Calculator MCP Server

[![dongnelifeplus/paros-workcalc-mcp MCP server](https://glama.ai/mcp/servers/dongnelifeplus/paros-workcalc-mcp/badges/score.svg)](https://glama.ai/mcp/servers/dongnelifeplus/paros-workcalc-mcp)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-4f46e5)](#connect)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

**Korean payroll, tax and settlement calculators for AI assistants.** VAT and withholding tax on invoices, annual-to-monthly net salary, statutory severance pay, unemployment benefit and the hourly rate a freelancer has to charge — computed with Korean statutory formulas and 2026 rates, with the article of law behind each one.

| | |
|---|---|
| **Hosted endpoint** (brand domain) | `https://mcp.parosmediahub.com/mcp` |
| Direct endpoint | `https://paros-workcalc-mcp.pages.dev/mcp` |
| Docs page | https://mcp.parosmediahub.com/docs |
| Health check | https://mcp.parosmediahub.com/healthz |
| Transport | Streamable HTTP, stateless (POST JSON-RPC) |
| Authentication | None — no sign-up, no API key |
| Tools | 5, all read-only (`readOnlyHint: true`) |
| Data | Inputs are used for the calculation only; nothing is stored or logged |
| Official MCP Registry | `dev.pages.paros-workcalc-mcp/paros-workcalc` |
| License | MIT |

The server is a single dependency-free file (`_worker.js`) deployed on Cloudflare Pages. You can use the hosted endpoint as-is, or self-host your own copy.

## Tools

| Tool | What it calculates | Key inputs | Returns |
|---|---|---|---|
| `calc_vat_withholding` | Korean VAT (10%) and withholding tax on an invoice: `business` income 3.3% (income tax 3% + local income tax 0.3%) or `other` income 8.8% | `amount` (KRW), `mode` (`supply-to-total` / `total-to-supply`), `withholding` (`none` / `business` / `other`), `withholdingBase` (`supply` / `total`) | Supply price, VAT, total, withheld tax, local tax, actual payout |
| `calc_net_salary` | Monthly net salary from an annual gross salary with 2026 employee-side rates | `annualSalary`, `monthlyNonTaxable`, `dependents`, `children`, `includesSeverance`, `half` (`H1` / `H2`) | Gross monthly pay, national pension, health insurance, long-term care, employment insurance, income tax, local income tax, net pay |
| `calc_severance` | Statutory severance pay (Guarantee of Workers' Retirement Benefits Act Art. 8, Labor Standards Act Art. 2) | `startDate`, `lastWorkDate`, `wages3m`, `annualBonus`, `annualLeavePay`, optional `monthlyOrdinaryWage` | Eligibility (1 year or more), service days, average daily wage, severance pay before tax |
| `calc_unemployment` | Job-seeking allowance / unemployment benefit (Employment Insurance Act Art. 45, 46, 50 and the attached table) | `separationDate`, `age`, `disabled`, `insuredYears`, `wages3m`, `dailyHours` | Daily benefit, benefit days, total estimate |
| `calc_freelance_rate` | The revenue and hourly rate a Korean freelancer must charge to reach a target monthly take-home | `targetMonthlyNet`, `billableHours`, `monthlyFixed`, `expenseRate`, `bufferRate` | Required monthly revenue, hourly rate, 8-hour daily rate, 10-hour project quote, VAT-inclusive hourly rate, estimated annual income tax |

Every tool returns a Markdown answer in `content[0].text` plus the same numbers as machine-readable JSON in `structuredContent`. Invalid input comes back as a tool error (`isError: true`) with a short explanation, not a crash.

### 2026 rates and legal basis

- VAT: 10% — Value-Added Tax Act
- Withholding: 3.3% (income tax 3% + local income tax 0.3%) and 8.8% (8% + 0.8%) — Income Tax Act
- Severance pay: Guarantee of Workers' Retirement Benefits Act Art. 8; Labor Standards Act Art. 2
- Unemployment benefit: Employment Insurance Act Art. 45, 46, 50 and the attached table; 2026 daily upper limit KRW 68,100; 2026 minimum wage KRW 10,320/hour
- Net salary: 2026 employee-side rates — national pension 4.75% (with the 2026 cap and floor), health insurance 3.595%, long-term care insurance, employment insurance 0.9%, income tax and local income tax

Results are estimates for reference and are not tax, accounting or labor-law advice.

## Example questions

- "I invoiced a client KRW 3,300,000 including VAT — how much do I actually receive after 3.3% withholding?"
- "What is my monthly take-home on a KRW 60,000,000 annual salary?"
- "I worked at a company for 3 years and 2 months. How much severance pay am I owed?"
- "How many days of unemployment benefit can a 35-year-old who paid into employment insurance for 5 years get?"
- "How much should I charge per hour to take home KRW 4,000,000 a month?"

## Connect

The server is hosted and needs no installation. Add the URL to any MCP client that supports Streamable HTTP.

**Claude Code**

```bash
claude mcp add --transport http paros-workcalc https://mcp.parosmediahub.com/mcp
```

**Claude Desktop / Cursor / VS Code / other clients (`mcp.json`)**

```json
{
  "mcpServers": {
    "paros-workcalc": {
      "type": "http",
      "url": "https://mcp.parosmediahub.com/mcp"
    }
  }
}
```

**Local stdio (optional)**

Some desktop clients only launch local processes. The same worker also runs over stdio through the bundled bridge:

```json
{
  "mcpServers": {
    "paros-workcalc": {
      "command": "node",
      "args": ["/absolute/path/to/paros-workcalc-mcp/mcp-stdio.mjs"]
    }
  }
}
```

**Raw JSON-RPC check**

```bash
curl -sS https://mcp.parosmediahub.com/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"calc_vat_withholding","arguments":{"amount":1000000,"mode":"supply-to-total","withholding":"business"}}}'
```

Protocol versions accepted: `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`.

Limits: request body up to 32 KB; 120 requests per minute per IP.

## Self-hosting

The server is one file with no dependencies. It deploys to Cloudflare Pages (or any Worker-compatible runtime) in under a minute.

```bash
npm install -g wrangler
wrangler login
cp _worker.js dist/_worker.js
wrangler pages deploy dist --project-name my-workcalc-mcp
```

The deployed worker serves:

| Path | Content |
|---|---|
| `POST /mcp` | MCP endpoint (Streamable HTTP, stateless) |
| `/docs` | Human-readable guide page |
| `/` | Landing page |
| `/healthz` | `{ "ok": true, "server": "paros-workcalc", "version": "1.0.1", "tools": 5 }` |
| `/.well-known/mcp.json` | Endpoint description |
| `/.well-known/glama.json` | Glama maintainer info |
| `/.well-known/mcp-registry-auth` | Public key for Official MCP Registry domain proof (not a secret) |

## Development

```bash
node test.mjs
```

`test.mjs` runs 58 checks against the worker in-process: golden cases for all five calculators (values computed independently by hand and by a separate Python implementation), JSON-RPC handshake, `tools/list`, tool calls, error handling and protocol-version negotiation.

```
_worker.js        the whole server: calculators, JSON-RPC, docs and landing pages
dist/             deploy folder for Cloudflare Pages
mcp-stdio.mjs     stdio bridge for local clients
 test.mjs          58 golden-case and JSON-RPC tests
server.json       Official MCP Registry metadata
glama.json        Glama registry maintainer file
assets/icon-600.png
```

## Privacy

- Stateless: no sessions, no cookies, no accounts, no database.
- Inputs are used only to compute the response and are not stored, logged or shared.
- Read-only tools: the server cannot change anything on a user's system or accounts.
- The only outbound links are to `parosmediahub.com`.

## Related

- [PAROS 글자수·원고지 (PAROS TextFit)](https://github.com/dongnelifeplus/paros-textfit-mcp) — Korean character count, byte count, 200-character manuscript sheets and platform limit checks.
- Free web versions of the calculators: https://parosmediahub.com/tools

## License

[MIT](LICENSE) © PAROS Media Hub
