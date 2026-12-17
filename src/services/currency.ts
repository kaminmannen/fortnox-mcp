import axios from "axios";
import { getStateStoreFromEnv, IStateStore } from "../auth/storage/stateStore.js";

/**
 * Monthly average exchange rates (SEK per 1 unit of foreign currency) from
 * Sveriges Riksbank (SWEA API, series SEK{CCY}PMI). Used to convert foreign
 * currency documents to SEK with a rate that follows the document's month.
 *
 * - Completed months: Riksbank's published monthly average.
 * - The current month (no average published yet): average of the daily
 *   observations so far.
 * - Cached in the shared state store (Redis) for 12 h and per instance.
 */

const RIKSBANK = "https://api.riksbank.se/swea/v1";
const CACHE_TTL_SECONDS = 12 * 3600;
const FIRST_DATE = "2010-01-01";

type MonthlyRates = Record<string, number>; // "YYYY-MM" -> SEK per unit

const memory = new Map<string, { at: number; rates: MonthlyRates }>();
let store: IStateStore | null | undefined;

function getStore(): IStateStore | null {
  if (store === undefined) {
    try { store = getStateStoreFromEnv(); } catch { store = null; }
  }
  return store;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

async function fetchMonthlyFromRiksbank(currency: string): Promise<MonthlyRates> {
  const series = `SEK${currency.toUpperCase()}PMI`;
  const rates: MonthlyRates = {};

  const agg = await axios.get<Array<{ year: number; seqNr: number; average: number }>>(
    `${RIKSBANK}/ObservationAggregates/${series}/M/${FIRST_DATE}/${today()}`,
    { timeout: 15000 }
  );
  for (const row of agg.data || []) {
    if (row && typeof row.average === "number") {
      rates[`${row.year}-${String(row.seqNr).padStart(2, "0")}`] = row.average;
    }
  }

  // Current month has no published average yet: average the daily rates so far
  const now = new Date();
  const curKey = now.toISOString().slice(0, 7);
  if (!rates[curKey]) {
    try {
      const obs = await axios.get<Array<{ date: string; value: number }>>(
        `${RIKSBANK}/Observations/${series}/${curKey}-01/${today()}`,
        { timeout: 15000 }
      );
      const values = (obs.data || []).map((o) => o.value).filter((v) => typeof v === "number");
      if (values.length) rates[curKey] = values.reduce((a, b) => a + b, 0) / values.length;
    } catch {
      /* fall back to the document's own rate for this month */
    }
  }
  return rates;
}

export async function getMonthlyRates(currency: string): Promise<MonthlyRates | null> {
  const ccy = currency.toUpperCase();
  if (ccy === "SEK") return null;

  const mem = memory.get(ccy);
  if (mem && Date.now() - mem.at < CACHE_TTL_SECONDS * 1000) return mem.rates;

  const s = getStore();
  const key = `fx:monthly:${ccy}`;
  if (s) {
    try {
      const cached = await s.get<MonthlyRates>(key);
      if (cached && Object.keys(cached).length) {
        memory.set(ccy, { at: Date.now(), rates: cached });
        return cached;
      }
    } catch { /* ignore */ }
  }

  try {
    const rates = await fetchMonthlyFromRiksbank(ccy);
    if (Object.keys(rates).length) {
      memory.set(ccy, { at: Date.now(), rates });
      if (s) s.set(key, rates, CACHE_TTL_SECONDS).catch(() => undefined);
      return rates;
    }
  } catch (error) {
    console.error(`[FX] Could not fetch Riksbank rates for ${ccy}:`, error instanceof Error ? error.message : error);
  }
  return null;
}

/** SEK per unit for the given currency and date (YYYY-MM-DD), or null if unknown. */
export async function monthlyRate(currency: string, date: string | undefined): Promise<number | null> {
  if (!date) return null;
  const rates = await getMonthlyRates(currency);
  if (!rates) return null;
  const month = date.slice(0, 7);
  if (rates[month]) return rates[month];
  // Nearest earlier month as a last resort (e.g. a gap in the series)
  const earlier = Object.keys(rates).filter((m) => m < month).sort();
  return earlier.length ? rates[earlier[earlier.length - 1]] : null;
}

function num(v: unknown): number {
  const n = Number(String(v ?? "").replace(",", "."));
  return Number.isFinite(n) ? n : 0;
}

const DATE_FIELDS = ["InvoiceDate", "OrderDate", "OfferDate", "TransactionDate"];
const AMOUNT_FIELDS = ["Total", "Balance", "TotalVAT", "Net"];

/**
 * Convert a list of Fortnox documents in foreign currencies to SEK using the
 * Riksbank monthly average for each document's month. Falls back to the
 * document's own CurrencyRate. Original values are kept (OriginalTotal etc.).
 */
export async function normalizeItemsToSek<T>(items: T[]): Promise<T[]> {
  const out: T[] = [];
  for (const item of items) {
    const rec = item as unknown as Record<string, unknown>;
    const currency = rec && typeof rec === "object" ? (rec.Currency as string | undefined) : undefined;
    if (!currency || currency.toUpperCase() === "SEK") { out.push(item); continue; }

    const date = DATE_FIELDS.map((f) => rec[f] as string | undefined).find(Boolean);
    let factor = await monthlyRate(currency, date);
    let source = "riksbank_monthly_average";
    if (!factor) {
      const rate = num(rec.CurrencyRate);
      const unit = num(rec.CurrencyUnit) || 1;
      if (rate > 0) { factor = rate / unit; source = "document_rate"; }
    }
    if (!factor) { out.push(item); continue; }

    const conv: Record<string, unknown> = {
      ...rec,
      OriginalCurrency: currency,
      Currency: "SEK",
      ExchangeRateToSek: Math.round(factor * 100000) / 100000,
      ExchangeRateSource: source
    };
    for (const f of AMOUNT_FIELDS) {
      if (typeof rec[f] === "number") {
        conv[`Original${f}`] = rec[f];
        conv[f] = Math.round((rec[f] as number) * factor * 100) / 100;
      }
    }
    out.push(conv as unknown as T);
  }
  return out;
}
