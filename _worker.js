/**
 * PAROS Work Calculator — remote MCP server (Streamable HTTP, stateless).
 * 계열: PAROS 일·정산 계산기 / PAROS Work Calculator
 *
 * 서버 1개 파일. 외부 의존성 없음. 입력은 계산에만 쓰고 저장·전송하지 않는다.
 * 모든 계산 로직은 parosmediahub.com의 자체 계산 코드(businessTools.ts, tools8/*)를
 * 그대로 이식해 화면 결과와 같은 값을 낸다.
 */

const SERVER_INFO = {
  name: "paros-workcalc",
  title: "PAROS 일·정산 계산기 (PAROS Work Calculator)",
  version: "1.0.1",
};
const SITE = "https://parosmediahub.com";
/** 공식 MCP 레지스트리 도메인 소유 증명(HTTP). 공개키이므로 비밀이 아니다. */
const REGISTRY_AUTH_FALLBACK = "v=MCPv1; k=ed25519; p=/B1Gt9KEuqQqwEzRqSLWhYb8HEq1jNWx9sCHdvQA2k4=";
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST_PROTOCOL = PROTOCOL_VERSIONS[0];

/* ───────────────────────── 계산 로직 (사이트와 동일) ───────────────────────── */

const VAT_RATE = 0.1;
const LOCAL_TAX_RATE = 0.1;
const TAX_BRACKETS = [
  { upTo: 14_000_000, rate: 0.06, deduction: 0 },
  { upTo: 50_000_000, rate: 0.15, deduction: 1_260_000 },
  { upTo: 88_000_000, rate: 0.24, deduction: 5_760_000 },
  { upTo: 150_000_000, rate: 0.35, deduction: 15_440_000 },
  { upTo: 300_000_000, rate: 0.38, deduction: 19_940_000 },
  { upTo: 500_000_000, rate: 0.4, deduction: 25_940_000 },
  { upTo: 1_000_000_000, rate: 0.42, deduction: 35_940_000 },
  { upTo: Number.POSITIVE_INFINITY, rate: 0.45, deduction: 65_940_000 },
];

function incomeTax(taxable) {
  if (!Number.isFinite(taxable) || taxable <= 0) return 0;
  const bracket = TAX_BRACKETS.find((b) => taxable <= b.upTo) ?? TAX_BRACKETS[TAX_BRACKETS.length - 1];
  return Math.max(0, Math.floor(taxable * bracket.rate - bracket.deduction));
}
function totalIncomeTax(taxable) {
  const base = incomeTax(taxable);
  return base + Math.floor(base * LOCAL_TAX_RATE);
}

function num(value, label, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ToolError(`${label} must be a number in KRW.`);
  }
  if (value < min || value > max) {
    throw new ToolError(`${label} must be between ${min.toLocaleString("en-US")} and ${max.toLocaleString("en-US")}.`);
  }
  return value;
}
function optNum(value, label, min, max, fallback = 0) {
  if (value === undefined || value === null) return fallback;
  return num(value, label, min, max);
}
function optBool(value, fallback = false) {
  return typeof value === "boolean" ? value : fallback;
}
function dateStr(value, label) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new ToolError(`${label} must be a date in YYYY-MM-DD format.`);
  }
  const t = toUTC(value);
  if (!Number.isFinite(t)) throw new ToolError(`${label} is not a valid date.`);
  return { text: value, t };
}

class ToolError extends Error {}

const DAY = 86_400_000;
function toUTC(s) {
  const [y, m, d] = s.split("-").map(Number);
  const t = Date.UTC(y, m - 1, d);
  if (new Date(t).getUTCFullYear() !== y || new Date(t).getUTCMonth() !== m - 1 || new Date(t).getUTCDate() !== d) return NaN;
  return t;
}
function addMonthsUTC(t, months) {
  const d = new Date(t);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const day = d.getUTCDate();
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, Math.min(day, last));
}

/* ① 부가세·원천징수 */
const WITHHOLDING_RATE = { business: 0.033, other: 0.088 };
function calcVatWithholding(a) {
  const amount = num(a.amount, "amount", 0, 10_000_000_000);
  const mode = a.mode;
  if (mode !== "supply-to-total" && mode !== "total-to-supply") {
    throw new ToolError('mode must be "supply-to-total" or "total-to-supply".');
  }
  const withholding = a.withholding;
  if (!["none", "business", "other"].includes(withholding)) {
    throw new ToolError('withholding must be "none", "business" or "other".');
  }
  const withholdingBase = a.withholdingBase === "total" ? "total" : "supply";

  let supply, vat;
  if (mode === "supply-to-total") {
    supply = Math.round(amount);
    vat = Math.floor(supply * VAT_RATE);
  } else {
    supply = Math.round(amount / (1 + VAT_RATE));
    vat = Math.round(amount) - supply;
  }
  const total = supply + vat;
  const base = withholdingBase === "supply" ? supply : total;
  const rate = withholding === "none" ? 0 : WITHHOLDING_RATE[withholding];
  const withholdingTotal = Math.floor(base * rate);
  const withholdingTax = Math.floor(base * rate * (1 / 1.1));
  const withholdingLocal = withholdingTotal - withholdingTax;
  const payout = total - withholdingTotal;
  return {
    supply,
    vat,
    total,
    withholdingTax,
    withholdingLocal,
    withholdingTotal,
    payout,
    withholdingRate: base > 0 ? Math.round((withholdingTotal / base) * 10000) / 100 : 0,
    mode,
    withholding,
    withholdingBase,
  };
}

