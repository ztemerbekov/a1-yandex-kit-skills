import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { KitValidationError, validateRequestBody, type KitClient } from "yandex-kit-core";

import {
  BULK_CREATE_DESCRIPTION,
  BULK_UPDATE_DESCRIPTION,
  clampPerPage,
  COVERAGE_DESCRIPTION,
  CSV_FIELDS_DESCRIPTION,
  CSV_FORMAT_DESCRIPTION,
  csvListResult,
  emptyUpdateFailure,
  fail,
  ok,
  READ_ONLY,
  repeated,
  repeatedFailure,
  statusesOutsideFilter,
  statusFilterIgnoredFailure,
  validationFailure,
  withCoverage,
  type ToolResult,
} from "../util.js";

/**
 * The API takes decimal prices as strings, but a consumer LLM naturally sends
 * numbers; `null` is meaningful (reset the price) and must survive untouched.
 */
function normalizePrice(value: string | number | null | undefined): string | null | undefined {
  return typeof value === "number" ? String(value) : value;
}

/**
 * Post-check of the status filter: a response holding items whose status lies
 * outside the requested filter is the default listing, not the filtered view —
 * the shape of the former KIT defect (issue #54, fixed server-side by
 * 2026-10), when ARCHIVED was silently stripped from the filter. Cheap (no
 * extra call), so it stays as a regression guard.
 * Returns the failure to surface, or null when the response can be trusted.
 */
function checkStatusFilterHonored(
  requested: string[] | undefined,
  items: unknown[],
): ToolResult | null {
  if (!requested || requested.length === 0) return null;
  const outside = statusesOutsideFilter(requested, items);
  return outside.length > 0 ? statusFilterIgnoredFailure(requested, outside) : null;
}

