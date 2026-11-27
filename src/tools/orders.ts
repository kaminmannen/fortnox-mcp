import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { fortnoxRequest, fetchAllPages } from "../services/api.js";
import { ResponseFormat } from "../constants.js";
import {
  buildToolResponse,
  buildErrorResponse,
  formatMoney,
  formatDisplayDate,
  formatListMarkdown,
  buildPaginationMeta
} from "../services/formatters.js";
import {
  periodToDateRange,
  getPeriodDescription
} from "../services/dateHelpers.js";
import {
  ListOrdersSchema,
  ListOffersSchema,
  GetOrderSchema,
  GetOfferSchema,
  type ListOrdersInput,
  type ListOffersInput,
  type GetOrderInput,
  type GetOfferInput
} from "../schemas/orders.js";

// API response types for Orders
interface FortnoxOrderListItem {
  DocumentNumber: string;
  CustomerNumber: string;
  CustomerName?: string;
  OrderDate?: string;
  DeliveryDate?: string;
  Total?: number;
  Currency?: string;
  Cancelled?: boolean;
  Sent?: boolean;
  InvoiceReference?: string;
  "@url"?: string;
}

interface OrderListResponse {
  Orders: FortnoxOrderListItem[];
  MetaInformation?: {
    "@TotalResources": number;
    "@TotalPages": number;
    "@CurrentPage": number;
  };
}

// API response types for Offers
interface FortnoxOfferListItem {
  DocumentNumber: string;
  CustomerNumber: string;
  CustomerName?: string;
  OfferDate?: string;
  ExpireDate?: string;
  Total?: number;
  Currency?: string;
  Cancelled?: boolean;
  Sent?: boolean;
  OrderReference?: string;
  "@url"?: string;
}

interface OfferListResponse {
  Offers: FortnoxOfferListItem[];
  MetaInformation?: {
    "@TotalResources": number;
    "@TotalPages": number;
    "@CurrentPage": number;
  };
}

// Detailed document types (single order / offer)
interface FortnoxDocumentRow {
  RowId?: number;
  ArticleNumber?: string;
  Description?: string;
  OrderedQuantity?: number | string;
  DeliveredQuantity?: number | string;
  ReservedQuantity?: number | string;
  Quantity?: number | string;
  Unit?: string;
  Price?: number;
  Discount?: number;
  DiscountType?: string;
  Total?: number;
  VAT?: number;
  AccountNumber?: number;
  CostCenter?: string;
  Project?: string;
}

interface FortnoxDocumentBase {
  DocumentNumber: string;
  CustomerNumber: string;
  CustomerName?: string;
  OrganisationNumber?: string;
  Address1?: string;
  Address2?: string;
  ZipCode?: string;
  City?: string;
  Country?: string;
  DeliveryName?: string;
  DeliveryAddress1?: string;
  DeliveryAddress2?: string;
  DeliveryZipCode?: string;
  DeliveryCity?: string;
  DeliveryCountry?: string;
  DeliveryDate?: string;
  OurReference?: string;
  YourReference?: string;
  TermsOfPayment?: string;
  TermsOfDelivery?: string;
  WayOfDelivery?: string;
  Project?: string;
  CostCenter?: string;
  Currency?: string;
  Net?: number;
  TotalVAT?: number;
  Total?: number;
  Freight?: number;
  AdministrationFee?: number;
  VATIncluded?: boolean;
  Cancelled?: boolean;
  Sent?: boolean;
  NotCompleted?: boolean;
  InvoiceReference?: string;
  Comments?: string;
  Remarks?: string;
}

interface FortnoxOrder extends FortnoxDocumentBase {
  OrderDate?: string;
  OrderType?: string;
  OfferReference?: string;
  YourOrderNumber?: string;
  OutboundDate?: string;
  WarehouseReady?: boolean;
  OrderRows?: FortnoxDocumentRow[];
}