/* ② 연봉 실수령액 (2026 근로자 부담 요율) */
const RATES_2026 = {
  pension: 0.0475,
  pensionCap: { H1: 6_370_000, H2: 6_590_000 },
  pensionFloor: { H1: 400_000, H2: 410_000 },
  health: 0.03595,
  ltcOfHealth: 0.9448 / 7.19,
  employment: 0.009,
};
const f10 = (n) => Math.floor(n / 10) * 10;
function earnedIncomeDeduction(pay) {
  const d =
    pay <= 5_000_000 ? pay * 0.7
    : pay <= 15_000_000 ? 3_500_000 + (pay - 5_000_000) * 0.4
    : pay <= 45_000_000 ? 7_500_000 + (pay - 15_000_000) * 0.15
    : pay <= 100_000_000 ? 12_000_000 + (pay - 45_000_000) * 0.05
    : 14_750_000 + (pay - 100_000_000) * 0.02;
  return Math.min(d, 20_000_000);
}
function basicTax(base) {
  for (const [cap, rate, prog] of TAX_BRACKETS_NS) if (base <= cap) return Math.max(0, base * rate - prog);
  return 0;
}
const TAX_BRACKETS_NS = TAX_BRACKETS.map((b) => [b.upTo, b.rate, b.deduction]);
function earnedTaxCredit(tax, pay) {
  const credit = tax <= 1_300_000 ? tax * 0.55 : 715_000 + (tax - 1_300_000) * 0.3;
  const limit =
    pay <= 33_000_000 ? 740_000
    : pay <= 70_000_000 ? Math.max(660_000, 740_000 - (pay - 33_000_000) * 0.008)
    : pay <= 120_000_000 ? Math.max(500_000, 660_000 - (pay - 70_000_000) * 0.5)
    : Math.max(200_000, 500_000 - (pay - 120_000_000) * 0.5);
  return Math.min(credit, limit);
}
function tableSpecialDeduction(pay, family) {
  const f = Math.min(3, Math.max(1, family));
  const base = f === 1 ? 3_100_000 : f === 2 ? 3_600_000 : 5_000_000;
  const extra3 = f === 3 ? Math.max(0, pay - 40_000_000) * 0.04 : 0;
  if (pay <= 30_000_000) return base + pay * (f === 3 ? 0.07 : 0.04) + extra3;
  if (pay <= 45_000_000) return base + pay * (f === 3 ? 0.07 : 0.04) - (pay - 30_000_000) * 0.05 + extra3;
  if (pay <= 70_000_000) return base + pay * (f === 1 ? 0.015 : f === 2 ? 0.02 : 0.05) + extra3;
  return base + pay * (f === 1 ? 0.005 : f === 2 ? 0.01 : 0.03) + extra3;
}
function tableChildMonthly(n) {
  if (n <= 0) return 0;
  if (n === 1) return 20_830;
  if (n === 2) return 45_830;
  return 45_830 + 33_330 * (n - 2);
}
function calcNetSalary(a) {
  const annualSalary = num(a.annualSalary, "annualSalary", 0, 2_000_000_000);
  if (annualSalary <= 0) throw new ToolError("annualSalary must be greater than 0.");
  const monthlyNonTaxable = optNum(a.monthlyNonTaxable, "monthlyNonTaxable", 0, 100_000_000, 0);
  const dependents = optNum(a.dependents, "dependents", 1, 20, 1);
  const children = optNum(a.children, "children", 0, 20, 0);
  const includesSeverance = optBool(a.includesSeverance, false);
  const half = a.half === "H1" ? "H1" : "H2";

  const monthlyGross = annualSalary / (includesSeverance ? 13 : 12);
  const taxable = Math.max(0, monthlyGross - monthlyNonTaxable);
  const base = Math.min(RATES_2026.pensionCap[half], Math.max(RATES_2026.pensionFloor[half], Math.floor(taxable / 1000) * 1000));
  const pension = f10(base * RATES_2026.pension);
  const health = f10(taxable * RATES_2026.health);
  const ltc = f10(health * RATES_2026.ltcOfHealth);
  const employment = f10(taxable * RATES_2026.employment);
  const pay = taxable * 12;
  const earned = pay - earnedIncomeDeduction(pay);
  const family = Math.max(1, dependents);
  const taxBase = Math.max(0, earned - 1_500_000 * family - pension * 12 - tableSpecialDeduction(pay, family));
  const computed = basicTax(taxBase);
  const annual = Math.max(0, computed - earnedTaxCredit(computed, pay));
  const incomeTax = f10(Math.max(0, annual / 12 - tableChildMonthly(children)));
  const localTax = f10(incomeTax * 0.1);
  const totalDeduction = pension + health + ltc + employment + incomeTax + localTax;
  const monthlyNet = Math.floor(monthlyGross - totalDeduction);
  return {
    monthlyGross: Math.floor(monthlyGross),
    pension,
    health,
    longTermCare: ltc,
    employment,
    incomeTax,
    localTax,
    totalDeduction,
    monthlyNet,
    annualNet: monthlyNet * 12,
    taxableMonthly: Math.floor(taxable),
    ratesYear: 2026,
    half,
  };
}

/* ③ 퇴직금 */
function calcSeverance(a) {
  const start = dateStr(a.startDate, "startDate");
  const lastWork = dateStr(a.lastWorkDate, "lastWorkDate");
  const retire = lastWork.t + DAY;
  if (retire <= start.t) throw new ToolError("startDate must be earlier than lastWorkDate.");
  const wages3m = num(a.wages3m, "wages3m", 0, 10_000_000_000);
  const annualBonus = optNum(a.annualBonus, "annualBonus", 0, 10_000_000_000, 0);
  const annualLeavePay = optNum(a.annualLeavePay, "annualLeavePay", 0, 10_000_000_000, 0);
  const monthlyOrdinaryWage = optNum(a.monthlyOrdinaryWage, "monthlyOrdinaryWage", 0, 1_000_000_000, 0);

  const serviceDays = Math.round((retire - start.t) / DAY);
  const periodDays = Math.round((retire - addMonthsUTC(retire, -3)) / DAY);
  const total3m = wages3m + (annualBonus * 3) / 12 + (annualLeavePay * 3) / 12;
  const avgDailyWage = total3m / periodDays;
  const ordinaryDailyWage = monthlyOrdinaryWage > 0 ? (monthlyOrdinaryWage / 209) * 8 : 0;
  const usedOrdinary = ordinaryDailyWage > avgDailyWage;
  const appliedDailyWage = usedOrdinary ? ordinaryDailyWage : avgDailyWage;
  const eligible = serviceDays >= 365;
  const severance = eligible ? Math.floor((appliedDailyWage * 30 * serviceDays) / 365) : 0;
  return {
    eligible,
    serviceDays,
    periodDays,
    avgDailyWage: Math.floor(avgDailyWage),
    ordinaryDailyWage: Math.floor(ordinaryDailyWage),
    appliedDailyWage: Math.floor(appliedDailyWage),
    usedOrdinaryWage: usedOrdinary,
    severance,
    severanceAfterTax: Math.floor(severance * 0.967),
    retirementDate: new Date(retire).toISOString().slice(0, 10),
  };
}

