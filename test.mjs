/**
 * 골든케이스 + JSON-RPC 통합 테스트 — 로컬(workerd 없이 node)에서 Worker fetch를 직접 호출한다.
 * 실행: node work/mcp-workcalc/test.mjs
 */
import worker from "./_worker.js";

const origin = "https://paros-workcalc-mcp.pages.dev";
let pass = 0;
const fails = [];

function rpc(body, method = "POST") {
  return worker.fetch(
    new Request(`${origin}/mcp`, {
      method,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: method === "POST" ? JSON.stringify(body) : undefined,
    }),
  );
}

async function call(name, args) {
  const res = await rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });
  const json = await res.json();
  return json.result;
}

function eq(label, actual, expected, tol = 0) {
  const ok = typeof expected === "number" ? Math.abs(actual - expected) <= tol : JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) pass++;
  else fails.push(`${label}: got ${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`);
}

// ── initialize / tools/list
{
  const res = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
  const j = await res.json();
  eq("initialize.protocolVersion", j.result.protocolVersion, "2025-06-18");
  eq("initialize.capabilities.tools", !!j.result.capabilities.tools, true);
  eq("initialize.serverInfo.name", j.result.serverInfo.name, "paros-workcalc");
}
{
  const res = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const j = await res.json();
  const names = j.result.tools.map((t) => t.name);
  eq("tools/list count", names.length, 5);
  eq("tools/list names", names, ["calc_vat_withholding", "calc_net_salary", "calc_severance", "calc_unemployment", "calc_freelance_rate"]);
  for (const t of j.result.tools) {
    if (!t.description || t.description.length > 1024) fails.push(`${t.name}: description length ${t.description?.length}`);
    if (!t.annotations?.title) fails.push(`${t.name}: missing annotations.title`);
    for (const k of ["readOnlyHint", "destructiveHint", "openWorldHint", "idempotentHint"]) {
      if (typeof t.annotations?.[k] !== "boolean") fails.push(`${t.name}: annotation ${k} missing`);
    }
    if (!t.inputSchema?.type) fails.push(`${t.name}: inputSchema missing`);
    if (JSON.stringify(t).toLowerCase().includes("kakao")) fails.push(`${t.name}: forbidden word kakao`);
    if (JSON.stringify(t).toLowerCase().includes("alltalk") || JSON.stringify(t).includes("끄덕")) fails.push(`${t.name}: forbidden brand`);
  }
  if (fails.length === 0) pass++;
}
{
  const res = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
  eq("notification status", res.status, 202);
}
{
  const res = await rpc({ jsonrpc: "2.0", id: 3, method: "no/such/method" });
  const j = await res.json();
  eq("unknown method code", j.error.code, -32601);
}

// ── ① 부가세·원천징수 (스펙 문서 예시와 동일해야 함)
{
  const r = await call("calc_vat_withholding", { amount: 1000000, mode: "supply-to-total", withholding: "business", withholdingBase: "supply" });
  eq("vat supply", r.structuredContent.supply, 1_000_000);
  eq("vat vat", r.structuredContent.vat, 100_000);
  eq("vat total", r.structuredContent.total, 1_100_000);
  eq("vat withheld", r.structuredContent.withholdingTotal, 33_000);
  eq("vat income tax", r.structuredContent.withholdingTax, 30_000);
  eq("vat local", r.structuredContent.withholdingLocal, 3_000);
  eq("vat payout", r.structuredContent.payout, 1_067_000);
  eq("vat markdown has table", r.content[0].text.includes("실지급액"), true);
}
{
  // 110만원 부가세 포함 → 공급가 100만원
  const r = await call("calc_vat_withholding", { amount: 1_100_000, mode: "total-to-supply", withholding: "other", withholdingBase: "total" });
  eq("vat-incl supply", r.structuredContent.supply, 1_000_000);
  eq("vat-incl vat", r.structuredContent.vat, 100_000);
  eq("other withheld 8.8% of total", r.structuredContent.withholdingTotal, Math.floor(1_100_000 * 0.088));
  eq("other payout", r.structuredContent.payout, 1_100_000 - Math.floor(1_100_000 * 0.088));
}
{
  // none: 원천징수 0
  const r = await call("calc_vat_withholding", { amount: 500_000, mode: "supply-to-total", withholding: "none" });
  eq("no withholding", r.structuredContent.withholdingTotal, 0);
  eq("no withholding payout", r.structuredContent.payout, 550_000);
}
{
  // 잘못된 입력은 isError
  const r = await call("calc_vat_withholding", { amount: -1, mode: "supply-to-total", withholding: "business" });
  eq("bad amount isError", r.isError, true);
}

