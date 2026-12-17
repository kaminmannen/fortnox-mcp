import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { fortnoxRequest, fetchAllPages } from "../services/api.js";
import { ResponseFormat } from "../constants.js";
import { buildToolResponse, buildErrorResponse } from "../services/formatters.js";
import { getStateStoreFromEnv } from "../auth/storage/stateStore.js";

/**
 * Compare article registers between two Fortnox companies connected to this
 * server. Step 1 (in company A): fortnox_snapshot_articles saves A's register
 * under a name. Step 2 (in company B): fortnox_compare_articles compares B's
 * register with that snapshot.
 */

interface ArticleItem { ArticleNumber: string; Description?: string; Unit?: string; SalesPrice?: number | string; Active?: boolean }
interface Snap { company: string; taken_at: string; articles: Array<{ n: string; d: string; u: string; a: boolean }> }

const SNAPSHOT_TTL = 7 * 24 * 3600;
const key = (name: string) => `snapshot:articles:${name.toLowerCase().replace(/[^a-z0-9_-]/g, "")}`;
const norm = (n: string) => n.trim().toUpperCase();

async function allArticles(): Promise<ArticleItem[]> {
  const r = await fetchAllPages<ArticleItem, { Articles: ArticleItem[]; MetaInformation?: { "@TotalResources": number } }>(
    "/3/articles", {}, (x) => x.Articles || [], (x) => x.MetaInformation?.["@TotalResources"] || 0
  );
  return r.items;
}

async function companyName(): Promise<string> {
  try {
    const c = await fortnoxRequest<{ CompanyInformation: { CompanyName?: string } }>("/3/companyinformation");
    return c.CompanyInformation?.CompanyName || "";
  } catch { return ""; }
}