/* ④ 실업급여(구직급여) */
const UI_RULES = { 2025: { minWage: 10_030, upper: 66_000 }, 2026: { minWage: 10_320, upper: 68_100 } };
const DAYS_UNDER50 = [120, 150, 180, 210, 240];
const DAYS_50PLUS = [120, 180, 210, 240, 270];
function benefitDays(age, disabled, insuredYears) {
  const idx = insuredYears < 1 ? 0 : insuredYears < 3 ? 1 : insuredYears < 5 ? 2 : insuredYears < 10 ? 3 : 4;
  return (age >= 50 || disabled ? DAYS_50PLUS : DAYS_UNDER50)[idx];
}
function calcUnemployment(a) {
  const sep = dateStr(a.separationDate, "separationDate");
  const age = num(a.age, "age", 15, 100);
  const disabled = optBool(a.disabled, false);
  const insuredYears = num(a.insuredYears, "insuredYears", 0, 50);
  const wages3m = num(a.wages3m, "wages3m", 0, 10_000_000_000);
  if (wages3m <= 0) throw new ToolError("wages3m must be greater than 0.");
  const dailyHours = Math.min(8, Math.max(1, optNum(a.dailyHours, "dailyHours", 1, 8, 8)));

  const year = new Date(sep.t).getUTCFullYear();
  const known = Object.keys(UI_RULES).map(Number).sort((x, y) => x - y);
  let ruleYear = year;
  let ruleNote;
  if (!UI_RULES[year]) {
    ruleYear = year > known[known.length - 1] ? known[known.length - 1] : known[0];
    ruleNote = `${year} rates are not published in this tool; calculated with ${ruleYear} rates.`;
  }
  const rule = UI_RULES[ruleYear];

  const d = new Date(sep.t);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 2, 0)).getUTCDate();
  const from = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 3, Math.min(d.getUTCDate(), last));
  const periodDays = Math.round((sep.t - from) / DAY);
  const avgDailyWage = wages3m / periodDays;
  const rawDaily = avgDailyWage * 0.6;
  const lower = Math.round(rule.minWage * 0.8 * dailyHours);
  const upper = rule.upper;
  let daily = rawDaily;
  let clamp = "none";
  if (daily > upper) { daily = upper; clamp = "upper"; }
  if (daily < lower) { daily = lower; clamp = "lower"; }
  daily = Math.floor(daily);
  const days = benefitDays(age, disabled, insuredYears);
  return {
    ruleYear,
    ruleNote,
    avgDailyWage: Math.floor(avgDailyWage),
    rawDaily: Math.floor(rawDaily),
    lowerLimit: lower,
    upperLimit: upper,
    dailyBenefit: daily,
    benefitDays: days,
    totalBenefit: daily * days,
    monthly30: daily * 30,
    clamped: clamp,
    periodDays,
  };
}

/* ⑤ 프리랜서 필요 단가 */
function calcFreelanceRate(a) {
  const target = num(a.targetMonthlyNet, "targetMonthlyNet", 0, 1_000_000_000);
  if (target <= 0) throw new ToolError("targetMonthlyNet must be greater than 0.");
  const hours = num(a.billableHours, "billableHours", 1, 400);
  const fixed = optNum(a.monthlyFixed, "monthlyFixed", 0, 1_000_000_000, 0);
  const expenseRate = optNum(a.expenseRate, "expenseRate", 0, 90, 0);
  const bufferRate = optNum(a.bufferRate, "bufferRate", 0, 100, 0);

  const e = expenseRate / 100;
  const annualNet = target * 12;
  const annualFixed = fixed * 12;
  const monthlyNetAt = (annualRevenue) => {
    const taxable = Math.max(0, annualRevenue * (1 - e) - annualFixed);
    return (taxable - totalIncomeTax(taxable)) / 12;
  };
  let low = Math.max(0, annualNet + annualFixed);
  let high = Math.max(low + 1, low * 4 + 10_000_000);
  for (let i = 0; i < 80 && monthlyNetAt(high) < target; i++) high *= 2;
  for (let i = 0; i < 120; i++) {
    const mid = (low + high) / 2;
    if (monthlyNetAt(mid) < target) low = mid; else high = mid;
  }
  const annualRevenue = Math.ceil(high);
  const requiredRevenue = Math.ceil(annualRevenue / 12);
  const taxable = Math.max(0, annualRevenue * (1 - e) - annualFixed);
  const annualTax = totalIncomeTax(taxable);
  const hourlyRate = Math.ceil(requiredRevenue / hours);
  const withBuffer = hourlyRate * (1 + bufferRate / 100);
  return {
    requiredRevenue,
    hourlyRate,
    dailyRate8h: hourlyRate * 8,
    project10h: Math.round(withBuffer * 10),
    hourlyWithVat: Math.round(withBuffer * (1 + VAT_RATE)),
    annualRevenue,
    annualTax,
    effectiveTaxRate: taxable > 0 ? Math.round((annualTax / taxable) * 10000) / 100 : 0,
    bufferRate,
  };
}

/* ───────────────────────── 응답 포맷 ───────────────────────── */

const won = (n) => `${Math.floor(n).toLocaleString("ko-KR")}원`;
const wonEn = (n) => `KRW ${Math.floor(n).toLocaleString("en-US")}`;

