import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { fortnoxRequest, fetchAllPages } from "../services/api.js";
import { ResponseFormat } from "../constants.js";
import { buildToolResponse, buildErrorResponse, formatMoney } from "../services/formatters.js";
import { periodToDateRange, getPeriodDescription } from "../services/dateHelpers.js";
import { DatePeriodEnum } from "../schemas/invoices.js";
import { getCurrentUserId } from "../auth/context.js";
import { getStateStoreFromEnv, IStateStore } from "../auth/storage/stateStore.js";
import { monthlyRate } from "../services/currency.js";

/**
 * Article sales statistics.
 *
 * Fortnox has no sales-statistics endpoint, so this reads the rows of every
 * invoice in the period and aggregates them per article. Booked invoices are
 * cached in the shared state store so repeated questions are fast.
 */

const TIME_BUDGET_MS = 170_000; // stay well inside the serverless function limit
const CACHE_TTL_SECONDS = 60 * 24 * 3600; // 60 days

const ArticleSalesSchema = z.object({
  from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
    .describe("Start date (YYYY-MM-DD). Default: 12 months back from today."),
  to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
    .describe("End date (YYYY-MM-DD). Default: today."),
  period: DatePeriodEnum.optional()
    .describe("Convenience period. Overrides from_date/to_date."),
  top_n: z.number().int().min(1).max(100).default(10)
    .describe("Number of articles in each top list (default 10)"),
  customer_number: z.string().max(50).optional()
    .describe("Only include invoices to this customer"),
  exclude_customer_numbers: z.array(z.string().max(50)).max(20).optional()
    .describe("Customer numbers to leave out, e.g. internal group companies"),
  include_rows_without_article: z.boolean().default(false)
    .describe("Also list free-text rows that have no article number (grouped by description)"),
  response_format: z.nativeEnum(ResponseFormat).default(ResponseFormat.MARKDOWN)
    .describe("Output format: 'markdown' or 'json'")
}).strict();

type ArticleSalesInput = z.infer<typeof ArticleSalesSchema>;

interface InvoiceListItem {
  DocumentNumber: string;
  CustomerNumber: string;
  InvoiceDate?: string;
  Cancelled?: boolean;
  Booked?: boolean;
}

interface InvoiceRow {
  ArticleNumber?: string;
  Description?: string;
  DeliveredQuantity?: number | string;
  Unit?: string;
  Total?: number;
  VAT?: number;
}

interface InvoiceDetail {
  DocumentNumber: string;
  InvoiceDate?: string;
  CustomerNumber: string;
  Cancelled?: boolean;
  Booked?: boolean;
  Credit?: boolean | string;
  Currency?: string;
  CurrencyRate?: number | string;
  CurrencyUnit?: number | string;
  VATIncluded?: boolean;
  OurReference?: string;
  Total?: number | string;
  TotalVAT?: number | string;
  InvoiceRows?: InvoiceRow[];
}

/** The slim form we cache (amounts in the invoice currency, excl. VAT) */
export interface CachedInvoice {
  c: string; // customer number
  o?: string; // our reference
  t?: number; // invoice total excl. VAT (invoice currency)
  x: boolean; // cancelled
  cur: string; // currency
  dt: string; // invoice date
  dr: number; // document rate to SEK (fallback)
  r: Array<{ a: string; d: string; q: number; u: string; s: number }>;
}

function num(v: number | string | undefined): number {
  if (v === undefined || v === null || v === "") return 0;
  const n = typeof v === "number" ? v : parseFloat(String(v).replace(",", "."));
  return Number.isFinite(n) ? n : 0;
}