// ── ② 연봉 실수령액 (연봉 4,000만·비과세 20만·부양 1·자녀 0·H2)
{
  const r = await call("calc_net_salary", { annualSalary: 40_000_000, monthlyNonTaxable: 200_000, dependents: 1, children: 0 });
  const s = r.structuredContent;
  eq("net monthlyGross", s.monthlyGross, Math.floor(40_000_000 / 12));
  // 4대보험은 과세 월급여(3,133,333) 기준
  eq("net pension", s.pension, Math.floor((Math.floor((40_000_000 / 12 - 200_000) / 1000) * 1000 * 0.0475) / 10) * 10);
  eq("net health", s.health, Math.floor(((40_000_000 / 12 - 200_000) * 0.03595) / 10) * 10);
  eq("net employment", s.employment, Math.floor(((40_000_000 / 12 - 200_000) * 0.009) / 10) * 10);
  eq("net incomeTax>0", s.incomeTax > 0, true);
  eq("net localTax", s.localTax, Math.floor((s.incomeTax * 0.1) / 10) * 10);
  eq(
    "net deduction sum",
    s.totalDeduction,
    s.pension + s.health + s.longTermCare + s.employment + s.incomeTax + s.localTax,
  );
  eq("net monthlyNet", s.monthlyNet, Math.floor(40_000_000 / 12 - s.totalDeduction));
  console.log(`   ▸ 연봉 4,000만 실수령: 월 ${s.monthlyNet.toLocaleString()}원 (공제 ${s.totalDeduction.toLocaleString()}원)`);
}
{
  const r = await call("calc_net_salary", { annualSalary: 60_000_000, dependents: 3, children: 2, half: "H1" });
  eq("net60 status", r.isError, false);
  console.log(`   ▸ 연봉 6,000만·3인·자녀2 실수령: 월 ${r.structuredContent.monthlyNet.toLocaleString()}원`);
}

// ── ③ 퇴직금 (2020-01-01 ~ 2023-12-31, 3개월 900만)
{
  const r = await call("calc_severance", { startDate: "2020-01-01", lastWorkDate: "2023-12-31", wages3m: 9_000_000 });
  const s = r.structuredContent;
  eq("sev serviceDays", s.serviceDays, 1461);
  eq("sev eligible", s.eligible, true);
  // 퇴직일 2024-01-01, 산정기간 2023-10-01~2024-01-01 = 92일
  eq("sev periodDays", s.periodDays, 92);
  eq("sev avgDaily", s.avgDailyWage, Math.floor(9_000_000 / 92));
  const expected = Math.floor((Math.floor((9_000_000 / 92) * 30 * 1461) / 365));
  eq("sev amount", s.severance, Math.floor((9_000_000 / 92) * 30 * 1461 / 365), 1);
  console.log(`   ▸ 퇴직금: ${s.severance.toLocaleString()}원 (재직 ${s.serviceDays}일)`);
}
{
  const r = await call("calc_severance", { startDate: "2023-06-01", lastWorkDate: "2024-01-31", wages3m: 6_000_000 });
  eq("sev short service not eligible", r.structuredContent.eligible, false);
  eq("sev short service amount", r.structuredContent.severance, 0);
}
{
  const r = await call("calc_severance", { startDate: "2020-13-01", lastWorkDate: "2024-01-31", wages3m: 6_000_000 });
  eq("sev bad date isError", r.isError, true);
}