function mdVat(r) {
  return `### 부가세·원천징수 계산 결과

| 항목 | 금액 |
|---|---|
| 공급가액 | ${won(r.supply)} |
| 부가세(10%) | ${won(r.vat)} |
| 합계 | ${won(r.total)} |
| 원천징수(${r.withholding === "business" ? "3.3%" : r.withholding === "other" ? "8.8%" : "없음"}) | ${won(r.withholdingTotal)} |
| └ 소득세 | ${won(r.withholdingTax)} |
| └ 지방소득세 | ${won(r.withholdingLocal)} |
| **실지급액** | **${won(r.payout)}** |

계산 기준: 부가가치세법(부가세 10%), 소득세법(사업소득 3%+지방소득세 0.3% / 기타소득 8%+0.8%). 원천징수 기준: ${r.withholdingBase === "supply" ? "공급가액" : "부가세 포함 합계"}.
세액공제·경비율·신고 방식에 따라 실제 납부액은 달라집니다. [PAROS 일·정산 계산기](${SITE}/tools/vat-withholding)`;
}

function mdNetSalary(r) {
  return `### 연봉 실수령액 계산 결과 (2026년 근로자 부담 요율)

| 항목 | 금액 |
|---|---|
| 월 세전 급여 | ${won(r.monthlyGross)} |
| 국민연금 | ${won(r.pension)} |
| 건강보험 | ${won(r.health)} |
| 장기요양보험 | ${won(r.longTermCare)} |
| 고용보험 | ${won(r.employment)} |
| 소득세 | ${won(r.incomeTax)} |
| 지방소득세 | ${won(r.localTax)} |
| 공제 합계 | ${won(r.totalDeduction)} |
| **월 실수령액** | **${won(r.monthlyNet)}** |

연 환산 실수령 ${won(r.annualNet)}. 국민연금 4.75%(${r.half === "H1" ? "1~6월" : "7~12월"} 상·하한), 건강보험 3.595%, 장기요양 0.9448/7.19, 고용보험 0.9%, 소득세는 간이세액표 작성 산식 기준입니다. 부양가족·비과세·연말정산 결과에 따라 달라집니다. [PAROS 일·정산 계산기](${SITE}/tools/net-salary)`;
}

function mdSeverance(r) {
  if (!r.eligible) {
    return `### 퇴직금 계산 결과

재직 ${r.serviceDays.toLocaleString()}일 — 계속근로 1년(365일) 미만이라 법정 퇴직금 지급 대상이 아닙니다.

근거: 근로자퇴직급여 보장법 제8조. [PAROS 일·정산 계산기](${SITE}/tools/severance)`;
  }
  return `### 퇴직금 계산 결과

| 항목 | 값 |
|---|---|
| 재직일수 | ${r.serviceDays.toLocaleString()}일 |
| 산정기간(3개월) | ${r.periodDays}일 |
| 1일 평균임금 | ${won(r.avgDailyWage)} |
${r.ordinaryDailyWage > 0 ? `| 1일 통상임금 | ${won(r.ordinaryDailyWage)} |\n` : ""}| 적용 일급 | ${won(r.appliedDailyWage)}${r.usedOrdinaryWage ? " (통상임금)" : ""} |
| **퇴직금(세전)** | **${won(r.severance)}** |

계산식: 퇴직금 = 1일 평균임금 × 30 × (재직일수 ÷ 365). 근거: 근로자퇴직급여 보장법 제8조, 근로기준법 제2조. 퇴직소득세는 반영하지 않았습니다. [PAROS 일·정산 계산기](${SITE}/tools/severance)`;
}

function mdUnemployment(r) {
  return `### 실업급여(구직급여) 계산 결과

| 항목 | 값 |
|---|---|
| 1일 구직급여 | ${won(r.dailyBenefit)}${r.clamped === "upper" ? " (상한)" : r.clamped === "lower" ? " (하한)" : ""} |
| 소정급여일수 | ${r.benefitDays}일 |
| **예상 총 수령액** | **${won(r.totalBenefit)}** |
| 월 환산(30일) | ${won(r.monthly30)} |
| 1일 평균임금 | ${won(r.avgDailyWage)} |
| 적용 기준 | ${r.ruleYear}년 (상한 ${won(r.upperLimit)} / 하한 ${won(r.lowerLimit)}) |

계산식: 1일 구직급여 = 1일 평균임금 × 60%, 상·하한 범위. 근거: 고용보험법 제45·46·50조 및 별표1.${r.ruleNote ? ` ${r.ruleNote}` : ""} 수급 요건(피보험단위기간 180일 이상, 비자발적 이직)은 고용센터 심사로 확정됩니다. [PAROS 일·정산 계산기](${SITE}/tools/unemployment)`;
}

function mdFreelanceRate(r) {
  return `### 프리랜서 필요 단가 계산 결과

| 항목 | 금액 |
|---|---|
| 필요 월 매출(세전) | ${won(r.requiredRevenue)} |
| **시간당 단가** | **${won(r.hourlyRate)}** |
| 8시간 일당 | ${won(r.dailyRate8h)} |
| 10시간 프로젝트 견적(안전 마진 ${r.bufferRate}%, 부가세 별도) | ${won(r.project10h)} |
| 부가세 포함 시간당 | ${won(r.hourlyWithVat)} |
| 연 환산 매출 | ${won(r.annualRevenue)} |
| 연 소득세 추정(지방세 포함) | ${won(r.annualTax)} |

목표 월 실수령액에서 소득세 누진구간을 이분법으로 역산했습니다(2026년 종합소득세 기본세율 6~45% + 지방소득세 10%, 소득공제 미적용). [PAROS 일·정산 계산기](${SITE}/tools/freelance-rate)`;
}

/* ───────────────────────── 툴 정의 ───────────────────────── */

const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true };

