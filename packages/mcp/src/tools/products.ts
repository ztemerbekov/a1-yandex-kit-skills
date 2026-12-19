import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { validateRequestBody, type KitClient } from "yandex-kit-core";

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
  validationFailure,
  withCoverage,
} from "../util.js";

export function registerProductTools(server: McpServer, client: KitClient): void {
  server.registerTool(
    "list_products",
    {
      title: "List products",
      description:
        "List product records (paginated); for export requests, use this for explicit raw " +
        "product-group or catalog-structure dumps. " +
        "Ordinary catalog exports use list_variants: a product carries grouping and category " +
        "data, not a sellable name, SKU, price or stock. format:\"csv\" defaults to top-level " +
        "scalar fields (currently id and group_id) and " +
        "does not flatten variant data. " +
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
        format: z.enum(["csv"]).optional().describe(CSV_FORMAT_DESCRIPTION),
        fields: z.array(z.string()).min(1).optional().describe(CSV_FIELDS_DESCRIPTION),
      },
    },
    async ({ page, per_page, all, format, fields }) => {
      try {
        const perPage = clampPerPage(per_page);
        const data = all
          ? withCoverage({ all: await client.listAll("GetProducts") })
          : withCoverage({
              page: await client.call("GetProducts", { query: { page, per_page: perPage } }),
              operationId: "GetProducts",
              perPage,
              pageNumber: page ?? 1,
            });
        return csvListResult("GetProducts", data, format, fields) ?? ok(data);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_product",
    {
      title: "Get product",
      description: "Get a single product by its ID, including its category bindings.",
      annotations: READ_ONLY,
      inputSchema: {
        id: z.string().describe("Product ID (UUID)."),
      },
    },
    async ({ id }) => {
      try {
        return ok(await client.call("GetProductById", { pathParams: { id } }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "create_product",
    {
      title: "Create product",
      description:
        "Create a new product. Requires category_ids (array of category UUIDs, at least one). " +
        'Call get_operation_schema("CreateProduct") for the exact request shape.',
      inputSchema: {
        product: z
          .record(z.unknown())
          .describe(
            "Product record matching the CreateProductRequest schema " +
              '(see get_operation_schema("CreateProduct")). Required: category_ids.',
          ),
      },
    },
    async ({ product }) => {
      const check = validateRequestBody("CreateProduct", product);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("CreateProduct", { body: product }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "update_product",
    {
      title: "Update product",
      description:
        "Update an existing product (plain JSON PATCH, not merge-patch). " +
        "Passing category_ids fully replaces the product's category list. " +
        'Call get_operation_schema("UpdateProduct") for the exact request shape.',
      inputSchema: {
        id: z.string().describe("Product ID (UUID)."),
        product: z
          .record(z.unknown())
          .describe(
            "Fields to update, matching the UpdateProductRequest schema " +
              '(see get_operation_schema("UpdateProduct")). Must not be empty.',
          ),
      },
    },
    async ({ id, product }) => {
      if (Object.keys(product).length === 0) {
        return emptyUpdateFailure();
      }
      const check = validateRequestBody("UpdateProduct", product);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("UpdateProduct", { pathParams: { id }, body: product }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "bulk_create_products",
    {
      title: "Bulk create products",
      description:
        "Create up to 50 products in one request; each item is a regular create_product body " +
        "(category_ids required). " +
        BULK_CREATE_DESCRIPTION +
        ' Call get_operation_schema("BulkCreateProducts") for the exact request shape.',
      inputSchema: {
        items: z
          .array(z.record(z.unknown()))
          .min(1)
          .max(50)
          .describe("1-50 product records, each matching CreateProductRequest."),
      },
    },
    async ({ items }) => {
      const body = { items };
      const check = validateRequestBody("BulkCreateProducts", body);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("BulkCreateProducts", { body }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "bulk_update_products",
    {
      title: "Bulk update products",
      description:
        "Update up to 50 products in one request: each item is `id` plus the fields to change, " +
        "with the same rules as update_product (omitted fields are kept; category_ids fully " +
        "replaces the product's category list). " +
        BULK_UPDATE_DESCRIPTION +
        ' Call get_operation_schema("BulkUpdateProducts") for the exact request shape.',
      inputSchema: {
        items: z
          .array(
            z
              .object({ id: z.string().describe("Product ID (UUID). Must not repeat within a batch.") })
              .passthrough()
              .describe("Product id plus UpdateProductRequest fields; at least one field besides id."),
          )
          .min(1)
          .max(50)
          .describe("1-50 product updates."),
      },
    },
    async ({ items }) => {
      if (items.some((item) => Object.keys(item).length < 2)) return emptyUpdateFailure();
      const dupes = repeated(items.map((item) => item.id));
      if (dupes.length > 0) return repeatedFailure("product", dupes, "DUPLICATE_PRODUCT_ID");
      const body = { items };
      const check = validateRequestBody("BulkUpdateProducts", body);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("BulkUpdateProducts", { body }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_product_characteristic_settings",
    {
      title: "Get variant switcher display settings",
      description:
        "Get how the storefront card shows the values of a product's grouping characteristic " +
        "when a buyer switches variants: display_type SELECT (dropdown, the default), TEXT " +
        "(text buttons), COLOR (color swatches; unset colors render grey #C2C2C2) or IMAGE " +
        "(thumbnails). display_values lists only values with a manually chosen image; the " +
        "others use the variant's first photo.",
      annotations: READ_ONLY,
      inputSchema: {
        product_id: z.string().describe("Product ID (UUID)."),
        characteristic_id: z
          .string()
          .describe("Characteristic ID (UUID); must be a grouping characteristic of the product."),
      },
    },
    async ({ product_id, characteristic_id }) => {
      try {
        return ok(
          await client.call("GetProductCharacteristicSettings", {
            pathParams: { product_id, characteristic_id },
          }),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "bulk_update_product_characteristic_settings",
    {
      title: "Bulk update variant switcher display settings",
      description:
        "Set how up to 50 product + grouping-characteristic pairs show their values in the " +
        "storefront variant switcher. Per item only the passed settings change: display_type " +
        "(SELECT, TEXT, COLOR, IMAGE) and/or display_values — only the listed values change; a " +
        "value without file_id drops its manual image (the variant's first photo is used). " +
        "file_id comes from upload_file and must be an image (no SVG); colors for COLOR live " +
        "on the characteristic itself (UpdateCharacteristicColor). Grouping and card splitting " +
        "do not change. " +
        BULK_UPDATE_DESCRIPTION +
        " Item error codes include CHARACTERISTIC_NOT_FOUND, CHARACTERISTIC_NOT_GROUPING, " +
        "FILE_NOT_FOUND, INVALID_FILE_TYPE, INVALID_DISPLAY_TYPE, INVALID_DISPLAY_VALUE.",
      inputSchema: {
        items: z
          .array(
            z.object({
              product_id: z.string().describe("Product ID (UUID)."),
              characteristic_id: z
                .string()
                .describe(
                  "Grouping characteristic ID (UUID). Each product + characteristic pair may " +
                    "appear once per batch.",
                ),
              display_type: z
                .enum(["SELECT", "TEXT", "COLOR", "IMAGE"])
                .optional()
                .describe("Switcher mode: SELECT dropdown, TEXT buttons, COLOR swatches, IMAGE thumbnails."),
              display_values: z
                .array(
                  z.object({
                    value: z.string().describe("Characteristic value, as on the variants."),
                    file_id: z
                      .string()
                      .optional()
                      .describe(
                        "Image file ID (UUID) for IMAGE mode; omit to fall back to the variant's first photo.",
                      ),
                  }),
                )
                .optional()
                .describe("Per-value images; only the listed values change."),
            }),
          )
          .min(1)
          .max(50)
          .describe("1-50 settings updates; each needs display_type and/or display_values."),
      },
    },
    async ({ items }) => {
      if (items.some((item) => item.display_type === undefined && item.display_values === undefined)) {
        return emptyUpdateFailure();
      }
      const dupes = repeated(items.map((item) => `${item.product_id}/${item.characteristic_id}`));
      if (dupes.length > 0) {
        return repeatedFailure("product/characteristic pair", dupes, "DUPLICATE_ITEM");
      }
      const body = { items };
      const check = validateRequestBody("BulkUpdateProductCharacteristicSettings", body);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("BulkUpdateProductCharacteristicSettings", { body }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "bulk_update_card_slugs",
    {
      title: "Bulk update product card slugs",
      description:
        "Change the URL identifier (slug) of up to 100 product cards in one synchronous, atomic " +
        "request — the only way to change a card's storefront URL (update_variant has no slug " +
        "field). Address cards by product_card_id, read from Variant.product_card_id " +
        "(get_variant/list_variants) — NOT a product id. Do not verify the write by " +
        "Variant.slug: the field is deprecated — it carries the card slug and follows the " +
        "change, but may be dropped; re-read relative_link_url, which carries the new slug " +
        "immediately. If a " +
        "single item is invalid (card not found, card listed twice, slug malformed, repeated in " +
        "the batch or already taken by another card) the whole request is rejected with 400 and " +
        "NOTHING is applied; the response `errors` list names every offending card " +
        "(product_card_id + code: PRODUCT_CARD_NOT_FOUND, DUPLICATE_ITEM, INVALID_SLUG, " +
        "DUPLICATE_SLUG, SLUG_ALREADY_TAKEN). Old links keep working after the change. Do not " +
        "assemble the new URL from the slug: read the storefront link from relative_link_url " +
        "(list_variant_links), which follows the store's URL rules. Success returns {\"ok\":true}.",
      inputSchema: {
        items: z
          .array(
            z.object({
              product_card_id: z
                .string()
                .describe(
                  "Product card ID (UUID) from Variant.product_card_id — not the product id. " +
                    "Must not repeat within a batch.",
                ),
              slug: z
                .string()
                .min(1)
                .max(200)
                .regex(/^[a-z0-9_-]+$/)
                .describe(
                  "New URL identifier: 1-200 chars of lowercase Latin letters, digits, '-' and " +
                    "'_' (e.g. \"iphone-15-pro-black\"). Must be unique within the batch and not " +
                    "taken by another card.",
                ),
            }),
          )
          .min(1)
          .max(100)
          .describe("Slug updates, 1-100 items, one entry per product card."),
      },
    },
    async ({ items }) => {
      // The API rejects the entire batch for a repeated card or slug; catch it here.
      const repeatedCards = repeated(items.map((item) => item.product_card_id));
      if (repeatedCards.length > 0) {
        return repeatedFailure("product card", repeatedCards, "DUPLICATE_PRODUCT_CARD_ID");
      }
      const repeatedSlugs = repeated(items.map((item) => item.slug));
      if (repeatedSlugs.length > 0) return repeatedFailure("slug", repeatedSlugs, "DUPLICATE_SLUG");
      const body = {
        items: items.map((item) => ({ product_card_id: item.product_card_id, slug: item.slug })),
      };
      const check = validateRequestBody("BulkUpdateProductCardSlugs", body);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("BulkUpdateProductCardSlugs", { body }));
      } catch (e) {
        return fail(e);
      }
    },
  );
}
