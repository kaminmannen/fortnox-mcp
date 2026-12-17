import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { fortnoxRequest, fetchAllPages } from "../services/api.js";
import { ResponseFormat } from "../constants.js";
import { buildToolResponse, buildErrorResponse, formatMoney } from "../services/formatters.js";
import { monthlyRate } from "../services/currency.js";

/**
 * Data-quality tools:
 * - fortnox_revenue_by_year: booked revenue per financial year from the SIE
 *   export (#RES per account), i.e. the ledger's own SEK figures.
 * - fortnox_currency_audit: every customer invoice per financial year and
 *   currency, original amounts vs SEK, plus anomalies in currency data.
 */

interface FinancialYear { Id: number; FromDate: string; ToDate: string }

async function getFinancialYears(): Promise<FinancialYear[]> {
  const r = await fortnoxRequest<{ FinancialYears: FinancialYear[] }>("/3/financialyears");
  return (r.FinancialYears || []).sort((a, b) => a.FromDate.localeCompare(b.FromDate));
}

function fyLabel(fy: FinancialYear): string {
  const a = fy.FromDate.slice(0, 4), b = fy.ToDate.slice(0, 4);
  return a === b ? a : `${a}/${b.slice(2)}`;
}

function fyFor(date: string | undefined, years: FinancialYear[]): FinancialYear | undefined {
  if (!date) return undefined;
  return years.find((y) => date >= y.FromDate && date <= y.ToDate);
}

const fmt = z.nativeEnum(ResponseFormat).default(ResponseFormat.MARKDOWN)
  .describe("Output format: 'markdown' or 'json'");

const RevenueSchema = z.object({
  from_year: z.string().regex(/^\d{4}$/).optional().describe("First calendar year the financial year starts in (default: all)"),
  to_year: z.string().regex(/^\d{4}$/).optional().describe("Last calendar year the financial year starts in (default: all)"),
  account_from: z.number().int().min(1000).max(9999).default(3000).describe("First revenue account (default 3000)"),
  account_to: z.number().int().min(1000).max(9999).default(3999).describe("Last revenue account (default 3999)"),
  response_format: fmt
}).strict();

const AuditSchema = z.object({
  from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Start date (default: first financial year)"),
  to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("End date (default: today)"),
  deviation_threshold_percent: z.number().min(0).max(100).default(5)
    .describe("Flag invoices whose own rate deviates more than this from the Riksbank monthly average"),
  max_anomalies: z.number().int().min(0).max(200).default(40),
  response_format: fmt
}).strict();