export function registerArticleCompareTools(server: McpServer): void {
  server.registerTool(
    "fortnox_snapshot_articles",
    {
      title: "Snapshot Article Register",
      description: `Save this company's full article register (number, description, unit, active) under a name, so another connected company can compare against it with fortnox_compare_articles. Kept for 7 days.`,
      inputSchema: z.object({
        name: z.string().min(1).max(40).describe("Snapshot name, e.g. 'fuktkontroll'")
      }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (p: { name: string }) => {
      try {
        const [items, company] = await Promise.all([allArticles(), companyName()]);
        const snap: Snap = {
          company,
          taken_at: new Date().toISOString(),
          articles: items.map((a) => ({ n: a.ArticleNumber, d: (a.Description || "").trim(), u: a.Unit || "", a: a.Active !== false }))
        };
        await getStateStoreFromEnv().set(key(p.name), snap, SNAPSHOT_TTL);
        const output = { snapshot: p.name, company, articles: snap.articles.length, active: snap.articles.filter((a) => a.a).length };
        return buildToolResponse(`Saved ${output.articles} articles (${output.active} active) from ${company || "this company"} as snapshot '${p.name}'.`, output);
      } catch (e) { return buildErrorResponse(e); }
    }
  );

  server.registerTool(
    "fortnox_compare_articles",
    {
      title: "Compare Article Registers",
      description: `Compare this company's article register with a snapshot saved from another company (fortnox_snapshot_articles).
Returns articles that exist here but not in the snapshot, articles in the snapshot but not here, and (optionally) articles whose descriptions differ. Matching is on article number.`,
      inputSchema: z.object({
        snapshot_name: z.string().min(1).max(40).describe("Name used when the snapshot was saved"),
        only_active: z.boolean().default(false).describe("Only consider active articles on both sides"),
        include_description_differences: z.boolean().default(false),
        max_rows: z.number().int().min(1).max(1000).default(500),
        response_format: z.nativeEnum(ResponseFormat).default(ResponseFormat.MARKDOWN)
      }).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (p: { snapshot_name: string; only_active: boolean; include_description_differences: boolean; max_rows: number; response_format: ResponseFormat }) => {
      try {
        const snap = await getStateStoreFromEnv().get<Snap>(key(p.snapshot_name));
        if (!snap) throw new Error(`No snapshot named '${p.snapshot_name}'. Run fortnox_snapshot_articles in the other company first.`);
        const [items, company] = await Promise.all([allArticles(), companyName()]);
        const here = items.filter((a) => !p.only_active || a.Active !== false);
        const there = snap.articles.filter((a) => !p.only_active || a.a);
        const thereMap = new Map(there.map((a) => [norm(a.n), a]));
        const hereMap = new Map(here.map((a) => [norm(a.ArticleNumber), a]));

        const onlyHere = here.filter((a) => !thereMap.has(norm(a.ArticleNumber)))
          .map((a) => ({ article_number: a.ArticleNumber, description: (a.Description || "").trim(), unit: a.Unit || "", sales_price: a.SalesPrice ?? null, active: a.Active !== false }))
          .sort((x, y) => x.article_number.localeCompare(y.article_number, "sv", { numeric: true }));
        const onlyThere = there.filter((a) => !hereMap.has(norm(a.n)))
          .map((a) => ({ article_number: a.n, description: a.d, unit: a.u, active: a.a }))
          .sort((x, y) => x.article_number.localeCompare(y.article_number, "sv", { numeric: true }));
        const differ = p.include_description_differences
          ? here.filter((a) => thereMap.has(norm(a.ArticleNumber)))
              .map((a) => ({ article_number: a.ArticleNumber, here: (a.Description || "").trim(), there: thereMap.get(norm(a.ArticleNumber))!.d }))
              .filter((x) => x.here.toLowerCase() !== x.there.toLowerCase())
          : [];

        const hereName = company || "this company", thereName = snap.company || p.snapshot_name;
        const output = {
          this_company: hereName, snapshot_company: thereName, snapshot_taken_at: snap.taken_at,
          articles_here: here.length, articles_in_snapshot: there.length, in_both: here.length - onlyHere.length,
          only_here_count: onlyHere.length, only_in_snapshot_count: onlyThere.length,
          only_here: onlyHere.slice(0, p.max_rows), only_in_snapshot: onlyThere.slice(0, p.max_rows),
          description_differences: differ.slice(0, p.max_rows)
        };
        let text: string;
        if (p.response_format === ResponseFormat.JSON) text = JSON.stringify(output, null, 2);
        else {
          const L = [`# Articles: ${hereName} vs ${thereName}`, "",
            `${here.length} articles here, ${there.length} in snapshot (${snap.taken_at.slice(0, 16)}), ${output.in_both} in both.`, "",
            `## Only in ${hereName} (${onlyHere.length})`, "", "| Article | Description | Unit | Active |", "|---|---|---|---|"];
          for (const a of onlyHere.slice(0, p.max_rows)) L.push(`| ${a.article_number} | ${a.description.replace(/\|/g, "/")} | ${a.unit} | ${a.active ? "yes" : "no"} |`);
          L.push("", `## Only in ${thereName} (${onlyThere.length})`, "", "| Article | Description | Unit | Active |", "|---|---|---|---|");
          for (const a of onlyThere.slice(0, p.max_rows)) L.push(`| ${a.article_number} | ${a.description.replace(/\|/g, "/")} | ${a.unit} | ${a.active ? "yes" : "no"} |`);
          if (p.include_description_differences) {
            L.push("", `## Same number, different description (${differ.length})`, "", "| Article | Here | Snapshot |", "|---|---|---|");
            for (const d of differ.slice(0, p.max_rows)) L.push(`| ${d.article_number} | ${d.here.replace(/\|/g, "/")} | ${d.there.replace(/\|/g, "/")} |`);
          }
          text = L.join("\n");
        }
        return buildToolResponse(text, output);
      } catch (e) { return buildErrorResponse(e); }
    }
  );
}
