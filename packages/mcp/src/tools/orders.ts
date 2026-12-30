import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { KitValidationError, validateRequestBody, type KitClient } from "yandex-kit-core";

import {
  clampPerPage,
  COVERAGE_DESCRIPTION,
  CSV_FIELDS_DESCRIPTION,
  CSV_FORMAT_DESCRIPTION,
  csvListResult,
  DESTRUCTIVE,
  fail,
  ok,
  READ_ONLY,
  REDACT_PARAM_DESCRIPTION,
  redactPii,
  repeated,
  repeatedFailure,
  validationFailure,
  withCoverage,
} from "../util.js";

const BULK_ORDER_DESCRIPTION =
  "NOT atomic: orders that fail do not stop the rest. {\"ok\":true} means the command was accepted " +
  "for every order. An error with `errors` names ONLY the failed orders (order_id, code, message); " +
  "the command was accepted for every order missing from that list, so never resend the whole batch. " +
  "An error without `errors` and with status 400 means nothing was processed. TEMPORARY_ERROR may " +
  "hide an accepted command: check that order with get_order before sending it again. " +
  "A repeated ID is rejected before the request is sent.";

const orderIdsSchema = (what: string) =>
  z.array(z.string()).min(1).max(15).describe(`${what}, 1-15 UUIDs without repeats.`);