export function registerAuditTools(server: McpServer): void {
  server.registerTool(
    "fortnox_revenue_by_year",
    {
      title: "Booked Revenue per Financial Year (SIE)",
      description: `Booked revenue per financial year from the ledger (SIE export, result per account), in SEK excluding VAT.
This is the bookkeeping's own figure and the reference to reconcile invoice-based totals against.
Default accounts 3000-3999: 3000-3799 = net sales, 3800-3999 = other operating income. Revenue is shown as positive.`,
      inputSchema: RevenueSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (p: z.infer<typeof RevenueSchema>) => {
      try {
        let years = await getFinancialYears();
        if (p.from_year) years = years.filter((y) => y.FromDate.slice(0, 4) >= p.from_year!);
        if (p.to_year) years = years.filter((y) => y.FromDate.slice(0, 4) <= p.to_year!);

        const rows: Array<{ year: string; from: string; to: string; net_sales: number; other_income: number; total: number; accounts: Record<string, { name: string; amount: number }> }> = [];
        for (const fy of years) {
          const sie = await fortnoxRequest<string>(`/3/sie/1`, "GET", undefined, { financialyear: fy.Id }, { raw: true });
          const names: Record<string, string> = {};
          const cp437 = (s: string) => s.replace(/[\x80-\xff]/g, (ch) => ({ "\x86": "å", "\x84": "ä", "\x94": "ö", "\x8f": "Å", "\x8e": "Ä", "\x99": "Ö", "\x82": "é", "\x81": "ü", "\x9a": "Ü" } as Record<string, string>)[ch] ?? ch);
          const accounts: Record<string, { name: string; amount: number }> = {};
          for (const line of sie.split(/\r?\n/)) {
            const k = line.match(/^#KONTO\s+(\d{4})\s+"?([^"]*)"?/);
            if (k) { names[k[1]] = cp437(k[2].trim()); continue; }
            const r = line.match(/^#RES\s+0\s+(\d{4})\s+(-?[\d.]+)/);
            if (r) {
              const acc = Number(r[1]);
              if (acc >= p.account_from && acc <= p.account_to) {
                accounts[r[1]] = { name: names[r[1]] || "", amount: Math.round(-Number(r[2]) * 100) / 100 };
              }
            }
          }
          for (const a of Object.keys(accounts)) if (!accounts[a].name && names[a]) accounts[a].name = names[a];
          const sum = (lo: number, hi: number) => Math.round(Object.entries(accounts).filter(([a]) => +a >= lo && +a <= hi).reduce((s, [, v]) => s + v.amount, 0));
          const net = sum(3000, 3799), other = sum(3800, 3999);
          rows.push({ year: fyLabel(fy), from: fy.FromDate, to: fy.ToDate, net_sales: net, other_income: other, total: net + other, accounts });
        }

        const output = { currency: "SEK", sign: "revenue positive, excl. VAT", years: rows };
        let text: string;
        if (p.response_format === ResponseFormat.JSON) text = JSON.stringify(output, null, 2);
        else {
          const lines = ["# Booked revenue per financial year (ledger, SEK excl. VAT)", "", "| Year | Net sales 3000-3799 | Other 3800-3999 | Total |", "|---|---|---|---|"];
          for (const r of rows) lines.push(`| ${r.year} | ${formatMoney(r.net_sales)} | ${formatMoney(r.other_income)} | ${formatMoney(r.total)} |`);
          const last = rows[rows.length - 1];
          if (last) {
            lines.push("", `## Accounts ${last.year}`, "", "| Account | Name | Amount |", "|---|---|---|");
            for (const [a, v] of Object.entries(last.accounts).sort()) if (v.amount) lines.push(`| ${a} | ${v.name} | ${formatMoney(v.amount)} |`);
          }
          text = lines.join("\n");
        }
        return buildToolResponse(text, output);
      } catch (e) { return buildErrorResponse(e); }
    }
  );

  server.registerTool(
    "fortnox_currency_audit",
    {
      title: "Invoice Currency Audit",
      description: `Go through all customer invoices and report, per financial year and currency: number of invoices, amount in the invoice currency, SEK at the Riksbank monthly average, and SEK at the invoice's own rate.
Also lists anomalies: SEK invoices with a rate other than 1, foreign-currency invoices without a rate, and invoices whose own rate deviates from the monthly average.
Invoice totals include VAT where VAT was charged; compare with fortnox_revenue_by_year for booked net sales.`,
      inputSchema: AuditSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (p: z.infer<typeof AuditSchema>) => {
      try {
        const years = await getFinancialYears();
        const from = p.from_date || years[0]?.FromDate || "2000-01-01";
        const to = p.to_date || new Date().toISOString().slice(0, 10);
        const list = await fetchAllPages<Record<string, unknown>, { Invoices: Record<string, unknown>[]; MetaInformation?: { "@TotalResources": number } }>(
          "/3/invoices", { fromdate: from, todate: to }, (r) => r.Invoices || [], (r) => r.MetaInformation?.["@TotalResources"] || 0
        );

        type Bucket = { count: number; original: number; sek_monthly: number; sek_document: number };
        const byYear: Record<string, { total_sek_monthly: number; total_sek_document: number; invoices: number; cancelled: number; currencies: Record<string, Bucket> }> = {};
        const anomalies: Array<Record<string, unknown>> = [];
        const num = (v: unknown) => { const n = Number(String(v ?? "").replace(",", ".")); return Number.isFinite(n) ? n : 0; };

        for (const inv of list.items) {
          const date = inv.InvoiceDate as string | undefined;
          const fy = fyFor(date, years);
          const label = fy ? fyLabel(fy) : (date || "unknown").slice(0, 4);
          const y = (byYear[label] ||= { total_sek_monthly: 0, total_sek_document: 0, invoices: 0, cancelled: 0, currencies: {} });
          if (inv.Cancelled) { y.cancelled++; continue; }
          const cur = String(inv.OriginalCurrency || inv.Currency || "SEK").toUpperCase();
          const original = num(inv.OriginalTotal ?? inv.Total);
          const docRate = (num(inv.CurrencyRate) || 0) / (num(inv.CurrencyUnit) || 1);
          const monthly = cur === "SEK" ? 1 : (num(inv.ExchangeRateSource === "riksbank_monthly_average" ? inv.ExchangeRateToSek : 0) || (await monthlyRate(cur, date)) || 0);
          const sekMonthly = cur === "SEK" ? original : original * (monthly || docRate || 0);
          const sekDoc = cur === "SEK" ? original : original * (docRate || monthly || 0);

          const b = (y.currencies[cur] ||= { count: 0, original: 0, sek_monthly: 0, sek_document: 0 });
          b.count++; b.original += original; b.sek_monthly += sekMonthly; b.sek_document += sekDoc;
          y.invoices++; y.total_sek_monthly += sekMonthly; y.total_sek_document += sekDoc;

          const base = { document_number: inv.DocumentNumber, date, customer: inv.CustomerName, currency: cur, total: original, document_rate: docRate || null, monthly_rate: cur === "SEK" ? null : monthly || null };
          if (cur === "SEK" && docRate && Math.abs(docRate - 1) > 0.0001) anomalies.push({ ...base, issue: "SEK invoice with exchange rate other than 1" });
          else if (cur !== "SEK" && (!docRate || Math.abs(docRate - 1) < 0.0001)) anomalies.push({ ...base, issue: "Foreign currency invoice without a real exchange rate (rate missing or 1)" });
          else if (cur !== "SEK" && monthly && docRate && Math.abs(docRate / monthly - 1) * 100 > p.deviation_threshold_percent)
            anomalies.push({ ...base, issue: `Invoice rate deviates ${Math.round(Math.abs(docRate / monthly - 1) * 1000) / 10}% from Riksbank monthly average` });
        }

        const round = (n: number) => Math.round(n);
        const yearsOut = Object.entries(byYear).sort(([a], [b]) => a.localeCompare(b)).map(([year, v]) => ({
          year, invoices: v.invoices, cancelled: v.cancelled,
          total_sek_monthly: round(v.total_sek_monthly), total_sek_document_rate: round(v.total_sek_document),
          currencies: Object.fromEntries(Object.entries(v.currencies).map(([c, b]) => [c, { count: b.count, original: round(b.original), sek_monthly: round(b.sek_monthly), sek_document_rate: round(b.sek_document) }]))
        }));
        const output = {
          date_range: { from, to }, invoices_read: list.items.length, truncated: list.truncated,
          note: "Totals are invoice totals incl. VAT where charged, credit notes netted, cancelled excluded",
          years: yearsOut, anomaly_count: anomalies.length, anomalies: anomalies.slice(0, p.max_anomalies)
        };

        let text: string;
        if (p.response_format === ResponseFormat.JSON) text = JSON.stringify(output, null, 2);
        else {
          const lines = [`# Currency audit ${from} – ${to}`, "", `${list.items.length} invoices read. Totals incl. VAT where charged.`, "",
            "| Year | Invoices | Currency | Count | Original amount | SEK (monthly avg) | SEK (invoice rate) |", "|---|---|---|---|---|---|---|"];
          for (const y of yearsOut) {
            for (const [c, b] of Object.entries(y.currencies)) lines.push(`| ${y.year} | ${y.invoices} | ${c} | ${b.count} | ${b.original.toLocaleString("sv-SE")} ${c} | ${formatMoney(b.sek_monthly)} | ${formatMoney(b.sek_document_rate)} |`);
            lines.push(`| **${y.year}** | | **Total** | | | **${formatMoney(y.total_sek_monthly)}** | **${formatMoney(y.total_sek_document_rate)}** |`);
          }
          lines.push("", `## Anomalies (${anomalies.length})`);
          if (!anomalies.length) lines.push("None found.");
          for (const a of anomalies.slice(0, p.max_anomalies)) lines.push(`- #${a.document_number} ${a.date} ${a.customer}: ${a.total} ${a.currency}, invoice rate ${a.document_rate ?? "-"}, monthly ${a.monthly_rate ?? "-"} – ${a.issue}`);
          text = lines.join("\n");
        }
        return buildToolResponse(text, output);
      } catch (e) { return buildErrorResponse(e); }
    }
  );
}
