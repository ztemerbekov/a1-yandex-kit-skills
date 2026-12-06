import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { validateRequestBody, type KitClient } from "yandex-kit-core";

import {
  clampPerPage,
  COVERAGE_DESCRIPTION,
  CSV_FIELDS_DESCRIPTION,
  CSV_FORMAT_DESCRIPTION,
  csvListResult,
  emptyUpdateFailure,
  fail,
  ok,
  READ_ONLY,
  validationFailure,
  withCoverage,
} from "../util.js";

/** Documented limit of AddBundleComponentObjects/RemoveBundleComponentObjects; absent from the schema. */
const MAX_OBJECTS_PER_CALL = 500;

const BUNDLE_ID_DESCRIPTION = "Bundle ID (UUID).";

interface BundleComponent {
  id?: string;
  component_type?: string;
  [key: string]: unknown;
}

export function registerBundleTools(server: McpServer, client: KitClient): void {
  server.registerTool(
    "list_bundles",
    {
      title: "List bundles",
      description:
        "List the store's bundles (наборы: a percent discount on a set of products bought " +
        "together), newest first by default (paginated). Without status the API returns ACTIVE " +
        "and INACTIVE bundles only — pass status to see ARCHIVED ones. Items are summaries " +
        "without components; get_bundle returns the components and their bound objects. " +
        COVERAGE_DESCRIPTION,
      annotations: READ_ONLY,
      inputSchema: {
        status: z
          .array(z.enum(["ACTIVE", "INACTIVE", "ARCHIVED"]))
          .min(1)
          .optional()
          .describe(
            "Bundle statuses to include. Omitted: ACTIVE and INACTIVE — archived bundles are " +
              "listed only when ARCHIVED is passed.",
          ),
        sort_direction: z
          .enum(["asc", "desc"])
          .optional()
          .describe("Order by creation time (default desc — newest first)."),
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
        format: z.enum(["csv"]).optional().describe(CSV_FORMAT_DESCRIPTION),
        fields: z.array(z.string()).min(1).optional().describe(CSV_FIELDS_DESCRIPTION),
      },
    },
    async ({ status, sort_direction, page, per_page, all, format, fields }) => {
      const filters = { status, sort_direction };
      try {
        const perPage = clampPerPage(per_page);
        const data = all
          ? withCoverage({ all: await client.listAll("GetBundles", { query: filters }) })
          : withCoverage({
              page: await client.call("GetBundles", {
                query: { page, per_page: perPage, ...filters },
              }),
              operationId: "GetBundles",
              perPage,
              pageNumber: page ?? 1,
            });
        return csvListResult("GetBundles", data, format, fields) ?? ok(data);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_bundle",
    {
      title: "Get bundle",
      description:
        "Get a bundle by its ID: title, description, discount (percent), discount_mode, " +
        "bundle_dates, status, type, quantity, usage_count (how many times the discount was " +
        "applied), slug, SEO fields and its components (id, component_type, min_sum, " +
        "display_sequence). Each component also carries the objects bound to it, read in full: " +
        "`cards` (product card IDs) for PRODUCT_CARDS, `categories` and `collections` for " +
        "CATEGORIES_AND_COLLECTIONS, none for ALL (the whole catalog); a PRODUCT_CARDS or " +
        "CATEGORIES_AND_COLLECTIONS component with nothing bound matches no products. Each " +
        "list holds up to 500 IDs. " +
        COVERAGE_DESCRIPTION,
      annotations: READ_ONLY,
      inputSchema: {
        id: z.string().describe(BUNDLE_ID_DESCRIPTION),
      },
    },
    async ({ id }) => {
      try {
        const bundle = (await client.call("GetBundleById", { pathParams: { id } })) as {
          components?: BundleComponent[];
        };
        if (!Array.isArray(bundle.components)) return ok(bundle);
        const components: Record<string, unknown>[] = [];
        for (const component of bundle.components) {
          const result: Record<string, unknown> = { ...component };
          if (typeof component.id === "string") {
            const pathParams = { id, component_id: component.id };
            if (component.component_type === "PRODUCT_CARDS") {
              result.cards = withCoverage({
                all: await client.listAll("GetBundleComponentCardIDs", { pathParams }),
              });
            } else if (component.component_type === "CATEGORIES_AND_COLLECTIONS") {
              result.categories = withCoverage({
                all: await client.listAll("GetBundleComponentCategoryIDs", { pathParams }),
              });
              result.collections = withCoverage({
                all: await client.listAll("GetBundleComponentCollectionIDs", { pathParams }),
              });
            }
          }
          components.push(result);
        }
        return ok({ ...bundle, components });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "create_bundle",
    {
      title: "Create bundle",
      description:
        "Create a bundle (набор) together with its components. Required: title, discount " +
        "(integer percent 1-99) and components — each {component_type: ALL (the whole catalog) " +
        "| CATEGORIES_AND_COLLECTIONS | PRODUCT_CARDS, display_sequence, optional min_sum " +
        "(decimal string)}. Optional: description (shown to buyers), type (SINGLE_COMPONENT — " +
        "several units of one component; MULTI_COMPONENT — two or more components), quantity, " +
        "discount_mode (SUM_WITH_ANOTHER_DISCOUNT — applied on top of other discounts; " +
        "DONT_SUM_WITH_ANOTHER_DISCOUNT — applied to the price without them), bundle_dates " +
        "({start_date, optional end_date}), status (ACTIVE|INACTIVE), slug, seo_title, " +
        "seo_description. The spec does not document min_sum and quantity; in the KIT cabinet " +
        "a bundle's condition is a minimum cart amount of its products or a number of items. " +
        "Components are created empty: take their IDs from the response and bind product cards " +
        "or categories/collections with manage_bundle_component_objects. For a safe launch " +
        "create it INACTIVE, bind, verify with get_bundle, then activate with update_bundle. " +
        "Not idempotent: after a timeout, HTTP 429, LIMIT_EXCEEDED or another uncertain " +
        "result, look for the bundle with list_bundles before considering a repeat. " +
        'Call get_operation_schema("CreateBundle") for the exact request shape.',
      inputSchema: {
        bundle: z
          .record(z.unknown())
          .describe(
            "Bundle record matching the CreateBundleRequest schema " +
              '(see get_operation_schema("CreateBundle")). Required: title, discount, components.',
          ),
      },
    },
    async ({ bundle }) => {
      const check = validateRequestBody("CreateBundle", bundle);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("CreateBundle", { body: bundle }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "update_bundle",
    {
      title: "Update bundle",
      description:
        "Update a bundle (plain application/json PATCH): send only the fields to change — " +
        "title, description, discount, discount_mode, bundle_dates, status (ACTIVE|INACTIVE; " +
        "archive with bundle_action), quantity, type, components, slug, seo_title, " +
        "seo_description. Bound cards, categories and collections are not changed by other " +
        "fields — use manage_bundle_component_objects. Sending `components` REPLACES every " +
        "component: the old component IDs and everything bound to them are gone, the new " +
        "components start empty. Read the bindings with get_bundle first and re-bind them to " +
        "the new component IDs afterwards. Returns the updated bundle. " +
        'Call get_operation_schema("UpdateBundle") for the exact request shape.',
      inputSchema: {
        id: z.string().describe(BUNDLE_ID_DESCRIPTION),
        bundle: z
          .record(z.unknown())
          .describe(
            "Fields to update, matching the UpdateBundleRequest schema " +
              '(see get_operation_schema("UpdateBundle")). Must not be empty.',
          ),
      },
    },
    async ({ id, bundle }) => {
      if (Object.keys(bundle).length === 0) {
        return emptyUpdateFailure();
      }
      const check = validateRequestBody("UpdateBundle", bundle);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(await client.call("UpdateBundle", { pathParams: { id }, body: bundle }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "bundle_action",
    {
      title: "Archive or unarchive bundle",
      description:
        "Archive a bundle (soft delete: status becomes ARCHIVED, the discount stops applying, " +
        "the bundle stays restorable) or unarchive it — it comes back INACTIVE, so activate it " +
        "afterwards with update_bundle status ACTIVE. Bundles cannot be deleted. To pause a " +
        "bundle without archiving, set status INACTIVE with update_bundle.",
      inputSchema: {
        id: z.string().describe(BUNDLE_ID_DESCRIPTION),
        action: z.enum(["archive", "unarchive"]).describe("Action to perform."),
      },
    },
    async ({ id, action }) => {
      try {
        const operationId = action === "archive" ? "ArchiveBundle" : "UnarchiveBundle";
        return ok(await client.call(operationId, { pathParams: { id } }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "manage_bundle_component_objects",
    {
      title: "Add or remove bundle component objects",
      description:
        "Bind objects to a bundle component or unbind them (up to 500 IDs per call). The " +
        "component's component_type decides what it takes: PRODUCT_CARDS — product_card_ids " +
        "only; CATEGORIES_AND_COLLECTIONS — category_ids and/or collection_ids; ALL — nothing " +
        "to bind. Never mix cards with categories/collections in one call. Component IDs come " +
        "from the create_bundle response or get_bundle; verify the result with get_bundle.",
      inputSchema: {
        id: z.string().describe(BUNDLE_ID_DESCRIPTION),
        component_id: z.string().describe("Bundle component ID (UUID) from get_bundle."),
        action: z.enum(["add", "remove"]).describe("Whether to bind or unbind the objects."),
        objects: z
          .object({
            product_card_ids: z
              .array(z.string())
              .optional()
              .describe(
                "Product card IDs (UUID) — the variant's product_card_id, not a product or " +
                  "variant ID. PRODUCT_CARDS components only.",
              ),
            category_ids: z
              .array(z.string())
              .optional()
              .describe("Category IDs (UUID) — CATEGORIES_AND_COLLECTIONS components only."),
            collection_ids: z
              .array(z.string())
              .optional()
              .describe("Collection IDs (UUID) — CATEGORIES_AND_COLLECTIONS components only."),
          })
          .describe("Objects to bind or unbind; at least one non-empty list."),
      },
    },
    async ({ id, component_id, action, objects }) => {
      const cardCount = objects.product_card_ids?.length ?? 0;
      const groupCount = (objects.category_ids?.length ?? 0) + (objects.collection_ids?.length ?? 0);
      if (cardCount === 0 && groupCount === 0) {
        return validationFailure(["objects: pass at least one non-empty ID list"]);
      }
      if (cardCount + groupCount > MAX_OBJECTS_PER_CALL) {
        return validationFailure([
          `objects: at most ${MAX_OBJECTS_PER_CALL} IDs per call, got ${cardCount + groupCount}`,
        ]);
      }
      if (cardCount > 0 && groupCount > 0) {
        return validationFailure([
          "objects: send either product_card_ids or category_ids/collection_ids, not both",
        ]);
      }
      const operationId =
        action === "add" ? "AddBundleComponentObjects" : "RemoveBundleComponentObjects";
      const check = validateRequestBody(operationId, objects);
      if (!check.valid) return validationFailure(check.errors);
      try {
        return ok(
          await client.call(operationId, { pathParams: { id, component_id }, body: objects }),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );
}