function slim(inv: InvoiceDetail): CachedInvoice {
  const rate = num(inv.CurrencyRate) || 1;
  const unit = num(inv.CurrencyUnit) || 1;
  return {
    c: inv.CustomerNumber,
    o: (inv.OurReference || "").trim(),
    t: Math.round((num(inv.Total) - num(inv.TotalVAT)) * 100) / 100,
    x: !!inv.Cancelled,
    cur: (inv.Currency || "SEK").toUpperCase(),
    dt: inv.InvoiceDate || "",
    dr: inv.Currency && inv.Currency !== "SEK" ? rate / unit : 1,
    r: (inv.InvoiceRows || [])
      .filter((row) => num(row.DeliveredQuantity) !== 0 || num(row.Total) !== 0)
      .map((row) => {
        let total = num(row.Total);
        if (inv.VATIncluded && row.VAT) total = total / (1 + num(row.VAT) / 100);
        return {
          a: (row.ArticleNumber || "").trim(),
          d: (row.Description || "").trim(),
          q: num(row.DeliveredQuantity),
          u: row.Unit || "",
          s: Math.round(total * 100) / 100
        };
      })
  };
}

function defaultRange(): { from: string; to: string } {
  const to = new Date();
  const from = new Date(to);
  from.setFullYear(from.getFullYear() - 1);
  from.setDate(from.getDate() + 1);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return { from: iso(from), to: iso(to) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function getInvoiceRows(
  docNo: string,
  cacheKey: string | null,
  store: IStateStore | null,
  needHeader = false
): Promise<{ inv: CachedInvoice; fromCache: boolean }> {
  if (store && cacheKey) {
    try {
      const hit = await store.get<CachedInvoice>(cacheKey);
      // Older cache entries lack header fields (our reference, total)
      if (hit && (!needHeader || hit.o !== undefined)) return { inv: hit, fromCache: true };
    } catch {
      /* cache is best-effort */
    }
  }

  let lastError: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const res = await fortnoxRequest<{ Invoice: InvoiceDetail }>(
        `/3/invoices/${encodeURIComponent(docNo)}`
      );
      const inv = slim(res.Invoice);
      // Only cache invoices that can no longer change
      if (store && cacheKey && (res.Invoice.Booked || res.Invoice.Cancelled)) {
        store.set(cacheKey, inv, CACHE_TTL_SECONDS).catch(() => undefined);
      }
      return { inv, fromCache: false };
    } catch (error) {
      lastError = error;
      const msg = error instanceof Error ? error.message : String(error);
      if (!/rate limit|429/i.test(msg)) throw error;
      await sleep(3000 + 1000 * attempt);
    }
  }
  throw lastError;
}