const TOOLS = [
  {
    name: "calc_vat_withholding",
    description:
      "Calculates Korean VAT and withholding tax for an invoice with PAROS 일·정산 계산기 (PAROS Work Calculator). Given an amount, whether it is a supply price or a VAT-inclusive total, and the withholding type (business income 3.3% = income tax 3% + local income tax 0.3%, or other income 8.8%), returns supply price, VAT(10%), total, withheld tax, local tax, and the actual payout. VAT follows the Value-Added Tax Act and withholding rates follow the Income Tax Act. Use for freelance invoices, quotes, and settlement checks. Does not provide tax filing advice.",
    inputSchema: {
      type: "object",
      properties: {
        amount: { type: "integer", minimum: 0, maximum: 10000000000, description: "Amount in KRW. Supply price or VAT-inclusive total depending on mode." },
        mode: { type: "string", enum: ["supply-to-total", "total-to-supply"], description: "supply-to-total: amount is the supply price; total-to-supply: amount already includes 10% VAT." },
        withholding: { type: "string", enum: ["none", "business", "other"], description: "none, business (3.3%: income tax 3% + local 0.3%), or other (8.8%: 8% + 0.8%)." },
        withholdingBase: { type: "string", enum: ["supply", "total"], default: "supply", description: "Whether withholding is applied to the supply price or the VAT-inclusive total." },
      },
      required: ["amount", "mode", "withholding"],
      additionalProperties: false,
    },
    annotations: { title: "부가세·원천징수 계산 (VAT & withholding)", ...ANNOTATIONS },
    run: (args) => {
      const r = calcVatWithholding(args);
      return { text: mdVat(r), structured: r };
    },
  },
  {
    name: "calc_net_salary",
    description:
      "Estimates Korean monthly net salary from an annual gross salary with PAROS 일·정산 계산기 (PAROS Work Calculator). Applies 2026 employee-side rates for national pension (4.75%, with the 2026 cap and floor), health insurance (3.595%), long-term care insurance, employment insurance (0.9%), income tax, and local income tax. Returns gross monthly pay, each deduction, and net pay. It is an estimate: dependents, non-taxable allowances, and year-end settlement are not fully included.",
    inputSchema: {
      type: "object",
      properties: {
        annualSalary: { type: "integer", minimum: 1, maximum: 2000000000, description: "Annual gross salary in KRW, before tax." },
        monthlyNonTaxable: { type: "integer", minimum: 0, maximum: 100000000, default: 0, description: "Monthly non-taxable allowance in KRW (for example meal allowance)." },
        dependents: { type: "integer", minimum: 1, maximum: 20, default: 1, description: "Number of dependents for tax deduction, including the employee." },
        children: { type: "integer", minimum: 0, maximum: 20, default: 0, description: "Number of children aged 8 to 20." },
        includesSeverance: { type: "boolean", default: false, description: "True when the annual salary includes severance pay (divided by 13)." },
        half: { type: "string", enum: ["H1", "H2"], default: "H2", description: "H1 for January to June, H2 for July to December (pension cap period)." },
      },
      required: ["annualSalary"],
      additionalProperties: false,
    },
    annotations: { title: "연봉 실수령액 (Net salary)", ...ANNOTATIONS },
    run: (args) => {
      const r = calcNetSalary(args);
      return { text: mdNetSalary(r), structured: r };
    },
  },
  {
    name: "calc_severance",
    description:
      "Calculates Korean statutory severance pay with PAROS 일·정산 계산기 (PAROS Work Calculator) under the Guarantee of Workers' Retirement Benefits Act Article 8 and the Labor Standards Act Article 2. Inputs are the employment start date, the last working date, the last 3 months' total wages, annual bonus, annual leave pay, and optionally the monthly ordinary wage. Returns eligibility (1 year or more of continuous service), service days, average daily wage, and severance pay before tax.",
    inputSchema: {
      type: "object",
      properties: {
        startDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Employment start date (YYYY-MM-DD)." },
        lastWorkDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Last working date (YYYY-MM-DD). The retirement date is the following day." },
        wages3m: { type: "integer", minimum: 0, maximum: 10000000000, description: "Total wages for the last 3 months before retirement, in KRW, before tax." },
        annualBonus: { type: "integer", minimum: 0, maximum: 10000000000, default: 0, description: "Total bonus paid over the last year, in KRW." },
        annualLeavePay: { type: "integer", minimum: 0, maximum: 10000000000, default: 0, description: "Annual leave pay paid over the last year, in KRW." },
        monthlyOrdinaryWage: { type: "integer", minimum: 0, maximum: 1000000000, description: "Optional monthly ordinary wage in KRW. Used when the ordinary wage is higher than the average wage." },
      },
      required: ["startDate", "lastWorkDate", "wages3m"],
      additionalProperties: false,
    },
    annotations: { title: "퇴직금 계산 (Severance pay)", ...ANNOTATIONS },
    run: (args) => {
      const r = calcSeverance(args);
      return { text: mdSeverance(r), structured: r };
    },
  },
  {
    name: "calc_unemployment",
    description:
      "Estimates Korean unemployment benefit (job-seeking allowance) with PAROS 일·정산 계산기 (PAROS Work Calculator) under the Employment Insurance Act Articles 45, 46 and 50 and the attached table. Uses the separation date, age, disability status, insured period, last 3 months' wages, and daily contracted hours. Applies the 2026 daily upper limit of KRW 68,100 and a lower limit based on the minimum wage, and returns the daily benefit, benefit days, and total. This is an estimate, not an official determination.",
    inputSchema: {
      type: "object",
      properties: {
        separationDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Separation (last employment) date (YYYY-MM-DD)." },
        age: { type: "integer", minimum: 15, maximum: 100, description: "Age at separation." },
        disabled: { type: "boolean", default: false, description: "True when the person has a disability (same benefit days as age 50 or older)." },
        insuredYears: { type: "number", minimum: 0, maximum: 50, description: "Employment insurance insured period in years; decimals allowed." },
        wages3m: { type: "integer", minimum: 1, maximum: 10000000000, description: "Total wages for the last 3 months before separation, in KRW, before tax." },
        dailyHours: { type: "number", minimum: 1, maximum: 8, default: 8, description: "Contracted working hours per day." },
      },
      required: ["separationDate", "age", "insuredYears", "wages3m"],
      additionalProperties: false,
    },
    annotations: { title: "실업급여 계산 (Unemployment benefit)", ...ANNOTATIONS },
    run: (args) => {
      const r = calcUnemployment(args);
      return { text: mdUnemployment(r), structured: r };
    },
  },
  {
    name: "calc_freelance_rate",
    description:
      "Converts a target monthly take-home amount into the revenue and hourly rate a Korean freelancer must charge, with PAROS 일·정산 계산기 (PAROS Work Calculator). Inputs are the target monthly net, billable hours per month, monthly fixed costs, expense rate, and safety margin. Returns required monthly revenue, hourly rate, 8-hour daily rate, a 10-hour project quote, the VAT-inclusive hourly rate, and an estimated annual income tax.",
    inputSchema: {
      type: "object",
      properties: {
        targetMonthlyNet: { type: "integer", minimum: 1, maximum: 1000000000, description: "Target monthly take-home amount in KRW." },
        billableHours: { type: "integer", minimum: 1, maximum: 400, description: "Billable hours per month." },
        monthlyFixed: { type: "integer", minimum: 0, maximum: 1000000000, default: 0, description: "Monthly fixed costs in KRW (insurance, rent, subscriptions)." },
        expenseRate: { type: "number", minimum: 0, maximum: 90, default: 0, description: "Business expense rate as a percentage of revenue." },
        bufferRate: { type: "number", minimum: 0, maximum: 100, default: 0, description: "Safety margin percentage added to the project quote." },
      },
      required: ["targetMonthlyNet", "billableHours"],
      additionalProperties: false,
    },
    annotations: { title: "프리랜서 필요 단가 (Freelance rate)", ...ANNOTATIONS },
    run: (args) => {
      const r = calcFreelanceRate(args);
      return { text: mdFreelanceRate(r), structured: r };
    },
  },
];

