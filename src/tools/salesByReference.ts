import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { fetchAllPages } from "../services/api.js";
import { ResponseFormat } from "../constants.js";
import { buildToolResponse, buildErrorResponse, formatMoney } from "../services/formatters.js";
import { getCurrentUserId } from "../auth/context.js";
import { getStateStoreFromEnv, IStateStore } from "../auth/storage/stateStore.js";
import { monthlyRate } from "../services/currency.js";
import { getInvoiceRows } from "./articleSales.js";

/**
 * Invoiced amount grouped by "Vår referens" (OurReference), optionally split
 * per calendar or financial year. Reads invoice details (cached when booked).
 */

const TIME_BUDGET_MS = 170_000;

const Schema = z.object({
  from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Start date (YYYY-MM-DD). Default: 2000-01-01 (all invoices)"),
  to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("End date (YYYY-MM-DD). Default: today"),
  split_by: z.enum(["none", "calendar_year", "financial_year"]).default("financial_year")
    .describe("Split each reference's total per calendar year or financial year"),
  financial_year_start_month: z.number().int().min(1).max(12).default(5)
    .describe("First month of the financial year (default 5 = May)"),
  exclude_customer_numbers: z.array(z.string().max(50)).max(30).optional()
    .describe("Customer numbers to leave out, e.g. internal group companies"),
  response_format: z.nativeEnum(ResponseFormat).default(ResponseFormat.MARKDOWN)
}).strict();
type Input = z.infer<typeof Schema>;

interface ListItem { DocumentNumber: string; CustomerNumber: string; InvoiceDate?: string; Cancelled?: boolean }

function periodLabel(date: string, split: Input["split_by"], startMonth: number): string {
  if (split === "none" || !date) return "all";
  const y = parseInt(date.slice(0, 4), 10), m = parseInt(date.slice(5, 7), 10);
  if (split === "calendar_year") return String(y);
  if (startMonth === 1) return String(y);
  const fy = m >= startMonth ? y : y - 1;
  return `${fy}/${String((fy + 1) % 100).padStart(2, "0")}`;
}

export function registerSalesByReferenceTools(server: McpServer): void {
  server.registerTool(
    "fortnox_sales_by_reference",
    {
      title: "Sales by Our Reference",
      description: `Invoiced amount (SEK excl. VAT) grouped by the invoice's "Vår referens" (OurReference), optionally split per calendar or financial year.
Reads every invoice in the period; booked invoices are cached, so the first run over many years may stop at the time budget — just run it again with the same arguments to continue. Foreign currency is converted with the Riksbank monthly average for the invoice month. Credit notes reduce the total, cancelled invoices are skipped.`,
      inputSchema: Schema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (p: Input) => {
      try {
        const started = Date.now();
        const from = p.from_date || "2000-01-01";
        const to = p.to_date || new Date().toISOString().slice(0, 10);
        const list = await fetchAllPages<ListItem, { Invoices: ListItem[]; MetaInformation?: { "@TotalResources": number } }>(
          "/3/invoices", { fromdate: from, todate: to }, (r) => r.Invoices || [], (r) => r.MetaInformation?.["@TotalResources"] || 0
        );
        const excluded = new Set(p.exclude_customer_numbers || []);
        const invoices = list.items.filter((i) => !i.Cancelled && !excluded.has(i.CustomerNumber));

        const userId = getCurrentUserId();
        let store: IStateStore | null = null;
        try { store = getStateStoreFromEnv(); } catch { store = null; }

        const agg = new Map<string, { reference: string; total: number; invoices: number; by_period: Record<string, number> }>();
        const periods = new Set<string>();
        let processed = 0, cacheHits = 0, truncated = false;

        // Read invoices with a small worker pool: cache reads run in parallel,
        // Fortnox calls are throttled by the shared rate limiter (25 req / 5 s).
        const add = async (item: ListItem) => {
          const key = userId ? `inv2:${userId.split(":")[0]}:${item.DocumentNumber}` : null;
          const { inv, fromCache } = await getInvoiceRows(item.DocumentNumber, key, store, true);
          if (fromCache) cacheHits++;
          processed++;
          if (inv.x) return;
          const fx = inv.cur !== "SEK" ? ((await monthlyRate(inv.cur, inv.dt)) || inv.dr || 1) : 1;
          const amount = (inv.t ?? inv.r.reduce((s, r) => s + r.s, 0)) * fx;
          const ref = inv.o || "(ingen referens)";
          const per = periodLabel(inv.dt || item.InvoiceDate || "", p.split_by, p.financial_year_start_month);
          periods.add(per);
          const cur = agg.get(ref.toLowerCase()) || { reference: ref, total: 0, invoices: 0, by_period: {} };
          cur.total += amount;
          cur.invoices++;
          cur.by_period[per] = (cur.by_period[per] || 0) + amount;
          agg.set(ref.toLowerCase(), cur);
        };
        let next = 0;
        const worker = async () => {
          while (next < invoices.length) {
            if (Date.now() - started > TIME_BUDGET_MS) { truncated = true; return; }
            await add(invoices[next++]);
          }
        };
        await Promise.all(Array.from({ length: 6 }, worker));

        const periodList = [...periods].sort();
        const refs = [...agg.values()]
          .map((r) => ({ ...r, total: Math.round(r.total), by_period: Object.fromEntries(periodList.map((k) => [k, Math.round(r.by_period[k] || 0)])) }))
          .sort((a, b) => b.total - a.total);
        const grand = refs.reduce((s, r) => s + r.total, 0);

        const output = {
          date_range: { from, to }, split_by: p.split_by,
          invoices_in_period: list.items.length, invoices_analyzed: processed, invoices_to_analyze: invoices.length,
          cache_hits: cacheHits, truncated,
          note: truncated ? `Time budget reached after ${processed} of ${invoices.length} invoices. Run again with the same arguments to continue (read invoices are cached).` : undefined,
          total_sek_excl_vat: grand, periods: periodList, references: refs
        };

        let text: string;
        if (p.response_format === ResponseFormat.JSON) text = JSON.stringify(output, null, 2);
        else {
          const L = [`# Fakturerat per Vår referens (${from} – ${to})`, "",
            `${processed} of ${invoices.length} invoices analysed (${cacheHits} from cache). Total ${formatMoney(grand)} excl. VAT.`, ""];
          if (truncated) L.push(`**Incomplete:** ${output.note}`, "");
          const cols = p.split_by === "none" ? [] : periodList;
          L.push(`| Vår referens | Invoices | Total | ${cols.join(" | ")}${cols.length ? " |" : ""}`);
          L.push(`|---|---:|---:|${cols.map(() => "---:|").join("")}`);
          for (const r of refs) L.push(`| ${r.reference.replace(/\|/g, "/")} | ${r.invoices} | ${formatMoney(r.total)} | ${cols.map((c) => formatMoney(r.by_period[c] || 0)).join(" | ")}${cols.length ? " |" : ""}`);
          text = L.join("\n");
        }
        return buildToolResponse(text, output);
      } catch (e) { return buildErrorResponse(e); }
    }
  );
}