export function registerVariantTools(server: McpServer, client: KitClient): void {
  server.registerTool(
    "list_variants",
    {
      title: "List variants",
      description:
        "Primary sellable catalog/export listing: list variants (SKUs), one item per sellable SKU. " +
        "Use this for ordinary catalog or «выгрузи товары в CSV» requests; use " +
        "list_products only for an explicit raw product-group export. Variants support optional " +
        "filters and pagination. " +
        "By default the API returns variants of all statuses except ARCHIVED. " +
        "format:\"csv\" defaults to top-level scalar fields and serializes nested pricing/stocks " +
        "as JSON cells; it does not create flat price or per-warehouse stock columns. " +
        "List the archive with status [\"ARCHIVED\"]. If the response ever holds statuses " +
        "outside the requested filter, the tool fails with STATUS_FILTER_IGNORED instead of " +
        "returning the wrong catalog slice. " +
        "For storefront page URLs use list_variant_links — it joins each item's " +
        "`relative_link_url` with the store's b2c_url for you. " +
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
          .describe(
            "Fetch pages via auto-pagination, up to 500 items; inspect coverage and continue with " +
            "explicit page reads if coverage is partial; ignores page/per_page.",
          ),
        product_id: z.string().optional().describe("Filter by parent product ID (UUID)."),
        status: z
          .array(z.enum(["PUBLISHED", "HIDDEN", "ARCHIVED"]))
          .optional()
          .describe("Filter by variant status."),
        name: z
          .string()
          .optional()
          .describe("Case-insensitive partial search by name, SKU, barcode or KIT ID."),
        format: z.enum(["csv"]).optional().describe(CSV_FORMAT_DESCRIPTION),
        fields: z.array(z.string()).min(1).optional().describe(CSV_FIELDS_DESCRIPTION),
      },
    },
    async ({ page, per_page, all, product_id, status, name, format, fields }) => {
      const filters = { product_id, status, name };
      try {
        const perPage = clampPerPage(per_page);
        if (all) {
          const result = await client.listAll("GetVariants", { query: filters });
          const guard = checkStatusFilterHonored(status, result.items);
          if (guard) return guard;
          const data = withCoverage({ all: result });
          return csvListResult("GetVariants", data, format, fields) ?? ok(data);
        }
        const res = await client.call<{ variants?: unknown[] }>("GetVariants", {
          query: { page, per_page: perPage, ...filters },
        });
        const items = Array.isArray(res?.variants) ? res.variants : [];
        const guard = checkStatusFilterHonored(status, items);
        if (guard) return guard;
        const data = withCoverage({ page: res, operationId: "GetVariants", perPage, pageNumber: page ?? 1 });
        return csvListResult("GetVariants", data, format, fields) ?? ok(data);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_variant",
    {
      title: "Get variant",
      description:
        "Get a single variant by its ID (name, SKU, pricing, stocks, media, status). " +
        "`relative_link_url` is the variant's storefront path; prefix it with the store's " +
        "b2c_url (get_store) for a full link, or use list_variant_links to get that joined " +
        "for you.",
      annotations: READ_ONLY,
      inputSchema: {
        id: z.string().describe("Variant ID (UUID)."),
      },
    },
    async ({ id }) => {
      try {
        return ok(await client.call("GetVariantById", { pathParams: { id } }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_variant_links",
    {
      title: "List variant storefront links",
      description:
        "Storefront page URLs of variants, ready to hand to a CMS, PIM or feed. Each variant " +
        "carries a `relative_link_url` from the API — it already reflects the store's path " +
        "settings and selects the variant (`?variant=`) — and this tool joins it with the " +
        "store's b2c_url, so no URL rules have to be maintained on the integration side. " +
        "One call instead of list_variants + get_store. Same filters as list_variants; " +
        "archived variants are excluded by the API. " +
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
        product_id: z.string().optional().describe("Filter by parent product ID (UUID)."),
        name: z
          .string()
          .optional()
          .describe("Case-insensitive partial search by name, SKU, barcode or KIT ID."),
      },
    },
    async ({ page, per_page, all, product_id, name }) => {
      const filters = { product_id, name };
      try {
        const perPage = clampPerPage(per_page);
        // The store read goes out first so its response is the first recorded call.
        const [store, listing] = await Promise.all([
          client.call<{ b2c_url?: unknown }>("GetStore"),
          all
            ? client
                .listAll("GetVariants", { query: filters })
                .then((result) => withCoverage({ all: result }))
            : client
                .call("GetVariants", { query: { page, per_page: perPage, ...filters } })
                .then((res) =>
                  withCoverage({
                    page: res,
                    operationId: "GetVariants",
                    perPage,
                    pageNumber: page ?? 1,
                  }),
                ),
        ]);
        const base = store?.b2c_url;
        if (typeof base !== "string" || base === "") {
          // Without the storefront origin the joined links would be wrong, not missing.
          return fail(
            new KitValidationError(
              "The store has no b2c_url, so storefront links cannot be built. " +
                "Read relative_link_url via list_variants and prefix it with the storefront " +
                "origin yourself.",
              [],
              "STORE_URL_UNAVAILABLE",
            ),
          );
        }
        const { items, variants, ...envelope } = listing as Record<string, unknown>;
        const source = Array.isArray(items) ? items : Array.isArray(variants) ? variants : [];
        const links = source.map((item) => {
          const variant = (item ?? {}) as Record<string, unknown>;
          const relative = variant.relative_link_url;
          return {
            variant_id: variant.id ?? null,
            name: variant.name ?? null,
            // A relative path is resolved against the storefront origin; null marks
            // an item the API returned without a link rather than a guessed URL.
            url: typeof relative === "string" ? new URL(relative, base).toString() : null,
          };
        });
        return ok({ b2c_url: base, ...envelope, links });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "create_variant",
    {
      title: "Create variant",
      description:
        "Create a new variant (sellable item) under an existing product. Required: name and product_id. " +
        "`media` holds images and at most ONE video: a video entry is accepted only when the same " +
        "`media` list also carries at least one image, and its video_id must already be READY " +
        "(upload_video / upload_video_from_url, then poll get_video). " +
        'Call get_operation_schema("CreateVariant") for the exact request shape (pricing, stocks, media, ...).',
      inputSchema: {
        variant: z
          .record(z.unknown())
          .describe(
            "Variant record matching the CreateVariantRequest schema " +
              '(see get_operation_schema("CreateVariant")). Required: name, product_id.',
          ),
      },
    },
    async ({ variant }) => {
      const check = validateRequestBody("CreateVariant", variant);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("CreateVariant", { body: variant }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "update_variant",
    {
      title: "Update variant",
      description:
        "Update an existing variant via JSON Merge Patch: send only the fields to change " +
        "(e.g. pricing or stocks). No field of UpdateVariantRequest is nullable, so null " +
        "values are rejected by validation before any call — to clear a price, use " +
        "bulk_update_prices (its price/manual_discount_price accept null). " +
        "`media` is an exception to merge-patch granularity: sending it REPLACES the whole list, " +
        "so resend the existing images alongside anything you add. At most ONE video per variant, " +
        "and a video is accepted only when the same list carries at least one image — sending a " +
        "video alone wipes the images and fails. `stocks` and `characteristics` replace the whole " +
        "list too; rebuild them from a fresh get_variant, which IS the complete current state " +
        "(an empty characteristics list is genuinely empty, nothing hidden). For many variants " +
        "use bulk_update_variants (50 per request). " +
        'Call get_operation_schema("UpdateVariant") for the exact request shape.',
      inputSchema: {
        id: z.string().describe("Variant ID (UUID)."),
        variant: z
          .record(z.unknown())
          .describe(
            "Merge-patch record matching the UpdateVariantRequest schema " +
              '(see get_operation_schema("UpdateVariant")). Must not be empty.',
          ),
      },
    },
    async ({ id, variant }) => {
      if (Object.keys(variant).length === 0) {
        return emptyUpdateFailure();
      }
      const check = validateRequestBody("UpdateVariant", variant);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("UpdateVariant", { pathParams: { id }, body: variant }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "bulk_create_variants",
    {
      title: "Bulk create variants",
      description:
        "Create up to 50 variants in one request; each item is a regular create_variant body " +
        "naming an existing product_id. " +
        BULK_CREATE_DESCRIPTION +
        ' Call get_operation_schema("BulkCreateVariants") for the exact request shape.',
      inputSchema: {
        items: z
          .array(z.record(z.unknown()))
          .min(1)
          .max(50)
          .describe("1-50 variant records, each matching CreateVariantRequest (product_id required)."),
      },
    },
    async ({ items }) => {
      const body = { items };
      const check = validateRequestBody("BulkCreateVariants", body);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("BulkCreateVariants", { body }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "bulk_update_variants",
    {
      title: "Bulk update variants",
      description:
        "Update up to 50 variants in one request: each item is `id` plus the fields to change, " +
        "with the same rules as update_variant — omitted fields are kept, and `media`, `stocks` " +
        "and `characteristics` replace the whole list when sent. For price-only or stock-only " +
        "syncs prefer bulk_update_prices or BulkUpdateStocks via kit_request (5000 per request). " +
        BULK_UPDATE_DESCRIPTION +
        ' Call get_operation_schema("BulkUpdateVariants") for the exact request shape.',
      inputSchema: {
        items: z
          .array(
            z
              .object({ id: z.string().describe("Variant ID (UUID). Must not repeat within a batch.") })
              .passthrough()
              .describe("Variant id plus UpdateVariantRequest fields; at least one field besides id."),
          )
          .min(1)
          .max(50)
          .describe("1-50 variant updates."),
      },
    },
    async ({ items }) => {
      if (items.some((item) => Object.keys(item).length < 2)) return emptyUpdateFailure();
      const dupes = repeated(items.map((item) => item.id));
      if (dupes.length > 0) return repeatedFailure("variant", dupes, "DUPLICATE_VARIANT_ID");
      const body = { items };
      const check = validateRequestBody("BulkUpdateVariants", body);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("BulkUpdateVariants", { body }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_variant_external_ids",
    {
      title: "Get variant external IDs",
      description:
        "Get a variant's identifiers in external systems (moysklad, 1C, wildberries, ozon, yml, " +
        "yandex_market, external_store, external_store_api) — the link between a KIT variant " +
        "and the same item in an accounting system, ERP or marketplace.",
      annotations: READ_ONLY,
      inputSchema: {
        id: z.string().describe("Variant ID (UUID)."),
      },
    },
    async ({ id }) => {
      try {
        return ok(await client.call("GetVariantExternalIDs", { pathParams: { id } }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "bulk_update_variant_external_ids",
    {
      title: "Bulk set or clear variant external IDs",
      description:
        "Set or clear external-system identifiers of up to 50 variants in one atomic request — " +
        "the way to map an existing KIT catalog to an accounting system (1C, MoySklad, ERP). Per " +
        "variant only the listed systems change: a string sets the ID, null removes the link. " +
        "Any failing position rolls back the whole batch: 400 (validation) or 409 (an ID already " +
        "taken by another variant in that system, or claimed for two variants in the batch); the " +
        "error's `items` then gives each position's status — `error` with its errors, " +
        "`not_applied` for positions rejected only because of another one. To move an ID from " +
        "one variant to another, first clear it on the old variant in a separate request, then " +
        "set it on the new one. Success returns `items` with status `applied` in request order.",
      inputSchema: {
        items: z
          .array(
            z.object({
              variant_id: z.string().describe("Variant ID (UUID). Must not repeat within a batch."),
              external_ids: z
                .array(
                  z.object({
                    system_type: z
                      .enum([
                        "moysklad",
                        "1C",
                        "wildberries",
                        "ozon",
                        "yml",
                        "yandex_market",
                        "external_store",
                        "external_store_api",
                      ])
                      .describe("External system; each may appear once per variant."),
                    external_id: z
                      .string()
                      .min(1)
                      .nullable()
                      .describe("New identifier in that system, or null to remove the link."),
                  }),
                )
                .min(1)
                .max(8)
                .describe("1-8 system updates for this variant."),
            }),
          )
          .min(1)
          .max(50)
          .describe("1-50 variants."),
      },
    },
    async ({ items }) => {
      const dupes = repeated(items.map((item) => item.variant_id));
      if (dupes.length > 0) return repeatedFailure("variant", dupes, "DUPLICATE_VARIANT_ID");
      for (const item of items) {
        const systems = repeated(item.external_ids.map((e) => e.system_type));
        if (systems.length > 0) {
          return repeatedFailure(`system of variant ${item.variant_id}`, systems, "DUPLICATE_SYSTEM_TYPE");
        }
      }
      const body = { items };
      const check = validateRequestBody("BulkUpdateVariantExternalIDs", body);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("BulkUpdateVariantExternalIDs", { body }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "bulk_update_prices",
    {
      title: "Bulk update prices",
      description:
        "Update prices of up to 5000 variants in one synchronous, atomic request — the fast path " +
        "for syncing a whole catalog instead of calling update_variant per item. If a single item " +
        "is invalid (variant unknown or archived, variant listed twice, price malformed, discount " +
        "price above the base price) the whole request is rejected with 400 and NOTHING is " +
        "applied; the response `errors` list names every offending variant. Both price fields are " +
        "optional per item: omit a key to keep the current value, or send null to reset it " +
        "(resetting `price` works only on unpublished variants). Changing `price` recomputes the " +
        "promo price; promo membership is refreshed in the background afterwards.",
      inputSchema: {
        items: z
          .array(
            z.object({
              variant_id: z.string().describe("Variant ID (UUID). Must not repeat within a batch."),
              price: z
                .union([z.string(), z.number()])
                .nullable()
                .optional()
                .describe(
                  "New base price (before discounts), e.g. 1000 or \"1000.00\". Omit to keep the " +
                    "current price; null resets it (unpublished variants only).",
                ),
              manual_discount_price: z
                .union([z.string(), z.number()])
                .nullable()
                .optional()
                .describe(
                  "New manually set discounted price. Must not exceed price. Omit to keep the " +
                    "current value; null clears the manual discount.",
                ),
            }),
          )
          .min(1)
          .max(5000)
          .describe("Price updates, 1-5000 items, one entry per variant."),
      },
    },
    async ({ items }) => {
      // The API rejects the entire batch for a repeated variant; catch it here
      // so a 5000-item payload is not sent just to be refused.
      const duplicates = repeated(items.map((item) => item.variant_id));
      if (duplicates.length > 0) return repeatedFailure("variant", duplicates, "DUPLICATE_VARIANT_ID");
      const body = {
        items: items.map((item) => ({
          variant_id: item.variant_id,
          ...("price" in item ? { price: normalizePrice(item.price) } : {}),
          ...("manual_discount_price" in item
            ? { manual_discount_price: normalizePrice(item.manual_discount_price) }
            : {}),
        })),
      };
      const check = validateRequestBody("BulkUpdatePrices", body);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("BulkUpdatePrices", { body }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "variant_action",
    {
      title: "Archive or unarchive variant",
      description:
        "Archive a variant (soft delete: status becomes ARCHIVED, item is hidden from the storefront " +
        "but restorable) or unarchive it (status becomes HIDDEN; publish it afterwards via update_variant). " +
        "Success ({\"ok\":true}) only means the request was processed: for an unknown id or a " +
        "transition that does not apply the API also answers 204 and changes nothing — confirm " +
        "the new status with get_variant.",
      inputSchema: {
        id: z.string().describe("Variant ID (UUID)."),
        action: z.enum(["archive", "unarchive"]).describe("Action to perform."),
      },
    },
    async ({ id, action }) => {
      try {
        const operationId = action === "archive" ? "ArchiveVariant" : "UnarchiveVariant";
        return ok(await client.call(operationId, { pathParams: { id } }));
      } catch (e) {
        return fail(e);
      }
    },
  );
}