export function registerArticleSalesTools(server: McpServer): void {
  server.registerTool(
    "fortnox_article_sales",
    {
      title: "Article Sales Statistics",
      description: `Top-selling articles by quantity and by amount, aggregated from invoice rows.

Reads every invoice in the period (amounts in SEK excluding VAT, foreign currency converted with the Riksbank monthly average rate for the invoice month, credit notes subtracted, cancelled invoices skipped).
Default period: the last 12 months. The first run for a period can take 1-3 minutes; booked invoices are cached afterwards.
Use exclude_customer_numbers to leave out internal group invoicing.`,
      inputSchema: ArticleSalesSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (params: ArticleSalesInput) => {
      try {
        const started = Date.now();
        let from: string, to: string;
        if (params.period) {
          const r = periodToDateRange(params.period);
          from = r.from_date;
          to = r.to_date;
        } else {
          const d = defaultRange();
          from = params.from_date || d.from;
          to = params.to_date || d.to;
        }

        const query: Record<string, string | number | boolean | undefined> = { fromdate: from, todate: to };
        if (params.customer_number) query.customernumber = params.customer_number;

        const list = await fetchAllPages<InvoiceListItem, { Invoices: InvoiceListItem[]; MetaInformation?: { "@TotalResources": number } }>(
          "/3/invoices",
          query,
          (r) => r.Invoices || [],
          (r) => r.MetaInformation?.["@TotalResources"] || 0
        );

        const excluded = new Set(params.exclude_customer_numbers || []);
        const invoices = list.items.filter((i) => !i.Cancelled && !excluded.has(i.CustomerNumber));

        const userId = getCurrentUserId();
        let store: IStateStore | null = null;
        try { store = getStateStoreFromEnv(); } catch { store = null; }

        const agg = new Map<string, { article: string; description: string; unit: string; quantity: number; amount: number; invoices: number }>();
        let processed = 0, cacheHits = 0, rowsWithoutArticle = 0, amountWithoutArticle = 0, foreignInvoices = 0;
        let truncated = false;

        for (const item of invoices) {
          if (Date.now() - started > TIME_BUDGET_MS) { truncated = true; break; }
          const key = userId ? `inv2:${userId.split(":")[0]}:${item.DocumentNumber}` : null;
          const { inv, fromCache } = await getInvoiceRows(item.DocumentNumber, key, store);
          if (fromCache) cacheHits++;
          processed++;
          if (inv.x) continue;
          let fx = 1;
          if (inv.cur !== "SEK") {
            fx = (await monthlyRate(inv.cur, inv.dt)) || inv.dr || 1;
            foreignInvoices++;
          }
          const seen = new Set<string>();
          for (const row of inv.r) {
            let k = row.a;
            if (!k) {
              rowsWithoutArticle++;
              amountWithoutArticle += row.s * fx;
              if (!params.include_rows_without_article || !row.d) continue;
              k = `(fritext) ${row.d.slice(0, 60)}`;
            }
            const cur = agg.get(k) || { article: row.a || "", description: row.d, unit: row.u, quantity: 0, amount: 0, invoices: 0 };
            cur.quantity += row.q;
            cur.amount += row.s * fx;
            if (!cur.description && row.d) cur.description = row.d;
            if (!cur.unit && row.u) cur.unit = row.u;
            if (!seen.has(k)) { cur.invoices++; seen.add(k); }
            agg.set(k, cur);
          }
        }

        const all = [...agg.entries()].map(([key, v]) => ({ key, ...v, amount: Math.round(v.amount) }));
        const byAmount = [...all].sort((a, b) => b.amount - a.amount).slice(0, params.top_n);
        const byQuantity = [...all].sort((a, b) => b.quantity - a.quantity).slice(0, params.top_n);
        const totalAmount = Math.round(all.reduce((s, a) => s + a.amount, 0));

        const output = {
          date_range: { from, to },
          period_description: params.period ? getPeriodDescription(params.period) : undefined,
          invoices_in_period: list.items.length,
          invoices_analyzed: processed,
          invoices_excluded: list.items.length - invoices.length,
          cache_hits: cacheHits,
          foreign_currency_invoices: foreignInvoices,
          exchange_rates: "Foreign currency converted to SEK with the Riksbank monthly average for each invoice month",
          truncated,
          truncation_reason: truncated
            ? `Time budget reached after ${processed} of ${invoices.length} invoices. Run again to continue: already-read invoices are cached.`
            : undefined,
          article_count: all.length,
          total_amount_sek_excl_vat: totalAmount,
          rows_without_article: rowsWithoutArticle,
          amount_without_article_sek: Math.round(amountWithoutArticle),
          top_by_amount: byAmount,
          top_by_quantity: byQuantity,
          seconds: Math.round((Date.now() - started) / 1000)
        };

        let text: string;
        if (params.response_format === ResponseFormat.JSON) {
          text = JSON.stringify(output, null, 2);
        } else {
          const lines: string[] = [
            `# Article sales ${from} – ${to}`,
            "",
            `${processed} invoices analysed (${cacheHits} from cache), ${all.length} articles, ${formatMoney(totalAmount)} excl. VAT on article rows.`
          ];
          if (output.invoices_excluded) lines.push(`${output.invoices_excluded} invoices excluded (cancelled or excluded customers).`);
          if (rowsWithoutArticle) lines.push(`${rowsWithoutArticle} rows without article number (${formatMoney(Math.round(amountWithoutArticle))}) not included.`);
          if (truncated) lines.push("", `**Partial result:** ${output.truncation_reason}`);
          const table = (title: string, rows: typeof byAmount) => {
            lines.push("", `## ${title}`, "", "| # | Article | Description | Qty | Amount (SEK) | Invoices |", "|---|---|---|---|---|---|");
            rows.forEach((r, i) => lines.push(`| ${i + 1} | ${r.article || "-"} | ${(r.description || "-").replace(/\|/g, "/")} | ${Math.round(r.quantity * 100) / 100} ${r.unit} | ${formatMoney(r.amount)} | ${r.invoices} |`));
          };
          table("Top by amount", byAmount);
          table("Top by quantity", byQuantity);
          text = lines.join("\n");
        }
        return buildToolResponse(text, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );
}