export function registerOrderTools(server: McpServer, client: KitClient): void {
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List orders of the store (paginated), newest first by default. Each order carries " +
        "customer_id (look the buyer up with get_customer) and items[].name, so a CRM can " +
        "link an order to its customer card without extra calls. updated_from/updated_to " +
        "filter by last-change time, which is what an incremental sync should poll on: an " +
        "order that only changed status still falls inside the window, while a created-at " +
        "filter would miss it. Sync recipe: updated_from=<cursor>, sort_by=updated_at, " +
        "sort_direction=asc, then advance the cursor to the largest updated_at seen — an " +
        "order that changes mid-paging moves to the end instead of being skipped, and an " +
        "all=true run cut off at 500 items resumes from that cursor. The filter is inclusive " +
        "on both ends, so the boundary order comes back on the next poll — deduplicate by " +
        "order ID. " +
        COVERAGE_DESCRIPTION,
      annotations: READ_ONLY,
      inputSchema: {
        page: z.number().int().min(1).optional().describe("Page number, starting at 1 (default 1)."),
        per_page: z
          .number()
          .int()
          .optional()
          .describe("Items per page, 1-100 (default 25). Values outside the range are clamped."),
        all: z
          .boolean()
          .optional()
          .describe("Fetch all pages via auto-pagination, up to 500 items; ignores page/per_page."),
        updated_from: z
          .string()
          .optional()
          .describe(
            "Earliest order update time, inclusive. RFC 3339 date-time, e.g. " +
              '"2026-10-01T00:00:00Z".',
          ),
        updated_to: z
          .string()
          .optional()
          .describe(
            'Latest order update time, inclusive. RFC 3339 date-time, e.g. "2026-10-02T00:00:00Z".',
          ),
        sort_by: z
          .enum(["created_at", "updated_at"])
          .optional()
          .describe('Sort field (default "created_at"). Use "updated_at" for incremental sync.'),
        sort_direction: z
          .enum(["asc", "desc"])
          .optional()
          .describe('Sort direction (default "desc"). Use "asc" with sort_by "updated_at" for sync.'),
        redact: z.boolean().optional().describe(REDACT_PARAM_DESCRIPTION),
        format: z.enum(["csv"]).optional().describe(CSV_FORMAT_DESCRIPTION),
        fields: z.array(z.string()).min(1).optional().describe(CSV_FIELDS_DESCRIPTION),
      },
    },
    async ({
      page,
      per_page,
      all,
      updated_from,
      updated_to,
      sort_by,
      sort_direction,
      redact,
      format,
      fields,
    }) => {
      try {
        const perPage = clampPerPage(per_page);
        const filters = { updated_from, updated_to, sort_by, sort_direction };
        const data = all
          ? withCoverage({ all: await client.listAll("GetOrders", { query: filters }) })
          : withCoverage({
              page: await client.call("GetOrders", {
                query: { page, per_page: perPage, ...filters },
              }),
              operationId: "GetOrders",
              perPage,
              pageNumber: page ?? 1,
            });
        const out = redact ? redactPii(data) : data;
        return csvListResult("GetOrders", out, format, fields) ?? ok(out);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_order",
    {
      title: "Get order",
      description:
        "Get a single order by its ID, including line items (items[].name is the product " +
        "name at order time), delivery chunks, payment and status. customer_id links the " +
        "order to its buyer — read the card with get_customer. payment_info.amount is the full " +
        "amount paid for the order (discounts and delivery included, item addons excluded; " +
        "refunds do not reduce it). " +
        "Read the delivery address from delivery_chunks[].delivery_info.address.locality/.address: " +
        "they always match the chosen delivery method; of the courier_*, pickup_point_* and " +
        "self_pick_up_* groups only the one matching `method` is returned.",
      annotations: READ_ONLY,
      inputSchema: {
        id: z.string().describe("Order ID (UUID)."),
        redact: z.boolean().optional().describe(REDACT_PARAM_DESCRIPTION),
      },
    },
    async ({ id, redact }) => {
      try {
        const data = await client.call("GetOrderById", { pathParams: { id } });
        return ok(redact ? redactPii(data) : data);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "confirm_order",
    {
      title: "Confirm order",
      description:
        "Confirm an order. The order must be in the WAIT_FOR_CONFIRMATION status. " +
        "No request body is required.",
      inputSchema: {
        id: z.string().describe("Order ID (UUID)."),
      },
    },
    async ({ id }) => {
      try {
        return ok(await client.call("ConfirmOrder", { pathParams: { id } }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "bulk_confirm_orders",
    {
      title: "Bulk confirm orders",
      description:
        "Confirm up to 15 orders in one request. Every order must be in the WAIT_FOR_CONFIRMATION " +
        "status, otherwise it fails with ORDER_STATUS_BLOCKS_CONFIRMATION. " +
        BULK_ORDER_DESCRIPTION,
      inputSchema: {
        order_ids: orderIdsSchema("IDs of the orders to confirm"),
      },
    },
    async ({ order_ids }) => {
      const dupes = repeated(order_ids);
      if (dupes.length > 0) return repeatedFailure("order", dupes, "DUPLICATE_ORDER_ID");
      const body = { order_ids };
      const check = validateRequestBody("BulkConfirmOrders", body);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("BulkConfirmOrders", { body }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "cancel_order",
    {
      title: "Cancel order",
      description:
        "Cancel an order. Whether cancellation is possible depends on the order's current status. " +
        "The optional owner reason is retained only in the MCP conversation/tool log; the KIT " +
        "CancelOrder endpoint has no reason field, so it is not sent to or stored by the KIT API. " +
        "No request body is required.",
      inputSchema: {
        id: z.string().describe("Order ID (UUID)."),
        reason: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Owner-provided cancellation reason for conversation and tool-log context only; " +
              "it is not sent to or stored by the KIT API.",
          ),
      },
    },
    async ({ id }) => {
      try {
        return ok(await client.call("CancelOrder", { pathParams: { id } }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "bulk_cancel_orders",
    {
      title: "Bulk cancel orders",
      description:
        "Cancel up to 15 orders in one request. Confirm the exact list with the user first. " +
        "Cancellation is asynchronous: an order's status may change after the response, so read it " +
        "back with get_order. COMPLETED and FROZEN orders fail with ORDER_STATUS_BLOCKS_CANCELLATION; " +
        "DELIVERY_BLOCKS_CANCELLATION means the delivery service refuses to cancel at least one part. " +
        "KIT stores no cancellation reason. " +
        BULK_ORDER_DESCRIPTION,
      annotations: DESTRUCTIVE,
      inputSchema: {
        order_ids: orderIdsSchema("IDs of the orders to cancel"),
      },
    },
    async ({ order_ids }) => {
      const dupes = repeated(order_ids);
      if (dupes.length > 0) return repeatedFailure("order", dupes, "DUPLICATE_ORDER_ID");
      const body = { order_ids };
      const check = validateRequestBody("BulkCancelOrders", body);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("BulkCancelOrders", { body }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "complete_order_delivery",
    {
      title: "Complete order delivery",
      description:
        "Mark the delivery of an order as fully completed. Intended for pickup and the store's own " +
        "delivery when delivery automation is off — with automation on, the platform moves the " +
        "order itself. No request body is required.",
      inputSchema: {
        id: z.string().describe("Order ID (UUID)."),
      },
    },
    async ({ id }) => {
      try {
        return ok(await client.call("CompleteOrderDelivery", { pathParams: { id } }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "set_order_marking_codes",
    {
      title: "Set order marking codes",
      description:
        "Write «Честный знак» (Chestny ZNAK) marking codes onto order items, or remove them. " +
        "Each order item is a single unit and takes exactly one code; item IDs come from " +
        "get_order under delivery_chunks[].items[].id. Pass the code in full, including the " +
        "crypto tail; pass marking_code null to remove a previously written code. Atomic: if any " +
        "code fails the server-side check the whole request is rejected and nothing is written.",
      inputSchema: {
        id: z.string().describe("Order ID (UUID)."),
        items: z
          .array(
            z.object({
              order_item_id: z
                .string()
                .describe(
                  "Order item ID (UUID) from get_order delivery_chunks[].items[].id. " +
                    "Must not repeat within a request.",
                ),
              marking_code: z
                .string()
                .nullable()
                .describe(
                  "Full «Честный знак» marking code including the crypto tail, or null to " +
                    "remove the code written earlier.",
                ),
            }),
          )
          .min(1)
          .max(100)
          .describe("Order items with their marking codes, 1-100 items, one entry per item."),
      },
    },
    async ({ id, items }) => {
      const seen = new Set<string>();
      const duplicateSet = new Set<string>();
      for (const item of items) {
        if (seen.has(item.order_item_id)) duplicateSet.add(item.order_item_id);
        seen.add(item.order_item_id);
      }
      const duplicates = [...duplicateSet];
      if (duplicates.length > 0) {
        // The API rejects the entire request for a repeated item; catch it here
        // so the payload is not sent just to be refused.
        return fail(
          new KitValidationError(
            `Each order item may appear only once per request; repeated: ${duplicates.join(", ")}.`,
            [],
            "DUPLICATE_ORDER_ITEM_ID",
          ),
        );
      }
      const body = { items };
      const check = validateRequestBody("SetOrderMarkingCodes", body);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("SetOrderMarkingCodes", { pathParams: { id }, body }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_order_addons",
    {
      title: "Get order addons",
      description:
        "List additional services (addons) attached to an order by the order ID; each addon " +
        "carries its own status (NEW, ACTIVE — in progress, DONE, CANCELLED).",
      annotations: READ_ONLY,
      inputSchema: {
        id: z.string().describe("Order ID (UUID)."),
      },
    },
    async ({ id }) => {
      try {
        return ok(await client.call("GetOrderAddons", { pathParams: { id } }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_order_payment_link",
    {
      title: "Get order payment link",
      description:
        "Get the signed payment-page link for an order, to be sent to the buyer — they can " +
        "pay without logging in. The link is permanent (the same value for the order every " +
        "time), works in any order status, never expires and cannot be revoked (revoking the " +
        "API token does not invalidate it) — hand it out deliberately. " +
        "Operation: GetOrderPaymentLink.",
      annotations: READ_ONLY,
      inputSchema: {
        id: z.string().describe("Order ID (UUID)."),
        source: z
          .string()
          .optional()
          .describe(
            "Traffic-source label: lands in the final link's `from` parameter so the store " +
              "can tell integrations apart in analytics. Defaults to `api`.",
          ),
      },
    },
    async ({ id, source }) => {
      try {
        return ok(
          await client.call("GetOrderPaymentLink", { pathParams: { id }, query: { source } }),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "generate_order_waybills",
    {
      title: "Generate order waybills",
      description:
        "Generate waybills (акты приёма-передачи отправлений) for order delivery chunks and " +
        "return links to PDF documents. Chunks are grouped by warehouse + delivery service — " +
        "one document per group. Every call asks the delivery service for a fresh document " +
        "(nothing is cached), and the PDF links are signed and expire at `expires_at` — do not " +
        "store them, re-request instead. Chunks a waybill cannot be produced for (self-pickup, " +
        "delivery not created yet, no warehouse, unsupported service) come back in `skipped` " +
        "with a reason. Chunk IDs come from get_order under delivery_chunks[].id.",
      inputSchema: {
        items: z
          .array(
            z.object({
              order_id: z.string().describe("Order ID (UUID)."),
              delivery_chunk_id: z
                .number()
                .int()
                .describe("Delivery chunk ID from get_order delivery_chunks[].id."),
            }),
          )
          .min(1)
          .max(100)
          .describe(
            "Order delivery chunks to produce waybills for, 1-100 entries; an order+chunk " +
              "pair must not repeat.",
          ),
      },
    },
    async ({ items }) => {
      const seen = new Set<string>();
      const duplicateSet = new Set<string>();
      for (const item of items) {
        const key = `${item.order_id}#${item.delivery_chunk_id}`;
        if (seen.has(key)) duplicateSet.add(key);
        seen.add(key);
      }
      const duplicates = [...duplicateSet];
      if (duplicates.length > 0) {
        // The API rejects the entire request for a repeated pair; catch it here
        // so the payload is not sent just to be refused.
        return fail(
          new KitValidationError(
            `Each order+chunk pair may appear only once per request; repeated: ${duplicates.join(", ")}.`,
            [],
            "DUPLICATE_ORDER_CHUNK",
          ),
        );
      }
      const body = { items };
      const check = validateRequestBody("GenerateOrderWaybills", body);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("GenerateOrderWaybills", { body }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_order_delivery_labels",
    {
      title: "Get order delivery labels",
      description:
        "Get the delivery labels (ярлыки) of an order's delivery chunks — the PDF with the " +
        "address, tracking number and barcode that goes onto the parcel. The first request per " +
        "chunk and format asks the delivery service for the document, later ones return the " +
        "same one. The PDF links are signed and expire at `expires_at` — do not store them, " +
        "re-request instead. Chunks with no label (self-pickup, delivery not created yet, " +
        "service that does not print labels, requested format unsupported, or a failure on the " +
        "service's side — reason GENERATION_FAILED, which is temporary and worth retrying) come " +
        "back in `skipped` with a reason, while the remaining chunks still return their labels. " +
        "For the handover act covering a whole warehouse + service group use " +
        "generate_order_waybills instead.",
      annotations: READ_ONLY,
      inputSchema: {
        id: z.string().describe("Order ID (UUID)."),
        label_format: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Label format ID — the `type` of an entry in get_delivery_label_formats' `formats` " +
              '(e.g. "100x150"); the set depends on the delivery service. Omit to let each ' +
              "service use its own default. A service in EXPLICIT_FORMATS mode skips the chunk " +
              "with FORMAT_NOT_SUPPORTED when the format is not on its list, one in " +
              "PROVIDER_DEFAULT mode ignores this parameter entirely (its labels come back with " +
              "an empty label_format).",
          ),
      },
    },
    async ({ id, label_format }) => {
      try {
        return ok(
          await client.call("GetOrderDeliveryLabels", {
            pathParams: { id },
            query: { label_format },
          }),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_delivery_label_formats",
    {
      title: "Get delivery label formats",
      description:
        "List the label sizes the given delivery services can print — the values accepted by " +
        "get_order_delivery_labels' label_format. Per service, `mode` says how it treats sizes: " +
        "EXPLICIT_FORMATS (pick one of `formats`), PROVIDER_DEFAULT (size ignored, the service " +
        "prints its own) or NOT_SUPPORTED (no labels at all, `formats` empty). `preselected` is " +
        "only the size preselected in the KIT UI — it does NOT apply when label_format is " +
        "omitted. Services come back in the platform's own display order, so look one up by " +
        "`delivery_service`, not by position.",
      annotations: READ_ONLY,
      inputSchema: {
        delivery_service: z
          .array(
            z.enum([
              "YANDEX_DELIVERY",
              "CDEK",
              "META_SHIP_DALLI",
              "META_SHIP_RUSSIAN_POST",
              "META_SHIP_PECOM",
              "OZON",
              "MERCHANT_SHIP",
              "YANDEX_MARKET_FBO",
              "UNIVERSAL_DELIVERY_CSE",
            ]),
          )
          .min(1)
          .describe(
            "Delivery services to report sizes for; duplicates are ignored by the API. " +
              "A chunk's service is in get_order under " +
              "delivery_chunks[].delivery_info.delivery_service_type.",
          ),
      },
    },
    async ({ delivery_service }) => {
      try {
        return ok(await client.call("GetDeliveryLabelFormats", { query: { delivery_service } }));
      } catch (e) {
        return fail(e);
      }
    },
  );
}