interface FortnoxOffer extends FortnoxDocumentBase {
  OfferDate?: string;
  ExpireDate?: string;
  OrderReference?: string;
  YourReferenceNumber?: string;
  OfferRows?: FortnoxDocumentRow[];
}

function toNumber(value: number | string | undefined): number {
  if (value === undefined || value === null || value === "") return 0;
  const n = typeof value === "number" ? value : parseFloat(String(value).replace(",", "."));
  return Number.isFinite(n) ? n : 0;
}

function formatAddress(parts: Array<string | undefined>): string | null {
  const filtered = parts.map((p) => (p || "").trim()).filter(Boolean);
  return filtered.length > 0 ? filtered.join(", ") : null;
}

function mapRow(row: FortnoxDocumentRow, kind: "order" | "offer") {
  const base = {
    row_id: row.RowId ?? null,
    article_number: row.ArticleNumber || null,
    description: row.Description || null,
    unit: row.Unit || null,
    price: row.Price || 0,
    discount: row.Discount || 0,
    discount_type: row.DiscountType || null,
    total: row.Total || 0,
    vat: row.VAT || 0,
    account_number: row.AccountNumber ?? null,
    cost_center: row.CostCenter || null,
    project: row.Project || null
  };
  if (kind === "order") {
    return {
      ...base,
      ordered_quantity: toNumber(row.OrderedQuantity),
      delivered_quantity: toNumber(row.DeliveredQuantity),
      reserved_quantity: toNumber(row.ReservedQuantity)
    };
  }
  return { ...base, quantity: toNumber(row.Quantity) };
}

/**
 * Detailed status for a full order document
 */
function getDetailedOrderStatus(order: FortnoxOrder): string {
  if (order.Cancelled) return "cancelled";
  if (order.InvoiceReference && order.InvoiceReference !== "0") return "invoiced";
  if (order.Sent) return "sent";
  return "draft";
}