// ── ④ 실업급여 (2026-01-10 이직, 35세, 3년, 3개월 900만, 8시간)
{
  const r = await call("calc_unemployment", { separationDate: "2026-01-10", age: 35, insuredYears: 3, wages3m: 9_000_000, dailyHours: 8 });
  const s = r.structuredContent;
  eq("ui ruleYear", s.ruleYear, 2026);
  eq("ui benefitDays", s.benefitDays, 180);
  const lower = Math.round(10_320 * 0.8 * 8); // 66,048
  eq("ui lower", s.lowerLimit, lower);
  const expectedDaily = Math.min(68_100, Math.max(lower, Math.floor((9_000_000 / s.periodDays) * 0.6)));
  eq("ui daily", s.dailyBenefit, expectedDaily);
  eq("ui total", s.totalBenefit, expectedDaily * 180);
  console.log(`   ▸ 실업급여: 1일 ${s.dailyBenefit.toLocaleString()}원 × ${s.benefitDays}일 = ${s.totalBenefit.toLocaleString()}원 (${s.clamped})`);
}
{
  // 50세 이상 → 급여일수 더 많음
  const r = await call("calc_unemployment", { separationDate: "2026-03-31", age: 55, insuredYears: 12, wages3m: 15_000_000, dailyHours: 8 });
  eq("ui 50+ days", r.structuredContent.benefitDays, 270);
}
{
  const r = await call("calc_unemployment", { separationDate: "2026-03-31", age: 55, insuredYears: 12, wages3m: 0, dailyHours: 8 });
  eq("ui zero wages isError", r.isError, true);
}

// ── ⑤ 프리랜서 단가 (목표 300만, 100시간)
{
  const r = await call("calc_freelance_rate", { targetMonthlyNet: 3_000_000, billableHours: 100 });
  const s = r.structuredContent;
  eq("rate requiredRevenue>0", s.requiredRevenue > 3_000_000, true);
  eq("rate hourly", s.hourlyRate, Math.ceil(s.requiredRevenue / 100));
  eq("rate daily", s.dailyRate8h, s.hourlyRate * 8);
  console.log(`   ▸ 프리랜서: 월 매출 ${s.requiredRevenue.toLocaleString()}원 · 시간당 ${s.hourlyRate.toLocaleString()}원 · 연 세금 ${s.annualTax.toLocaleString()}원`);
}
{
  const r = await call("calc_freelance_rate", { targetMonthlyNet: 5_000_000, billableHours: 120, monthlyFixed: 500_000, expenseRate: 15, bufferRate: 20 });
  eq("rate with buffer status", r.isError, false);
  eq("rate buffer applied", r.structuredContent.project10h > 0, true);
}

// ── CORS / health / 404
{
  const res = await worker.fetch(new Request(`${origin}/mcp`, { method: "OPTIONS" }));
  eq("options 204", res.status, 204);
  eq("cors header", res.headers.get("access-control-allow-origin"), "*");
}
{
  const res = await worker.fetch(new Request(`${origin}/healthz`));
  const j = await res.json();
  eq("healthz ok", j.ok, true);
  eq("healthz tools", j.tools, 5);
}
{
  const res = await worker.fetch(new Request(`${origin}/nope`));
  eq("404", res.status, 404);
}
{
  const res = await worker.fetch(new Request(`${origin}/`, { headers: { accept: "text/html" } }));
  eq("landing 200", res.status, 200);
}

console.log(`\nPASS ${pass} / FAIL ${fails.length}`);
if (fails.length) {
  console.log(fails.join("\n"));
  process.exit(1);
}
