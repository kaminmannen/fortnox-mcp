import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { fortnoxRequest } from "../services/api.js";
import { ResponseFormat, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "../constants.js";
import { buildToolResponse, buildErrorResponse, formatMoney } from "../services/formatters.js";

/**
 * Article register tools (requires the Fortnox "article" scope; prices need "price").
 */

interface FortnoxArticle {
  ArticleNumber: string;
  Description?: string;
  Unit?: string;
  Active?: boolean;
  Expired?: boolean;
  Type?: string;
  SalesPrice?: number;
  PurchasePrice?: number;
  QuantityInStock?: number;
  ReservedQuantity?: number;
  DisposableQuantity?: number;
  StockGoods?: boolean;
  StockPlace?: string;
  StockWarning?: number;
  EAN?: string;
  Manufacturer?: string;
  ManufacturerArticleNumber?: string;
  SupplierNumber?: string;
  SupplierName?: string;
  Weight?: number;
  Width?: number;
  Height?: number;
  Depth?: number;
  Note?: string;
  VAT?: number;
  SalesAccount?: number;
  WebshopArticle?: boolean;
}

const fmt = z.nativeEnum(ResponseFormat).default(ResponseFormat.MARKDOWN)
  .describe("Output format: 'markdown' or 'json'");

const ListArticlesSchema = z.object({
  search: z.string().max(200).optional().describe("Search in article description"),
  article_number: z.string().max(50).optional().describe("Filter by article number (prefix match in Fortnox)"),
  supplier_number: z.string().max(50).optional().describe("Filter by supplier number"),
  manufacturer: z.string().max(100).optional().describe("Filter by manufacturer"),
  filter: z.enum(["active", "inactive"]).optional().describe("Only active or only inactive articles"),
  limit: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  page: z.number().int().min(1).default(1),
  response_format: fmt
}).strict();

const GetArticleSchema = z.object({
  article_number: z.string().min(1).max(50).describe("Article number"),
  response_format: fmt
}).strict();

const editableFields = {
  description: z.string().max(200).optional().describe("Article description / name"),
  unit: z.string().max(10).optional().describe("Unit code, e.g. 'st'"),
  active: z.boolean().optional().describe("Whether the article is active"),
  type: z.enum(["STOCK", "SERVICE"]).optional().describe("Article type"),
  purchase_price: z.number().min(0).optional().describe("Purchase price (SEK)"),
  stock_goods: z.boolean().optional().describe("Whether the article is a stock item"),
  stock_place: z.string().max(100).optional().describe("Stock place / shelf"),
  stock_warning: z.number().min(0).optional().describe("Stock warning level"),
  ean: z.string().max(30).optional().describe("EAN / barcode"),
  manufacturer: z.string().max(50).optional(),
  manufacturer_article_number: z.string().max(100).optional(),
  supplier_number: z.string().max(50).optional(),
  weight: z.number().min(0).optional().describe("Weight in grams"),
  width: z.number().min(0).optional().describe("Width in mm"),
  height: z.number().min(0).optional().describe("Height in mm"),
  depth: z.number().min(0).optional().describe("Depth in mm"),
  note: z.string().max(10000).optional().describe("Internal note"),
  vat: z.number().min(0).max(100).optional().describe("VAT percent"),
  webshop_article: z.boolean().optional()
};

const UpdateArticleSchema = z.object({
  article_number: z.string().min(1).max(50).describe("Article number to update"),
  ...editableFields,
  response_format: fmt
}).strict();

const CreateArticleSchema = z.object({
  article_number: z.string().max(50).optional().describe("Article number (auto-assigned if omitted)"),
  ...editableFields,
  description: z.string().min(1).max(200).describe("Article description / name (required)"),
  response_format: fmt
}).strict();

const UpdatePriceSchema = z.object({
  article_number: z.string().min(1).max(50),
  price: z.number().min(0).describe("New sales price excl. VAT"),
  price_list: z.string().max(20).default("A").describe("Price list code (default 'A')"),
  from_quantity: z.number().min(0).default(0).describe("Quantity break the price applies from (default 0)"),
  response_format: fmt
}).strict();

type Editable = { [K in keyof typeof editableFields]?: z.infer<(typeof editableFields)[K]> };

function toFortnox(p: Editable): Record<string, unknown> {
  const map: Record<string, string> = {
    description: "Description", unit: "Unit", active: "Active", type: "Type",
    purchase_price: "PurchasePrice", stock_goods: "StockGoods", stock_place: "StockPlace",
    stock_warning: "StockWarning", ean: "EAN", manufacturer: "Manufacturer",
    manufacturer_article_number: "ManufacturerArticleNumber", supplier_number: "SupplierNumber",
    weight: "Weight", width: "Width", height: "Height", depth: "Depth", note: "Note",
    vat: "VAT", webshop_article: "WebshopArticle"
  };
  const out: Record<string, unknown> = {};
  for (const [k, f] of Object.entries(map)) {
    const v = (p as Record<string, unknown>)[k];
    if (v !== undefined) out[f] = v;
  }
  return out;
}

function articleOutput(a: FortnoxArticle) {
  return {
    article_number: a.ArticleNumber,
    description: a.Description || null,
    unit: a.Unit || null,
    active: a.Active ?? null,
    type: a.Type || null,
    sales_price: a.SalesPrice ?? null,
    purchase_price: a.PurchasePrice ?? null,
    quantity_in_stock: a.QuantityInStock ?? null,
    reserved_quantity: a.ReservedQuantity ?? null,
    disposable_quantity: a.DisposableQuantity ?? null,
    stock_goods: a.StockGoods ?? null,
    stock_place: a.StockPlace || null,
    stock_warning: a.StockWarning ?? null,
    ean: a.EAN || null,
    manufacturer: a.Manufacturer || null,
    manufacturer_article_number: a.ManufacturerArticleNumber || null,
    supplier_number: a.SupplierNumber || null,
    supplier_name: a.SupplierName || null,
    weight: a.Weight ?? null,
    dimensions_mm: a.Width || a.Height || a.Depth ? { width: a.Width ?? null, height: a.Height ?? null, depth: a.Depth ?? null } : null,
    vat: a.VAT ?? null,
    note: a.Note || null
  };
}

function articleMarkdown(a: FortnoxArticle, heading = "Article"): string {
  const lines = [
    `# ${heading} ${a.ArticleNumber}`,
    "",
    `- **Description**: ${a.Description || "-"}`,
    `- **Active**: ${a.Active === false ? "No" : "Yes"} | **Type**: ${a.Type || "-"} | **Unit**: ${a.Unit || "-"}`,
    `- **Sales price**: ${a.SalesPrice !== undefined ? formatMoney(a.SalesPrice) : "-"} | **Purchase price**: ${a.PurchasePrice !== undefined ? formatMoney(a.PurchasePrice) : "-"}`
  ];
  if (a.StockGoods) {
    lines.push(`- **Stock**: ${a.QuantityInStock ?? 0} in stock, ${a.ReservedQuantity ?? 0} reserved, ${a.DisposableQuantity ?? 0} available | **Place**: ${a.StockPlace || "-"}`);
  }
  if (a.Manufacturer || a.ManufacturerArticleNumber) lines.push(`- **Manufacturer**: ${a.Manufacturer || "-"} ${a.ManufacturerArticleNumber || ""}`.trimEnd());
  if (a.SupplierNumber) lines.push(`- **Supplier**: ${a.SupplierName || ""} (${a.SupplierNumber})`);
  if (a.EAN) lines.push(`- **EAN**: ${a.EAN}`);
  if (a.Weight || a.Width || a.Height || a.Depth) lines.push(`- **Weight/size**: ${a.Weight ?? "-"} g, ${a.Width ?? "-"}×${a.Height ?? "-"}×${a.Depth ?? "-"} mm`);
  if (a.Note) lines.push("", "## Note", a.Note);
  return lines.join("\n");
}

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

export function registerArticleTools(server: McpServer): void {
  server.registerTool(
    "fortnox_list_articles",
    {
      title: "List Fortnox Articles",
      description: "Search and list articles in the article register (number, description, price, stock).",
      inputSchema: ListArticlesSchema,
      annotations: RO
    },
    async (p: z.infer<typeof ListArticlesSchema>) => {
      try {
        const q: Record<string, string | number | boolean | undefined> = { limit: p.limit, page: p.page };
        if (p.search) q.description = p.search;
        if (p.article_number) q.articlenumber = p.article_number;
        if (p.supplier_number) q.suppliernumber = p.supplier_number;
        if (p.manufacturer) q.manufacturer = p.manufacturer;
        if (p.filter) q.filter = p.filter;
        const r = await fortnoxRequest<{ Articles: FortnoxArticle[]; MetaInformation?: { "@TotalResources": number } }>("/3/articles", "GET", undefined, q);
        const items = r.Articles || [];
        const total = r.MetaInformation?.["@TotalResources"] ?? items.length;
        const output = {
          total, page: p.page, count: items.length,
          articles: items.map((a) => ({
            article_number: a.ArticleNumber, description: a.Description || null, unit: a.Unit || null,
            sales_price: a.SalesPrice ?? null, purchase_price: a.PurchasePrice ?? null,
            quantity_in_stock: a.QuantityInStock ?? null, disposable_quantity: a.DisposableQuantity ?? null,
            stock_place: a.StockPlace || null, active: a.Active ?? null
          }))
        };
        let text: string;
        if (p.response_format === ResponseFormat.JSON) text = JSON.stringify(output, null, 2);
        else {
          const lines = [`# Articles`, "", `Showing ${items.length} of ${total} (page ${p.page})`, "", "| Article | Description | Price | In stock | Available | Place |", "|---|---|---|---|---|---|"];
          for (const a of items) lines.push(`| ${a.ArticleNumber} | ${(a.Description || "-").replace(/\|/g, "/")} | ${a.SalesPrice !== undefined ? formatMoney(a.SalesPrice) : "-"} | ${a.QuantityInStock ?? "-"} | ${a.DisposableQuantity ?? "-"} | ${a.StockPlace || "-"} |`);
          text = lines.join("\n");
        }
        return buildToolResponse(text, output);
      } catch (e) { return buildErrorResponse(e); }
    }
  );

  server.registerTool(
    "fortnox_get_article",
    {
      title: "Get Fortnox Article",
      description: "Get full details for one article: prices, stock, supplier, manufacturer, dimensions, note.",
      inputSchema: GetArticleSchema,
      annotations: RO
    },
    async (p: z.infer<typeof GetArticleSchema>) => {
      try {
        const r = await fortnoxRequest<{ Article: FortnoxArticle }>(`/3/articles/${encodeURIComponent(p.article_number)}`);
        const output = articleOutput(r.Article);
        const text = p.response_format === ResponseFormat.JSON ? JSON.stringify(output, null, 2) : articleMarkdown(r.Article);
        return buildToolResponse(text, output);
      } catch (e) { return buildErrorResponse(e); }
    }
  );

  server.registerTool(
    "fortnox_update_article",
    {
      title: "Update Fortnox Article",
      description: `Change fields on an existing article (description, unit, active, purchase price, stock place, EAN, supplier, manufacturer, weight/size, note, VAT...).
Only the fields you pass are changed. To change the sales price use fortnox_update_article_price.
Confirm the change with the user before calling.`,
      inputSchema: UpdateArticleSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (p: z.infer<typeof UpdateArticleSchema>) => {
      try {
        const body = toFortnox(p);
        if (Object.keys(body).length === 0) throw new Error("No fields to update were given");
        const r = await fortnoxRequest<{ Article: FortnoxArticle }>(`/3/articles/${encodeURIComponent(p.article_number)}`, "PUT", { Article: body });
        const output = { updated_fields: Object.keys(body), article: articleOutput(r.Article) };
        const text = p.response_format === ResponseFormat.JSON
          ? JSON.stringify(output, null, 2)
          : `Updated ${Object.keys(body).join(", ")}.\n\n` + articleMarkdown(r.Article);
        return buildToolResponse(text, output);
      } catch (e) { return buildErrorResponse(e); }
    }
  );

  server.registerTool(
    "fortnox_create_article",
    {
      title: "Create Fortnox Article",
      description: "Create a new article in the article register. Confirm with the user before calling.",
      inputSchema: CreateArticleSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async (p: z.infer<typeof CreateArticleSchema>) => {
      try {
        const body = toFortnox(p);
        if (p.article_number) body.ArticleNumber = p.article_number;
        const r = await fortnoxRequest<{ Article: FortnoxArticle }>("/3/articles", "POST", { Article: body });
        const output = articleOutput(r.Article);
        const text = p.response_format === ResponseFormat.JSON ? JSON.stringify(output, null, 2) : articleMarkdown(r.Article, "Created article");
        return buildToolResponse(text, output);
      } catch (e) { return buildErrorResponse(e); }
    }
  );

  server.registerTool(
    "fortnox_update_article_price",
    {
      title: "Update Article Sales Price",
      description: `Set the sales price of an article in a price list (default price list 'A', from quantity 0).
Creates the price row if it does not exist. Confirm the new price with the user before calling.`,
      inputSchema: UpdatePriceSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (p: z.infer<typeof UpdatePriceSchema>) => {
      try {
        const path = `/3/prices/${encodeURIComponent(p.price_list)}/${encodeURIComponent(p.article_number)}/${p.from_quantity}`;
        let previous: number | null = null;
        let result: { Price: { Price: number; PriceList: string; ArticleNumber: string; FromQuantity: number } };
        try {
          const cur = await fortnoxRequest<{ Price: { Price: number } }>(path);
          previous = cur.Price?.Price ?? null;
          result = await fortnoxRequest(path, "PUT", { Price: { Price: p.price } });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/404|not found|hittades inte|finns inte/i.test(msg)) throw err;
          result = await fortnoxRequest("/3/prices", "POST", {
            Price: { ArticleNumber: p.article_number, PriceList: p.price_list, FromQuantity: p.from_quantity, Price: p.price }
          });
        }
        const output = {
          article_number: p.article_number, price_list: p.price_list, from_quantity: p.from_quantity,
          previous_price: previous, new_price: result.Price?.Price ?? p.price
        };
        const text = p.response_format === ResponseFormat.JSON
          ? JSON.stringify(output, null, 2)
          : `Price for ${p.article_number} in price list ${p.price_list} (from qty ${p.from_quantity}): ${previous !== null ? formatMoney(previous) + " → " : ""}${formatMoney(output.new_price)}`;
        return buildToolResponse(text, output);
      } catch (e) { return buildErrorResponse(e); }
    }
  );
}
