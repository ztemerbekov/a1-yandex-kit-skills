import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { validateRequestBody, type KitClient } from "yandex-kit-core";

import {
  clampPerPage,
  COVERAGE_DESCRIPTION,
  emptyUpdateFailure,
  fail,
  ok,
  READ_ONLY,
  validationFailure,
  withCoverage,
} from "../util.js";

const STRATEGY_FIELDS =
  "title; value {value, type: PERCENT|VALUE} — PERCENT 1-99 with SUBTRACT and 1-10000 with ADD, " +
  "VALUE a positive whole number of rubles, \"0\" with ALIGN; effect_direction ADD (price above " +
  "the marketplace), SUBTRACT (below) or ALIGN (equal); price_index_sources — one or more of " +
  "ozon, wildberries; dates {start_date, optional end_date}; status ACTIVE|INACTIVE; " +
  "binding_mode ALL_VARIANTS|SELECTED_VARIANTS";

const OBJECT_OPS = {
  variants: "GetPricingStrategyVariantIDs",
  categories: "GetPricingStrategyCategoryIDs",
  collections: "GetPricingStrategyCollectionIDs",
} as const;

export function registerPricingStrategyTools(server: McpServer, client: KitClient): void {
  server.registerTool(
    "list_pricing_strategies",
    {
      title: "List pricing strategies",
      description:
        "List automatic pricing strategies (автостратегии): rules that move variant prices " +
        "relative to Ozon/Wildberries prices by the price index (paginated). Without status the " +
        "API returns ACTIVE and INACTIVE, never ARCHIVED. " +
        COVERAGE_DESCRIPTION,
      annotations: READ_ONLY,
      inputSchema: {
        status: z
          .array(z.enum(["ACTIVE", "INACTIVE", "ARCHIVED"]))
          .min(1)
          .optional()
          .describe("Statuses to include; omit for ACTIVE+INACTIVE. Pass [\"ARCHIVED\"] for the archive."),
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
      },
    },
    async ({ status, page, per_page, all }) => {
      try {
        const perPage = clampPerPage(per_page);
        const data = all
          ? withCoverage({ all: await client.listAll("GetPricingStrategies", { query: { status } }) })
          : withCoverage({
              page: await client.call("GetPricingStrategies", {
                query: { page, per_page: perPage, status },
              }),
              operationId: "GetPricingStrategies",
              perPage,
              pageNumber: page ?? 1,
            });
        return ok(data);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_pricing_strategy",
    {
      title: "Get pricing strategy",
      description:
        "Get a pricing strategy by ID: title, value, effect_direction, price_index_sources, " +
        "dates, status and binding_mode. Bound objects come from list_pricing_strategy_objects.",
      annotations: READ_ONLY,
      inputSchema: {
        id: z.string().describe("Pricing strategy ID (UUID)."),
      },
    },
    async ({ id }) => {
      try {
        return ok(await client.call("GetPricingStrategy", { pathParams: { id } }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_pricing_strategy_objects",
    {
      title: "List pricing strategy objects",
      description:
        "List the IDs of variants, categories or collections a pricing strategy applies to " +
        "(paginated). " +
        COVERAGE_DESCRIPTION,
      annotations: READ_ONLY,
      inputSchema: {
        id: z.string().describe("Pricing strategy ID (UUID)."),
        type: z.enum(["variants", "categories", "collections"]).describe("Which bound objects to list."),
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
      },
    },
    async ({ id, type, page, per_page, all }) => {
      const operationId = OBJECT_OPS[type];
      try {
        const perPage = clampPerPage(per_page);
        const data = all
          ? withCoverage({ all: await client.listAll(operationId, { pathParams: { id } }) })
          : withCoverage({
              page: await client.call(operationId, {
                pathParams: { id },
                query: { page, per_page: perPage },
              }),
              operationId,
              perPage,
              pageNumber: page ?? 1,
            });
        return ok(data);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "create_pricing_strategy",
    {
      title: "Create pricing strategy",
      description:
        "Create an automatic pricing strategy that reprices variants against marketplace " +
        `prices. Required: ${STRATEGY_FIELDS}. effect_direction is optional. A SELECTED_VARIANTS ` +
        "strategy applies to nothing until objects are bound, so create it INACTIVE, bind via " +
        "manage_pricing_strategy_objects, verify, then activate with update_pricing_strategy. " +
        'Call get_operation_schema("CreatePricingStrategy") for the exact request shape.',
      inputSchema: {
        strategy: z
          .record(z.unknown())
          .describe(
            "CreatePricingStrategyRequest record " +
              '(see get_operation_schema("CreatePricingStrategy")).',
          ),
      },
    },
    async ({ strategy }) => {
      const check = validateRequestBody("CreatePricingStrategy", strategy);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("CreatePricingStrategy", { body: strategy }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "update_pricing_strategy",
    {
      title: "Update pricing strategy",
      description:
        "Update a pricing strategy (plain JSON PATCH): send only the fields to change — " +
        `${STRATEGY_FIELDS}. Switch it on with status ACTIVE and off with INACTIVE; archiving ` +
        "goes through pricing_strategy_action. " +
        'Call get_operation_schema("UpdatePricingStrategy") for the exact request shape.',
      inputSchema: {
        id: z.string().describe("Pricing strategy ID (UUID)."),
        strategy: z
          .record(z.unknown())
          .describe("Fields to update, matching UpdatePricingStrategyRequest. Must not be empty."),
      },
    },
    async ({ id, strategy }) => {
      if (Object.keys(strategy).length === 0) return emptyUpdateFailure();
      const check = validateRequestBody("UpdatePricingStrategy", strategy);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("UpdatePricingStrategy", { pathParams: { id }, body: strategy }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "pricing_strategy_action",
    {
      title: "Archive or unarchive pricing strategy",
      description:
        "Archive a pricing strategy (it stops repricing, stays restorable; there is no delete) " +
        "or unarchive it. Confirm the resulting status with get_pricing_strategy.",
      inputSchema: {
        id: z.string().describe("Pricing strategy ID (UUID)."),
        action: z.enum(["archive", "unarchive"]).describe("Action to perform."),
      },
    },
    async ({ id, action }) => {
      try {
        const operationId = action === "archive" ? "ArchivePricingStrategy" : "UnarchivePricingStrategy";
        return ok(await client.call(operationId, { pathParams: { id } }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "manage_pricing_strategy_objects",
    {
      title: "Add or remove pricing strategy objects",
      description:
        "Attach variants, categories or collections to a pricing strategy, or detach them, up " +
        "to 500 IDs per request. Per request pass EITHER product_variant_ids OR " +
        "category_ids/collection_ids — the API does not mix variants with categories/collections.",
      inputSchema: {
        id: z.string().describe("Pricing strategy ID (UUID)."),
        action: z.enum(["add", "remove"]).describe("Whether to attach or detach the objects."),
        objects: z
          .object({
            product_variant_ids: z.array(z.string()).optional().describe("Variant IDs (UUID)."),
            category_ids: z.array(z.string()).optional().describe("Category IDs (UUID)."),
            collection_ids: z.array(z.string()).optional().describe("Collection IDs (UUID)."),
          })
          .describe("Objects to attach or detach; variants or categories/collections, not both."),
      },
    },
    async ({ id, action, objects }) => {
      const variants = objects.product_variant_ids?.length ?? 0;
      const groups = (objects.category_ids?.length ?? 0) + (objects.collection_ids?.length ?? 0);
      if (variants + groups === 0 || (variants > 0 && groups > 0) || variants + groups > 500) {
        return validationFailure([
          "pass 1-500 IDs: either product_variant_ids or category_ids/collection_ids, not both",
        ]);
      }
      const operationId = action === "add" ? "AddPricingStrategyObjects" : "RemovePricingStrategyObjects";
      const check = validateRequestBody(operationId, objects);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call(operationId, { pathParams: { id }, body: objects }));
      } catch (e) {
        return fail(e);
      }
    },
  );
}