/* ───────────────────────── JSON-RPC ───────────────────────── */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS, DELETE",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

const json = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS, ...extra },
  });

const rpcError = (id, code, message, data) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });

function negotiateVersion(requested) {
  if (typeof requested === "string" && PROTOCOL_VERSIONS.includes(requested)) return requested;
  return LATEST_PROTOCOL;
}

function handleRpc(msg) {
  const id = msg.id ?? null;
  const isNotification = msg.id === undefined || msg.id === null;
  const method = msg.method;

  switch (method) {
    case "initialize": {
      const requested = msg.params?.protocolVersion;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiateVersion(requested),
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions:
            "PAROS 일·정산 계산기: 부가세·원천징수, 연봉 실수령액, 퇴직금, 실업급여, 프리랜서 필요 단가를 한국 법령 기준으로 계산하는 무상태 계산 도구입니다. 입력값은 저장하지 않습니다.",
        },
      };
    }
    case "notifications/initialized":
    case "notifications/cancelled":
    case "notifications/roots/list_changed":
      return null;
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "logging/setLevel":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: TOOLS.map(({ run, ...t }) => t) } };
    case "resources/list":
      return { jsonrpc: "2.0", id, result: { resources: [] } };
    case "resources/templates/list":
      return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
    case "prompts/list":
      return { jsonrpc: "2.0", id, result: { prompts: [] } };
    case "tools/call": {
      const name = msg.params?.name;
      const args = msg.params?.arguments && typeof msg.params.arguments === "object" ? msg.params.arguments : {};
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${name}`);
      try {
        const { text, structured } = tool.run(args);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text }],
            structuredContent: structured,
            isError: false,
          },
        };
      } catch (err) {
        const message = err instanceof ToolError ? err.message : "Invalid input for this calculator.";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `계산할 수 없습니다: ${message}\nUsage and schema: tools/list → ${name}` }],
            isError: true,
          },
        };
      }
    }
    default:
      if (isNotification) return null;
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

/* 단순 IP 레이트리밋 (isolate 로컬, 최선 노력) */
const HITS = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const bucket = HITS.get(ip);
  if (!bucket || now - bucket.start > 60_000) {
    HITS.set(ip, { start: now, count: 1 });
    if (HITS.size > 5000) HITS.clear();
    return false;
  }
  bucket.count += 1;
  return bucket.count > 120;
}

/* ───────────────────────── 정적/안내 페이지 ───────────────────────── */

const LANDING = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>PAROS 일·정산 계산기 — MCP 서버</title>
<meta name="description" content="부가세·원천징수·연봉 실수령·퇴직금·실업급여·프리랜서 단가를 한국 법령 기준으로 계산하는 무료 MCP 서버."/>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,"Apple SD Gothic Neo","Malgun Gothic",sans-serif;background:#07080d;color:#e9ecf5;line-height:1.65}
.wrap{max-width:820px;margin:0 auto;padding:56px 22px 90px}
.badge{display:inline-block;font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#7ee0ff;border:1px solid #1d3c4d;background:#0b1a22;padding:6px 12px;border-radius:999px}
h1{font-size:clamp(26px,4.6vw,40px);line-height:1.25;margin:18px 0 10px;letter-spacing:-.02em}
h1 span{background:linear-gradient(100deg,#8ef0ff,#b9a5ff 55%,#ffd9a0);-webkit-background-clip:text;background-clip:text;color:transparent}
p.lead{color:#a9b4c9;margin:0 0 28px}
.card{background:linear-gradient(160deg,#0e1220,#0a0c14);border:1px solid #1c2334;border-radius:18px;padding:20px 22px;margin:14px 0}
.card h2{font-size:15px;margin:0 0 10px;color:#cfe0ff;letter-spacing:.01em}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
code{background:#141a29;border:1px solid #232c40;border-radius:6px;padding:1px 6px;font-size:.9em;color:#b9e6ff}
pre{background:#0a0f1a;border:1px solid #1c2334;border-radius:12px;padding:14px;overflow:auto;font-size:12.5px;color:#c8d6ef}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:8px 6px;border-bottom:1px solid #1c2334;vertical-align:top}
th{color:#8d9ab5;font-weight:600;font-size:12.5px;letter-spacing:.04em;text-transform:uppercase}
td b{color:#fff}
a{color:#7ee0ff;text-decoration:none}
a:hover{text-decoration:underline}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#3ce08a;margin-right:7px;box-shadow:0 0 10px #3ce08a}
.foot{margin-top:34px;color:#6b7690;font-size:12.5px}
</style></head><body><div class="wrap">
<span class="badge">Remote MCP · Streamable HTTP</span>
<h1>PAROS <span>일·정산 계산기</span><br/>MCP 서버</h1>
<p class="lead">부가세·원천징수, 연봉 실수령액, 퇴직금, 실업급여, 프리랜서 필요 단가를 한국 법령 기준으로 계산합니다. 무료·로그인 없음·입력값 저장 없음.</p>
<div class="card">
<h2><span class="dot"></span>Endpoint</h2>
<p style="margin:0 0 10px"><code>POST https://paros-workcalc-mcp.pages.dev/mcp</code></p>
<p style="margin:0;color:#8d9ab5;font-size:13.5px">JSON-RPC 2.0 · Stateless(세션 없음) · 인증 없음 · CORS 허용 · 프로토콜 2025-11-25 / 2025-06-18 / 2025-03-26 / 2024-11-05</p>
</div>
<div class="card">
<h2>툴 5종</h2>
<table>
<tr><th>툴</th><th>하는 일</th></tr>
<tr><td><b>calc_vat_withholding</b></td><td>공급가액·부가세(10%)·원천징수(3.3% / 8.8%)·실지급액</td></tr>
<tr><td><b>calc_net_salary</b></td><td>연봉 → 4대보험·소득세 공제 후 월 실수령액 (2026 요율)</td></tr>
<tr><td><b>calc_severance</b></td><td>재직일수·1일 평균임금 → 법정 퇴직금</td></tr>
<tr><td><b>calc_unemployment</b></td><td>1일 구직급여·소정급여일수·총 수령액 (상한 68,100원)</td></tr>
<tr><td><b>calc_freelance_rate</b></td><td>목표 실수령액 → 필요 매출·시간당 단가·프로젝트 견적</td></tr>
</table>
</div>
<div class="card">
<h2>연결 방법 (Claude·ChatGPT 등 MCP 클라이언트)</h2>
<pre>{
  "mcpServers": {
    "paros-workcalc": {
      "type": "http",
      "url": "https://paros-workcalc-mcp.pages.dev/mcp"
    }
  }
}</pre>
<pre>curl -s https://paros-workcalc-mcp.pages.dev/mcp \\
  -H 'content-type: application/json' \\
  -H 'accept: application/json, text/event-stream' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'</pre>
</div>
<div class="card">
<h2>동작 확인</h2>
<p style="margin:0 0 10px"><a href="/healthz">/healthz</a> — 상태 확인</p>
<p style="margin:0;color:#8d9ab5;font-size:13.5px">모든 계산은 자체 코드로 처리하며 외부 유료 API·구독·로그인이 필요 없습니다. 법령 근거(부가가치세법, 소득세법, 근로자퇴직급여 보장법, 고용보험법, 근로기준법)를 응답에 표시합니다.</p>
</div>
<p class="foot">© PAROS Media Hub · <a href="${SITE}/tools">parosmediahub.com/tools</a> — 계산 결과는 참고용 추정치이며 세무·노무 자문이 아닙니다.</p>
</div></body></html>`;

const DOCS = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>PAROS 일·정산 계산기 MCP — 사용 안내</title>
<style>body{margin:0;background:#07080d;color:#e9ecf5;font-family:system-ui,-apple-system,"Apple SD Gothic Neo","Malgun Gothic",sans-serif;line-height:1.7}
.w{max-width:800px;margin:0 auto;padding:48px 22px 80px}h1{font-size:26px;letter-spacing:-.02em}h2{font-size:17px;margin-top:34px;color:#cfe0ff}
p,li{color:#b6c0d4}code{background:#141a29;border:1px solid #232c40;border-radius:6px;padding:1px 6px;color:#b9e6ff;font-size:.92em}
pre{background:#0a0f1a;border:1px solid #1c2334;border-radius:12px;padding:14px;overflow:auto;font-size:12.5px;color:#c8d6ef}
a{color:#7ee0ff}table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:7px 6px;border-bottom:1px solid #1c2334}</style></head><body><div class="w">
<h1>PAROS 일·정산 계산기 — MCP 서버 사용 안내</h1>
<p>부가세·원천징수, 연봉 실수령액, 퇴직금, 실업급여, 프리랜서 필요 단가를 한국 법령 기준으로 계산하는 무료 원격 MCP 서버입니다. 로그인·API 키·유료 구독이 필요 없습니다.</p>
<h2>1. 연결 정보</h2>
<table><tr><th>항목</th><th>값</th></tr>
<tr><td>MCP Endpoint</td><td><code>https://paros-workcalc-mcp.pages.dev/mcp</code></td></tr>
<tr><td>전송 방식</td><td>Streamable HTTP</td></tr>
<tr><td>상태</td><td>Stateless (세션·쿠키 없음)</td></tr>
<tr><td>인증</td><td>없음</td></tr>
<tr><td>지원 프로토콜</td><td>2025-11-25 / 2025-06-18 / 2025-03-26 / 2024-11-05</td></tr></table>
<h2>2. 설정 예시 (Claude Desktop · Cursor · VS Code)</h2>
<pre>{
  "mcpServers": {
    "paros-workcalc": {
      "type": "http",
      "url": "https://paros-workcalc-mcp.pages.dev/mcp"
    }
  }
}</pre>
<h2>3. 툴 5종</h2>
<table>
<tr><th>툴</th><th>입력</th><th>출력</th></tr>
<tr><td>calc_vat_withholding</td><td>금액, 공급가/부가세 포함 구분, 원천징수 유형(3.3%·8.8%)</td><td>공급가액·부가세·합계·원천징수·실지급액</td></tr>
<tr><td>calc_net_salary</td><td>연봉, 월 비과세, 부양가족, 자녀 수</td><td>4대보험·소득세 공제와 월 실수령액</td></tr>
<tr><td>calc_severance</td><td>입사일, 마지막 근무일, 3개월 임금, 상여·연차수당</td><td>재직일수·평균임금·퇴직금</td></tr>
<tr><td>calc_unemployment</td><td>이직일, 나이, 가입기간, 3개월 임금, 1일 근로시간</td><td>1일 구직급여·소득급여일수·총액</td></tr>
<tr><td>calc_freelance_rate</td><td>목표 월 실수령, 청구 가능 시간, 고정비, 경비율</td><td>필요 매출·시간당 단가·프로젝트 견적</td></tr>
</table>
<h2>4. 계산 근거</h2>
<ul><li>부가세 10% — 부가가치세법</li><li>원천징수 3.3%(소득세 3%+지방소득세 0.3%) / 8.8%(8%+0.8%) — 소득세법</li><li>퇴직금 — 근로자퇴직급여 보장법 제8조, 근로기준법 제2조</li><li>실업급여 — 고용보험법 제45·46·50조 및 별표1, 2026년 상한 68,100원·최저임금 10,320원</li><li>4대보험·소득세 — 2026년 근로자 부담 요율과 간이세액표 작성 산식</li></ul>
<h2>5. 데이터 처리</h2>
<p>입력값은 계산에만 사용하며 서버에 저장·기록하지 않습니다. 쿠키·세션·개인정보를 수집하지 않습니다. 결과는 참고용 추정치이며 세무·노무 자문이 아닙니다.</p>
<h2>6. 문의</h2>
<p>운영: PAROS Media Hub · <a href="https://parosmediahub.com/contact">parosmediahub.com/contact</a> · 개인정보 처리방침: <a href="https://parosmediahub.com/privacy">parosmediahub.com/privacy</a></p>
</div></body></html>`;

/* ───────────────────────── 라우팅 ───────────────────────── */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const ip = request.headers.get("cf-connecting-ip") || "unknown";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (path === "/healthz") {
      return json({ ok: true, server: SERVER_INFO.name, version: SERVER_INFO.version, tools: TOOLS.length, uptime: "stateless" });
    }

    if (path === "/.well-known/mcp-registry-auth") {
      const token = env?.MCP_REGISTRY_AUTH || REGISTRY_AUTH_FALLBACK;
      if (!token) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
      return new Response(token.trim() + "\n", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    if (path === "/docs" || path === "/docs/") {
      return new Response(DOCS, { status: 200, headers: { "content-type": "text/html; charset=utf-8", ...CORS } });
    }

    if (path === "/.well-known/glama.json") {
      return json({
        $schema: "https://glama.ai/mcp/schemas/server.json",
        maintainers: ["dongnelifeplus"],
        name: SERVER_INFO.title,
        description: "Korean VAT, withholding, net salary, severance and unemployment benefit calculators.",
        remotes: [{ type: "streamable-http", url: `${url.origin}/mcp` }],
      });
    }

    if (path === "/.well-known/mcp.json") {
      return json({
        name: SERVER_INFO.name,
        title: SERVER_INFO.title,
        version: SERVER_INFO.version,
        endpoint: `${url.origin}/mcp`,
        transport: "streamable-http",
        authentication: "none",
        tools: TOOLS.map((t) => t.name),
      });
    }

    if (path === "/mcp" || path === "/") {
      if (request.method === "GET" && path === "/mcp") {
        return new Response(JSON.stringify({ ok: true, message: "This stateless MCP endpoint accepts POST JSON-RPC requests.", endpoint: `${url.origin}/mcp` }), {
          status: 405,
          headers: { "content-type": "application/json; charset=utf-8", allow: "POST, OPTIONS, DELETE", ...CORS },
        });
      }
      if (request.method === "DELETE" && path === "/mcp") {
        return new Response(null, { status: 204, headers: CORS });
      }
      if (request.method !== "POST") {
        if (path === "/") {
          return new Response(LANDING, { status: 200, headers: { "content-type": "text/html; charset=utf-8", ...CORS } });
        }
        return new Response("Method not allowed", { status: 405, headers: { allow: "POST, OPTIONS", ...CORS } });
      }

      if (rateLimited(ip)) {
        return json(rpcError(null, -32000, "Rate limit exceeded: 120 requests per minute per IP."), 429, { "retry-after": "60" });
      }

      const contentLength = Number(request.headers.get("content-length") || 0);
      if (contentLength > 32 * 1024) {
        return json(rpcError(null, -32600, "Request body too large (32KB limit)."), 413);
      }

      let payload;
      try {
        payload = await request.json();
      } catch {
        return json(rpcError(null, -32700, "Parse error: body must be JSON."), 400);
      }

      try {
        if (Array.isArray(payload)) {
          if (payload.length === 0) return json(rpcError(null, -32600, "Invalid Request: empty batch."), 400);
          const out = payload.map((m) => handleRpc(m)).filter(Boolean);
          if (out.length === 0) return new Response(null, { status: 202, headers: CORS });
          return json(out, 200, { "mcp-protocol-version": negotiateVersion(request.headers.get("mcp-protocol-version")) });
        }
        if (!payload || typeof payload !== "object" || typeof payload.method !== "string") {
          return json(rpcError(payload?.id ?? null, -32600, "Invalid Request: method is required."), 200);
        }
        const result = handleRpc(payload);
        if (!result) return new Response(null, { status: 202, headers: CORS });
        return json(result, 200, { "mcp-protocol-version": negotiateVersion(request.headers.get("mcp-protocol-version")) });
      } catch (err) {
        return json(rpcError(null, -32603, `Internal error: ${err?.message || "unknown"}`), 500);
      }
    }

    return new Response("Not found", { status: 404, headers: CORS });
  },
};