function getDetailedOfferStatus(offer: FortnoxOffer): string {
  if (offer.Cancelled) return "cancelled";
  if (offer.OrderReference && offer.OrderReference !== "0") return "converted";
  if (offer.InvoiceReference && offer.InvoiceReference !== "0") return "invoiced";
  if (offer.Sent) return "sent";
  return "draft";
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/**
 * Get order status based on properties
 */
function getOrderStatus(order: FortnoxOrderListItem): string {
  if (order.Cancelled) return "cancelled";
  if (order.InvoiceReference) return "invoiced";
  if (order.Sent) return "sent";
  return "draft";
}

/**
 * Get offer status based on properties
 */
function getOfferStatus(offer: FortnoxOfferListItem): string {
  if (offer.Cancelled) return "cancelled";
  if (offer.OrderReference) return "converted";
  if (offer.Sent) return "sent";
  return "draft";
}

/**
 * Check if offer is expired
 */
function isOfferExpired(offer: FortnoxOfferListItem): boolean {
  if (!offer.ExpireDate) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const expireDate = new Date(offer.ExpireDate);
  return expireDate < today;
}

/**
 * Register order and offer related tools
 */
export function registerOrderTools(server: McpServer): void {
  // List Orders Tool
  server.registerTool(
    "fortnox_list_orders",
    {
      title: "List Fortnox Orders",
      description: `List sales orders with filtering by status, customer, date range. Filter: cancelled, expired, invoicecreated, invoicenotcreated.`,
      inputSchema: ListOrdersSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params: ListOrdersInput) => {
      try {
        // Build query params
        const queryParams: Record<string, string | number | boolean | undefined> = {};

        if (params.filter) queryParams.filter = params.filter;
        if (params.customer_number) queryParams.customernumber = params.customer_number;

        // Handle period convenience filter
        if (params.period) {
          const dateRange = periodToDateRange(params.period);
          queryParams.fromdate = dateRange.from_date;
          queryParams.todate = dateRange.to_date;
        } else {
          if (params.from_date) queryParams.fromdate = params.from_date;
          if (params.to_date) queryParams.todate = params.to_date;
        }

        if (params.sortby) queryParams.sortby = params.sortby;
        if (params.sortorder) queryParams.sortorder = params.sortorder;

        let orders: FortnoxOrderListItem[];
        let total: number;
        let pagesFetched = 1;
        let truncated = false;
        let truncationReason: string | undefined;

        if (params.fetch_all) {
          const result = await fetchAllPages<FortnoxOrderListItem, OrderListResponse>(
            "/3/orders",
            queryParams,
            (r) => r.Orders || [],
            (r) => r.MetaInformation?.["@TotalResources"] || 0
          );
          orders = result.items;
          total = result.total;
          pagesFetched = result.pagesFetched;
          truncated = result.truncated;
          truncationReason = result.truncationReason;
        } else {
          queryParams.limit = params.limit;
          queryParams.page = params.page;

          const response = await fortnoxRequest<OrderListResponse>("/3/orders", "GET", undefined, queryParams);
          orders = response.Orders || [];
          total = response.MetaInformation?.["@TotalResources"] || orders.length;
        }

        const paginationMeta = params.fetch_all
          ? {
              total,
              count: orders.length,
              fetched_all: true,
              pages_fetched: pagesFetched,
              truncated,
              truncation_reason: truncationReason
            }
          : {
              ...buildPaginationMeta(total, params.page, params.limit, orders.length),
              next_offset: params.page * params.limit < total ? params.page * params.limit : undefined
            };

        const output = {
          ...paginationMeta,
          period_description: params.period ? getPeriodDescription(params.period) : undefined,
          orders: orders.map((order) => ({
            document_number: order.DocumentNumber,
            customer_number: order.CustomerNumber,
            customer_name: order.CustomerName || null,
            order_date: order.OrderDate || null,
            delivery_date: order.DeliveryDate || null,
            total: order.Total || 0,
            currency: order.Currency || "SEK",
            status: getOrderStatus(order),
            invoice_reference: order.InvoiceReference || null
          }))
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          const title = params.period
            ? `Orders - ${getPeriodDescription(params.period)}`
            : "Orders";

          if (params.fetch_all) {
            const lines: string[] = [
              `# ${title}`,
              "",
              `Showing ${orders.length} of ${total} total orders`,
              `(${pagesFetched} pages fetched)`
            ];

            if (truncated) {
              lines.push("");
              lines.push(`**Results truncated**: ${truncationReason}`);
            }

            lines.push("");

            for (const order of orders) {
              const status = getOrderStatus(order);
              lines.push(`## Order #${order.DocumentNumber}`);
              lines.push(`- **Customer**: ${order.CustomerName || order.CustomerNumber}`);
              lines.push(`- **Date**: ${formatDisplayDate(order.OrderDate)} | **Delivery**: ${formatDisplayDate(order.DeliveryDate)}`);
              lines.push(`- **Total**: ${formatMoney(order.Total, order.Currency)}`);
              lines.push(`- **Status**: ${status.toUpperCase()}${order.InvoiceReference ? ` (Invoice: ${order.InvoiceReference})` : ""}`);
              lines.push("");
            }

            textContent = lines.join("\n");
          } else {
            textContent = formatListMarkdown(
              title,
              orders,
              total,
              params.page,
              params.limit,
              (order) => {
                const status = getOrderStatus(order);
                return `## Order #${order.DocumentNumber}\n` +
                  `- **Customer**: ${order.CustomerName || order.CustomerNumber}\n` +
                  `- **Date**: ${formatDisplayDate(order.OrderDate)} | **Delivery**: ${formatDisplayDate(order.DeliveryDate)}\n` +
                  `- **Total**: ${formatMoney(order.Total, order.Currency)}\n` +
                  `- **Status**: ${status.toUpperCase()}${order.InvoiceReference ? ` (Invoice: ${order.InvoiceReference})` : ""}`;
              }
            );
          }
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );

  // List Offers Tool
  server.registerTool(
    "fortnox_list_offers",
    {
      title: "List Fortnox Offers",
      description: `List sales offers/quotes with filtering by status, customer, date range. Filter: cancelled, expired, ordercreated, ordernotcreated.`,
      inputSchema: ListOffersSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params: ListOffersInput) => {
      try {
        // Build query params
        const queryParams: Record<string, string | number | boolean | undefined> = {};

        if (params.filter) queryParams.filter = params.filter;
        if (params.customer_number) queryParams.customernumber = params.customer_number;

        // Handle period convenience filter
        if (params.period) {
          const dateRange = periodToDateRange(params.period);
          queryParams.fromdate = dateRange.from_date;
          queryParams.todate = dateRange.to_date;
        } else {
          if (params.from_date) queryParams.fromdate = params.from_date;
          if (params.to_date) queryParams.todate = params.to_date;
        }

        if (params.sortby) queryParams.sortby = params.sortby;
        if (params.sortorder) queryParams.sortorder = params.sortorder;

        let offers: FortnoxOfferListItem[];
        let total: number;
        let pagesFetched = 1;
        let truncated = false;
        let truncationReason: string | undefined;

        if (params.fetch_all) {
          const result = await fetchAllPages<FortnoxOfferListItem, OfferListResponse>(
            "/3/offers",
            queryParams,
            (r) => r.Offers || [],
            (r) => r.MetaInformation?.["@TotalResources"] || 0
          );
          offers = result.items;
          total = result.total;
          pagesFetched = result.pagesFetched;
          truncated = result.truncated;
          truncationReason = result.truncationReason;
        } else {
          queryParams.limit = params.limit;
          queryParams.page = params.page;

          const response = await fortnoxRequest<OfferListResponse>("/3/offers", "GET", undefined, queryParams);
          offers = response.Offers || [];
          total = response.MetaInformation?.["@TotalResources"] || offers.length;
        }

        const paginationMeta = params.fetch_all
          ? {
              total,
              count: offers.length,
              fetched_all: true,
              pages_fetched: pagesFetched,
              truncated,
              truncation_reason: truncationReason
            }
          : {
              ...buildPaginationMeta(total, params.page, params.limit, offers.length),
              next_offset: params.page * params.limit < total ? params.page * params.limit : undefined
            };

        const output = {
          ...paginationMeta,
          period_description: params.period ? getPeriodDescription(params.period) : undefined,
          offers: offers.map((offer) => ({
            document_number: offer.DocumentNumber,
            customer_number: offer.CustomerNumber,
            customer_name: offer.CustomerName || null,
            offer_date: offer.OfferDate || null,
            expire_date: offer.ExpireDate || null,
            total: offer.Total || 0,
            currency: offer.Currency || "SEK",
            status: getOfferStatus(offer),
            expired: isOfferExpired(offer),
            order_reference: offer.OrderReference || null
          }))
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          const title = params.period
            ? `Offers - ${getPeriodDescription(params.period)}`
            : "Offers";

          if (params.fetch_all) {
            const lines: string[] = [
              `# ${title}`,
              "",
              `Showing ${offers.length} of ${total} total offers`,
              `(${pagesFetched} pages fetched)`
            ];

            if (truncated) {
              lines.push("");
              lines.push(`**Results truncated**: ${truncationReason}`);
            }

            lines.push("");

            for (const offer of offers) {
              const status = getOfferStatus(offer);
              const expired = isOfferExpired(offer);
              lines.push(`## Offer #${offer.DocumentNumber}`);
              lines.push(`- **Customer**: ${offer.CustomerName || offer.CustomerNumber}`);
              lines.push(`- **Date**: ${formatDisplayDate(offer.OfferDate)} | **Expires**: ${formatDisplayDate(offer.ExpireDate)}${expired ? " (EXPIRED)" : ""}`);
              lines.push(`- **Total**: ${formatMoney(offer.Total, offer.Currency)}`);
              lines.push(`- **Status**: ${status.toUpperCase()}${offer.OrderReference ? ` (Order: ${offer.OrderReference})` : ""}`);
              lines.push("");
            }

            textContent = lines.join("\n");
          } else {
            textContent = formatListMarkdown(
              title,
              offers,
              total,
              params.page,
              params.limit,
              (offer) => {
                const status = getOfferStatus(offer);
                const expired = isOfferExpired(offer);
                return `## Offer #${offer.DocumentNumber}\n` +
                  `- **Customer**: ${offer.CustomerName || offer.CustomerNumber}\n` +
                  `- **Date**: ${formatDisplayDate(offer.OfferDate)} | **Expires**: ${formatDisplayDate(offer.ExpireDate)}${expired ? " (EXPIRED)" : ""}\n` +
                  `- **Total**: ${formatMoney(offer.Total, offer.Currency)}\n` +
                  `- **Status**: ${status.toUpperCase()}${offer.OrderReference ? ` (Order: ${offer.OrderReference})` : ""}`;
              }
            );
          }
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );

  // Get single order
  server.registerTool(
    "fortnox_get_order",
    {
      title: "Get Fortnox Order",
      description: `Retrieve a specific sales order including all order rows (articles, ordered/delivered quantities, prices), customer and delivery address, references, terms and invoice link.

Args:
  - document_number (string): The order document number (required)
  - response_format ('markdown' | 'json'): Output format

Use fortnox_list_orders first to find document numbers.`,
      inputSchema: GetOrderSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params: GetOrderInput) => {
      try {
        const response = await fortnoxRequest<{ Order: FortnoxOrder }>(
          `/3/orders/${encodeURIComponent(params.document_number)}`
        );
        const order = response.Order;
        const rows = order.OrderRows || [];
        const status = getDetailedOrderStatus(order);

        const output = {
          document_number: order.DocumentNumber,
          status,
          order_type: order.OrderType || null,
          customer_number: order.CustomerNumber,
          customer_name: order.CustomerName || null,
          organisation_number: order.OrganisationNumber || null,
          order_date: order.OrderDate || null,
          delivery_date: order.DeliveryDate || null,
          outbound_date: order.OutboundDate || null,
          our_reference: order.OurReference || null,
          your_reference: order.YourReference || null,
          your_order_number: order.YourOrderNumber || null,
          project: order.Project || null,
          cost_center: order.CostCenter || null,
          terms_of_payment: order.TermsOfPayment || null,
          terms_of_delivery: order.TermsOfDelivery || null,
          way_of_delivery: order.WayOfDelivery || null,
          address: formatAddress([order.Address1, order.Address2, order.ZipCode, order.City, order.Country]),
          delivery_name: order.DeliveryName || null,
          delivery_address: formatAddress([order.DeliveryAddress1, order.DeliveryAddress2, order.DeliveryZipCode, order.DeliveryCity, order.DeliveryCountry]),
          currency: order.Currency || "SEK",
          net: order.Net || 0,
          freight: order.Freight || 0,
          administration_fee: order.AdministrationFee || 0,
          total_vat: order.TotalVAT || 0,
          total: order.Total || 0,
          vat_included: order.VATIncluded ?? false,
          cancelled: order.Cancelled ?? false,
          sent: order.Sent ?? false,
          not_completed: order.NotCompleted ?? false,
          warehouse_ready: order.WarehouseReady ?? null,
          offer_reference: order.OfferReference && order.OfferReference !== "0" ? order.OfferReference : null,
          invoice_reference: order.InvoiceReference && order.InvoiceReference !== "0" ? order.InvoiceReference : null,
          remarks: order.Remarks || null,
          comments: order.Comments || null,
          rows: rows.map((row) => mapRow(row, "order"))
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          const lines: string[] = [
            `# Order #${order.DocumentNumber}`,
            "",
            `**Status**: ${status.toUpperCase()}${output.invoice_reference ? ` (Invoice: ${output.invoice_reference})` : ""}${output.offer_reference ? ` | From offer: ${output.offer_reference}` : ""}`,
            "",
            "## Customer",
            `- **Number**: ${order.CustomerNumber}`,
            `- **Name**: ${order.CustomerName || "-"}`,
            `- **Your reference**: ${order.YourReference || "-"}${order.YourOrderNumber ? ` | **Your order no.**: ${order.YourOrderNumber}` : ""}`,
            `- **Our reference**: ${order.OurReference || "-"}`,
            "",
            "## Dates & Delivery",
            `- **Order date**: ${formatDisplayDate(order.OrderDate)}`,
            `- **Delivery date**: ${formatDisplayDate(order.DeliveryDate)}`,
            `- **Delivery address**: ${[order.DeliveryName, output.delivery_address].filter(Boolean).join(", ") || output.address || "-"}`,
            `- **Terms**: payment ${order.TermsOfPayment || "-"} | delivery ${order.TermsOfDelivery || "-"} | way ${order.WayOfDelivery || "-"}`
          ];
          if (order.Project) lines.push(`- **Project**: ${order.Project}`);
          lines.push(
            "",
            "## Amounts",
            `- **Net**: ${formatMoney(order.Net, order.Currency)}`,
            `- **VAT**: ${formatMoney(order.TotalVAT, order.Currency)}`,
            `- **Total**: ${formatMoney(order.Total, order.Currency)}`,
            ""
          );

          if (rows.length > 0) {
            lines.push(`## Order Rows (${rows.length})`, "");
            lines.push("| Article | Description | Ordered | Delivered | Unit | Price | Disc. | Total |");
            lines.push("|---------|-------------|---------|-----------|------|-------|-------|-------|");
            for (const row of rows) {
              lines.push(
                `| ${escapeCell(row.ArticleNumber || "-")} | ${escapeCell(row.Description || "-")} | ${toNumber(row.OrderedQuantity)} | ${toNumber(row.DeliveredQuantity)} | ${row.Unit || "-"} | ${formatMoney(row.Price)} | ${row.Discount ? `${row.Discount}${row.DiscountType === "PERCENT" ? "%" : ""}` : "-"} | ${formatMoney(row.Total)} |`
              );
            }
          } else {
            lines.push("_No order rows._");
          }

          if (order.Remarks) lines.push("", "## Remarks", order.Remarks);
          if (order.Comments) lines.push("", "## Internal comments", order.Comments);

          textContent = lines.join("\n");
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );

  // Get single offer
  server.registerTool(
    "fortnox_get_offer",
    {
      title: "Get Fortnox Offer",
      description: `Retrieve a specific offer/quote including all offer rows (articles, quantities, prices), customer and delivery details, expiry date and links to any created order or invoice.

Args:
  - document_number (string): The offer document number (required)
  - response_format ('markdown' | 'json'): Output format

Use fortnox_list_offers first to find document numbers.`,
      inputSchema: GetOfferSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params: GetOfferInput) => {
      try {
        const response = await fortnoxRequest<{ Offer: FortnoxOffer }>(
          `/3/offers/${encodeURIComponent(params.document_number)}`
        );
        const offer = response.Offer;
        const rows = offer.OfferRows || [];
        const status = getDetailedOfferStatus(offer);
        const expired = isOfferExpired(offer);

        const output = {
          document_number: offer.DocumentNumber,
          status,
          expired,
          customer_number: offer.CustomerNumber,
          customer_name: offer.CustomerName || null,
          organisation_number: offer.OrganisationNumber || null,
          offer_date: offer.OfferDate || null,
          expire_date: offer.ExpireDate || null,
          delivery_date: offer.DeliveryDate || null,
          our_reference: offer.OurReference || null,
          your_reference: offer.YourReference || null,
          your_reference_number: offer.YourReferenceNumber || null,
          project: offer.Project || null,
          cost_center: offer.CostCenter || null,
          terms_of_payment: offer.TermsOfPayment || null,
          terms_of_delivery: offer.TermsOfDelivery || null,
          way_of_delivery: offer.WayOfDelivery || null,
          address: formatAddress([offer.Address1, offer.Address2, offer.ZipCode, offer.City, offer.Country]),
          delivery_name: offer.DeliveryName || null,
          delivery_address: formatAddress([offer.DeliveryAddress1, offer.DeliveryAddress2, offer.DeliveryZipCode, offer.DeliveryCity, offer.DeliveryCountry]),
          currency: offer.Currency || "SEK",
          net: offer.Net || 0,
          freight: offer.Freight || 0,
          administration_fee: offer.AdministrationFee || 0,
          total_vat: offer.TotalVAT || 0,
          total: offer.Total || 0,
          vat_included: offer.VATIncluded ?? false,
          cancelled: offer.Cancelled ?? false,
          sent: offer.Sent ?? false,
          order_reference: offer.OrderReference && offer.OrderReference !== "0" ? offer.OrderReference : null,
          invoice_reference: offer.InvoiceReference && offer.InvoiceReference !== "0" ? offer.InvoiceReference : null,
          remarks: offer.Remarks || null,
          comments: offer.Comments || null,
          rows: rows.map((row) => mapRow(row, "offer"))
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          const lines: string[] = [
            `# Offer #${offer.DocumentNumber}`,
            "",
            `**Status**: ${status.toUpperCase()}${expired ? " (EXPIRED)" : ""}${output.order_reference ? ` (Order: ${output.order_reference})` : ""}${output.invoice_reference ? ` (Invoice: ${output.invoice_reference})` : ""}`,
            "",
            "## Customer",
            `- **Number**: ${offer.CustomerNumber}`,
            `- **Name**: ${offer.CustomerName || "-"}`,
            `- **Your reference**: ${offer.YourReference || "-"}`,
            `- **Our reference**: ${offer.OurReference || "-"}`,
            "",
            "## Dates & Delivery",
            `- **Offer date**: ${formatDisplayDate(offer.OfferDate)}`,
            `- **Valid until**: ${formatDisplayDate(offer.ExpireDate)}`,
            `- **Delivery date**: ${formatDisplayDate(offer.DeliveryDate)}`,
            `- **Delivery address**: ${[offer.DeliveryName, output.delivery_address].filter(Boolean).join(", ") || output.address || "-"}`,
            `- **Terms**: payment ${offer.TermsOfPayment || "-"} | delivery ${offer.TermsOfDelivery || "-"} | way ${offer.WayOfDelivery || "-"}`
          ];
          if (offer.Project) lines.push(`- **Project**: ${offer.Project}`);
          lines.push(
            "",
            "## Amounts",
            `- **Net**: ${formatMoney(offer.Net, offer.Currency)}`,
            `- **VAT**: ${formatMoney(offer.TotalVAT, offer.Currency)}`,
            `- **Total**: ${formatMoney(offer.Total, offer.Currency)}`,
            ""
          );

          if (rows.length > 0) {
            lines.push(`## Offer Rows (${rows.length})`, "");
            lines.push("| Article | Description | Qty | Unit | Price | Disc. | Total |");
            lines.push("|---------|-------------|-----|------|-------|-------|-------|");
            for (const row of rows) {
              lines.push(
                `| ${escapeCell(row.ArticleNumber || "-")} | ${escapeCell(row.Description || "-")} | ${toNumber(row.Quantity)} | ${row.Unit || "-"} | ${formatMoney(row.Price)} | ${row.Discount ? `${row.Discount}${row.DiscountType === "PERCENT" ? "%" : ""}` : "-"} | ${formatMoney(row.Total)} |`
              );
            }
          } else {
            lines.push("_No offer rows._");
          }

          if (offer.Remarks) lines.push("", "## Remarks", offer.Remarks);
          if (offer.Comments) lines.push("", "## Internal comments", offer.Comments);

          textContent = lines.join("\n");
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );
}
