// E2E test: drives the real stdio MCP server end-to-end against a LIVE store.
// Performs WRITE calls (create category/product/variant, update, archive), so it
// must only ever run against a test store: it refuses to start unless
// YANDEX_KIT_E2E_WRITE=1 is set alongside YANDEX_KIT_TOKEN.
//
// Flow: connect over stdio -> tools/list sanity -> get_store -> create an E2E
// category -> create a product in it -> create a HIDDEN variant (never visible
// on the storefront) -> update its price -> read it back -> change its card's
// slug (bulk_update_card_slugs, read back from relative_link_url) -> similar-products
// settings on its card (none yet -> create + bind the e2e category -> a mode
// change drops the bindings -> delete) -> a webhook subscribed to CART_UPDATED
// (create INACTIVE -> read -> delete) -> an INACTIVE bundle around the e2e
// category (create -> bind -> retitle -> resend components -> archive, listing
// filters, unarchive, archive again; bundles cannot be deleted) -> bulk_update_variants
// rename -> external IDs (set, read, clear) -> an INACTIVE pricing strategy bound to the
// variant (create -> bind -> list objects -> archive; no delete) -> archive the variant
// -> permanently delete it (DeleteVariant is only legal for ARCHIVED variants;
// without this step every run leaves one more card in the merchant UI's
// archive tab, see issue #54) -> archive the category. The product itself
// cannot be deleted or archived (the API has no such operation) but stays
// bound to the archived category only.
//
// Plain CLI — console.log is fine here (not part of the MCP stdio server).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";

const REQUIRED_TOOLS = [
  "get_store",
  "create_category",
  "category_action",
  "create_product",
  "get_product",
  "create_variant",
  "update_variant",
  "get_variant",
  "variant_action",
  "bulk_update_card_slugs",
  "get_similar_cards",
  "set_similar_cards_mode",
  "manage_similar_cards_objects",
  "delete_similar_cards",
  "create_webhook",
  "get_webhook",
  "delete_webhook",
  "list_bundles",
  "get_bundle",
  "create_bundle",
  "update_bundle",
  "bundle_action",
  "manage_bundle_component_objects",
  "bulk_update_variants",
  "get_variant_external_ids",
  "bulk_update_variant_external_ids",
  "create_pricing_strategy",
  "get_pricing_strategy",
  "manage_pricing_strategy_objects",
  "list_pricing_strategy_objects",
  "pricing_strategy_action",
  "kit_request",
];

const TOTAL_STEPS = 28;

const PRICE_INITIAL = "999.00";
const PRICE_UPDATED = "1499.00";

function fatal(message: string): never {
  console.log(message);
  process.exit(1);
}

interface ToolCaller {
  callTool(params: { name: string; arguments: Record<string, unknown> }): Promise<unknown>;
}

class ToolError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Call a tool, unwrap the ok()/fail() JSON payload, throw ToolError on isError. */
async function tool<T = Record<string, unknown>>(
  client: ToolCaller,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const res = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
  };
  const text = res.content?.find((c) => c.type === "text")?.text ?? "";
  if (res.isError) {
    let status: number | undefined;
    try {
      status = (JSON.parse(text) as { status?: number }).status;
    } catch {
      /* non-JSON failure payload */
    }
    throw new ToolError(`${name} failed: ${text}`, status);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ToolError(`${name} returned non-JSON payload: ${text.slice(0, 300)}`);
  }
}

/**
 * Caller-side 429 retry — the client itself never retries mutations (issue #6),
 * so retry decisions live here, and only for steps where a repeat is provably
 * safe: updates that set the same value and idempotent archive actions.
 * Creates are deliberately NOT wrapped.
 */
async function toolRetrying<T = Record<string, unknown>>(
  client: ToolCaller,
  name: string,
  args: Record<string, unknown>,
  attempts = 4,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await tool<T>(client, name, args);
    } catch (err) {
      if (err instanceof ToolError && err.status === 429 && attempt < attempts - 1) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

function assertOk(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

function step(n: number, message: string): void {
  console.log(`[${n}/${TOTAL_STEPS}] ${message}`);
}

/** Resolves when the tool answers 404; any other outcome is a failed expectation. */
async function expectNotFound(
  client: ToolCaller,
  name: string,
  args: Record<string, unknown>,
): Promise<void> {
  try {
    await tool(client, name, args);
  } catch (err) {
    if (err instanceof ToolError && err.status === 404) return;
    throw err;
  }
  throw new Error(`assertion failed: ${name} must answer 404`);
}

/** KIT create/get responses are the entity itself; be lenient about nesting. */
function idOf(entity: Record<string, unknown>, wrapper: string): string {
  const nested = entity[wrapper];
  const source = (
    nested && typeof nested === "object" ? nested : entity
  ) as Record<string, unknown>;
  const id = source.id;
  assertOk(typeof id === "string" && id.length > 0, `${wrapper} response has an id`);
  return id;
}

/**
 * Regression probe for issue #54 (fixed server-side by 2026-10): lists ARCHIVED
 * variants of the e2e product right after its only variant was archived. A
 * stripped filter falls back to the product's default listing, which is empty
 * here, so the just-archived variant is listed only if the filter is honored.
 */
async function archivedFilterListsVariant(
  client: ToolCaller,
  productId: string,
  variantId: string,
): Promise<boolean> {
  const page = await tool<{ variants?: Array<{ id?: unknown }> }>(client, "list_variants", {
    product_id: productId,
    status: ["ARCHIVED"],
    per_page: 100,
  });
  return page.variants?.some((v) => v.id === variantId) ?? false;
}

async function main(): Promise<void> {
  if (!process.env.YANDEX_KIT_TOKEN) {
    fatal("YANDEX_KIT_TOKEN is required.");
  }
  if (process.env.YANDEX_KIT_E2E_WRITE !== "1") {
    fatal(
      "E2E performs WRITE calls on the live store behind the token.\n" +
        "Run it against a TEST store only, and confirm with YANDEX_KIT_E2E_WRITE=1.",
    );
  }

  const serverPath = new URL("../dist/index.js", import.meta.url).pathname;
  const env: Record<string, string> = { ...getDefaultEnvironment() };
  for (const key of [
    "YANDEX_KIT_TOKEN",
    "YANDEX_KIT_BASE_URL",
    "YANDEX_KIT_RPS",
    "YANDEX_KIT_TIMEOUT_MS",
  ]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  // The live edge limiter is stricter than the documented 3 rps in practice
  // (bursts get 429 with a plain-text "limited" body). E2E is in no hurry.
  if (!env.YANDEX_KIT_RPS) env.YANDEX_KIT_RPS = "1";

  const client = new Client({ name: "e2e", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env,
  });
  await client.connect(transport);

  const stamp = new Date().toISOString();
  let categoryId: string | undefined;
  let variantId: string | undefined;
  let productId: string | undefined;
  let similarCardId: string | undefined;
  let webhookId: string | undefined;
  let bundleId: string | undefined;
  let strategyId: string | undefined;
  let failed = false;

  try {
    const { tools } = await client.listTools();
    const names = new Set(tools.map((t) => t.name));
    const missing = REQUIRED_TOOLS.filter((t) => !names.has(t));
    assertOk(missing.length === 0, `tools/list has required tools (missing: ${missing.join(", ")})`);
    step(1, `tools/list: ${tools.length} tools, all required present`);

    const store = await tool(client, "get_store", {});
    step(2, `get_store: id=${store.id ?? "?"} slug=${store.slug ?? "?"}`);

    const category = await tool(client, "create_category", {
      category: { title: `E2E ${stamp}`, is_hidden_in_menu: true },
    });
    categoryId = idOf(category, "category");
    step(3, `create_category: id=${categoryId}`);

    const product = await tool(client, "create_product", {
      product: { category_ids: [categoryId] },
    });
    productId = idOf(product, "product");
    step(4, `create_product: id=${productId}`);

    const productBack = await tool(client, "get_product", { id: productId });
    assertOk(idOf(productBack, "product") === productId, "get_product returns the created product");
    step(5, "get_product: readback OK");

    const variant = await tool(client, "create_variant", {
      variant: {
        name: `E2E Test Item ${stamp}`,
        product_id: productId,
        status: "HIDDEN",
        pricing: { price: PRICE_INITIAL },
      },
    });
    variantId = idOf(variant, "variant");
    step(6, `create_variant: id=${variantId} (HIDDEN, price=${PRICE_INITIAL})`);

    await toolRetrying(client, "update_variant", {
      id: variantId,
      variant: { pricing: { price: PRICE_UPDATED } },
    });
    const variantBack = await tool(client, "get_variant", { id: variantId });
    const pricing = (variantBack.pricing ?? {}) as Record<string, unknown>;
    assertOk(
      Number.parseFloat(String(pricing.price)) === Number.parseFloat(PRICE_UPDATED),
      `updated price readback (${String(pricing.price)} == ${PRICE_UPDATED})`,
    );
    assertOk(variantBack.status === "HIDDEN", "variant stays HIDDEN after update");
    step(7, `update_variant + get_variant: price=${String(pricing.price)}, still HIDDEN`);

    const cardId = variantBack.product_card_id;
    assertOk(typeof cardId === "string" && cardId.length > 0, "variant has a product_card_id");

    // Card slug: the only way to change a card's URL. A mutation, so plain tool()
    // without a 429 retry — the outcome of a failed write is not repeated blindly.
    const slug = `e2e-${Date.now()}`;
    const slugResult = await tool(client, "bulk_update_card_slugs", {
      items: [{ product_card_id: cardId, slug }],
    });
    assertOk(slugResult.ok === true, `bulk_update_card_slugs answers {ok:true} (${JSON.stringify(slugResult)})`);
    const slugBack = await tool(client, "get_variant", { id: variantId });
    // Variant.slug is deprecated: it carries the card slug and follows the change
    // (seen live 2026-12), but the tool description sends agents to relative_link_url,
    // so only that is asserted and Variant.slug is just logged.
    const link = String(slugBack.relative_link_url);
    assertOk(link.includes(`/${slug}-`), `card slug shows up in relative_link_url (${link} has ${slug})`);
    step(8, `bulk_update_card_slugs + get_variant: relative_link_url=${link}, Variant.slug=${String(slugBack.slug)}`);

    // Similar products: the card of the e2e variant, bound to the e2e category.
    await expectNotFound(client, "get_similar_cards", { product_card_id: cardId });
    step(9, "get_similar_cards: a fresh card has no settings (404)");

    await tool(client, "set_similar_cards_mode", {
      product_card_id: cardId,
      action: "create",
      binding_mode: "SELECTED_CATEGORIES_COLLECTIONS",
    });
    similarCardId = cardId;
    await toolRetrying(client, "manage_similar_cards_objects", {
      product_card_id: cardId,
      action: "add",
      objects: { category_ids: [categoryId] },
    });
    const bound = await tool<{ binding_mode?: string; categories?: { items?: unknown[] } }>(
      client,
      "get_similar_cards",
      { product_card_id: cardId },
    );
    assertOk(
      bound.binding_mode === "SELECTED_CATEGORIES_COLLECTIONS",
      `similar-cards mode readback (${String(bound.binding_mode)})`,
    );
    assertOk(
      bound.categories?.items?.includes(categoryId) === true,
      "the e2e category is bound to the similar-cards settings",
    );
    step(10, "set_similar_cards_mode + manage_similar_cards_objects: category bound");

    // Tool descriptions promise that a mode change drops every binding; a
    // change in this live behaviour must fail e2e so the guidance gets updated.
    await toolRetrying(client, "set_similar_cards_mode", {
      product_card_id: cardId,
      action: "update",
      binding_mode: "ALL_VARIANTS",
    });
    await toolRetrying(client, "set_similar_cards_mode", {
      product_card_id: cardId,
      action: "update",
      binding_mode: "SELECTED_CATEGORIES_COLLECTIONS",
    });
    const flipped = await tool<{ categories?: { items?: unknown[] } }>(
      client,
      "get_similar_cards",
      { product_card_id: cardId },
    );
    assertOk(
      flipped.categories?.items?.length === 0,
      `a binding_mode change drops the bound categories (left: ${JSON.stringify(flipped.categories?.items)})`,
    );
    step(11, "set_similar_cards_mode update: a mode change drops the bindings");

    await toolRetrying(client, "delete_similar_cards", { product_card_id: cardId });
    await expectNotFound(client, "get_similar_cards", { product_card_id: cardId });
    similarCardId = undefined;
    step(12, "delete_similar_cards: settings deleted, readback is 404");

    // Webhooks: created INACTIVE, so nothing is ever delivered to the URL.
    const webhook = await tool<{ id?: string; events?: unknown[]; status?: string; secret?: unknown }>(
      client,
      "create_webhook",
      {
        webhook: {
          url: `https://example.com/kit-e2e?run=${encodeURIComponent(stamp)}`,
          events: ["CUSTOMER_CHANGED", "CART_UPDATED"],
        },
      },
    );
    webhookId = idOf(webhook, "webhook");
    assertOk(webhook.events?.includes("CART_UPDATED") === true, "created webhook subscribes to CART_UPDATED");
    assertOk(typeof webhook.secret === "string", "create_webhook returns the one-time secret");
    step(13, `create_webhook: id=${webhookId} status=${String(webhook.status)} (secret not printed)`);

    const webhookBack = await tool<{ events?: unknown[]; status?: string }>(client, "get_webhook", {
      id: webhookId,
    });
    assertOk(webhookBack.events?.includes("CART_UPDATED") === true, "get_webhook keeps CART_UPDATED");
    assertOk(webhookBack.status === "INACTIVE", `new webhook is INACTIVE (${String(webhookBack.status)})`);
    step(14, "get_webhook: CART_UPDATED subscribed, INACTIVE");

    await toolRetrying(client, "delete_webhook", { id: webhookId });
    await expectNotFound(client, "get_webhook", { id: webhookId });
    webhookId = undefined;
    step(15, "delete_webhook: webhook deleted, readback is 404");

    // Bundles: INACTIVE and bound to the hidden e2e category, so no buyer ever gets
    // the discount. Bundles cannot be deleted: each run leaves one ARCHIVED bundle.
    type BundleBack = {
      id?: string;
      title?: string;
      status?: string;
      components?: Array<{ id?: string; categories?: { items?: unknown[] } }>;
    };
    type BundlePage = { bundles?: Array<{ id?: string }> };
    const createdBundle = await tool<BundleBack>(client, "create_bundle", {
      bundle: {
        title: `E2E bundle ${stamp}`,
        discount: 5,
        status: "INACTIVE",
        type: "SINGLE_COMPONENT",
        quantity: 2,
        components: [{ component_type: "CATEGORIES_AND_COLLECTIONS", display_sequence: 1 }],
      },
    });
    bundleId = idOf(createdBundle, "bundle");
    const componentId = createdBundle.components?.[0]?.id;
    assertOk(typeof componentId === "string" && componentId.length > 0, "create_bundle returns the component id");
    assertOk(createdBundle.status === "INACTIVE", `new bundle is INACTIVE (${String(createdBundle.status)})`);
    step(16, `create_bundle: id=${bundleId} component=${componentId}`);

    await toolRetrying(client, "manage_bundle_component_objects", {
      id: bundleId,
      component_id: componentId,
      action: "add",
      objects: { category_ids: [categoryId] },
    });
    const bundleBound = await tool<BundleBack>(client, "get_bundle", { id: bundleId });
    assertOk(
      bundleBound.components?.[0]?.categories?.items?.includes(categoryId) === true,
      "the e2e category is bound to the bundle component",
    );
    step(17, "manage_bundle_component_objects + get_bundle: category bound");

    const retitled = `E2E bundle ${stamp} (renamed)`;
    await toolRetrying(client, "update_bundle", { id: bundleId, bundle: { title: retitled } });
    const afterTitle = await tool<BundleBack>(client, "get_bundle", { id: bundleId });
    assertOk(afterTitle.title === retitled, `update_bundle title readback (${String(afterTitle.title)})`);
    assertOk(afterTitle.components?.[0]?.id === componentId, "a title-only update keeps the component id");
    assertOk(
      afterTitle.components?.[0]?.categories?.items?.includes(categoryId) === true,
      "a title-only update keeps the bound category",
    );
    step(18, "update_bundle title: component and its binding kept");

    // Tool descriptions promise that resending `components` replaces them, IDs and
    // bindings included; a change in this live behaviour must fail e2e.
    await tool(client, "update_bundle", {
      id: bundleId,
      bundle: { components: [{ component_type: "CATEGORIES_AND_COLLECTIONS", display_sequence: 1 }] },
    });
    const afterComponents = await tool<BundleBack>(client, "get_bundle", { id: bundleId });
    const resent = afterComponents.components ?? [];
    assertOk(resent.length === 1, `resent components readback (${resent.length} component(s))`);
    assertOk(resent[0]?.id !== componentId, "resending components issues new component IDs");
    assertOk(
      resent[0]?.categories?.items?.length === 0,
      `resending components drops the bindings (left: ${JSON.stringify(resent[0]?.categories?.items)})`,
    );
    step(19, "update_bundle components: components replaced, bindings dropped");

    const listedBefore = await tool<BundlePage>(client, "list_bundles", { per_page: 100 });
    assertOk(
      listedBefore.bundles?.some((b) => b.id === bundleId) === true,
      "list_bundles without status lists the INACTIVE bundle",
    );
    await toolRetrying(client, "bundle_action", { id: bundleId, action: "archive" });
    const archivedBundle = await tool<BundleBack>(client, "get_bundle", { id: bundleId });
    assertOk(archivedBundle.status === "ARCHIVED", `archived bundle status (${String(archivedBundle.status)})`);
    const listedDefault = await tool<BundlePage>(client, "list_bundles", { per_page: 100 });
    assertOk(
      listedDefault.bundles?.some((b) => b.id === bundleId) !== true,
      "list_bundles without status omits ARCHIVED bundles",
    );
    const listedArchived = await tool<BundlePage>(client, "list_bundles", {
      status: ["ARCHIVED"],
      per_page: 100,
    });
    assertOk(
      listedArchived.bundles?.some((b) => b.id === bundleId) === true,
      "list_bundles status=ARCHIVED lists the archived bundle",
    );
    step(20, "bundle_action archive: ARCHIVED, only the ARCHIVED filter lists it");

    await toolRetrying(client, "bundle_action", { id: bundleId, action: "unarchive" });
    const restored = await tool<BundleBack>(client, "get_bundle", { id: bundleId });
    assertOk(restored.status === "INACTIVE", `unarchive restores INACTIVE (${String(restored.status)})`);
    await toolRetrying(client, "bundle_action", { id: bundleId, action: "archive" });
    step(21, "bundle_action unarchive: back as INACTIVE, archived again");

    const bulkName = `E2E Bulk ${stamp}`;
    const bulkResult = await tool(client, "bulk_update_variants", {
      items: [{ id: variantId, name: bulkName }],
    });
    assertOk(bulkResult.ok === true, `bulk_update_variants answers {ok:true} (${JSON.stringify(bulkResult)})`);
    const renamed = await tool(client, "get_variant", { id: variantId });
    assertOk(renamed.name === bulkName, `bulk_update_variants name readback (${String(renamed.name)})`);
    assertOk(renamed.status === "HIDDEN", "variant stays HIDDEN after bulk update");
    step(22, "bulk_update_variants + get_variant: renamed, still HIDDEN");

    type ExternalIds = { external_ids?: Array<{ system_type?: string; external_id?: string }> };
    const externalId = `e2e-${Date.now()}`;
    const setIds = await tool<{ items?: Array<{ status?: string }> }>(client, "bulk_update_variant_external_ids", {
      items: [{ variant_id: variantId, external_ids: [{ system_type: "external_store", external_id: externalId }] }],
    });
    assertOk(setIds.items?.[0]?.status === "applied", `external ID set is applied (${JSON.stringify(setIds)})`);
    const idsBack = await tool<ExternalIds>(client, "get_variant_external_ids", { id: variantId });
    assertOk(
      idsBack.external_ids?.some((e) => e.system_type === "external_store" && e.external_id === externalId) === true,
      `external ID readback (${JSON.stringify(idsBack)})`,
    );
    await tool(client, "bulk_update_variant_external_ids", {
      items: [{ variant_id: variantId, external_ids: [{ system_type: "external_store", external_id: null }] }],
    });
    const idsCleared = await tool<ExternalIds>(client, "get_variant_external_ids", { id: variantId });
    assertOk(
      idsCleared.external_ids?.some((e) => e.system_type === "external_store") !== true,
      `null clears the external ID (${JSON.stringify(idsCleared)})`,
    );
    step(23, "bulk_update_variant_external_ids: set, read back, cleared by null");

    // Pricing strategy: INACTIVE and bound only to the hidden e2e variant, so no price
    // ever moves. Strategies cannot be deleted: each run leaves one ARCHIVED strategy.
    const strategy = await tool<{ id?: string; status?: string }>(client, "create_pricing_strategy", {
      strategy: {
        title: `E2E strategy ${stamp}`,
        value: { value: "5", type: "PERCENT" },
        dates: { start_date: new Date().toISOString() },
        status: "INACTIVE",
        binding_mode: "SELECTED_VARIANTS",
        effect_direction: "SUBTRACT",
        price_index_sources: ["ozon"],
      },
    });
    strategyId = idOf(strategy, "strategy");
    assertOk(strategy.status === "INACTIVE", `new strategy is INACTIVE (${String(strategy.status)})`);
    step(24, `create_pricing_strategy: id=${strategyId}`);

    await toolRetrying(client, "manage_pricing_strategy_objects", {
      id: strategyId,
      action: "add",
      objects: { product_variant_ids: [variantId] },
    });
    const strategyVariants = await tool<{ items?: unknown[] }>(client, "list_pricing_strategy_objects", {
      id: strategyId,
      type: "variants",
      all: true,
    });
    assertOk(
      strategyVariants.items?.includes(variantId) === true,
      `variant bound to the strategy ()`,
    );
    await toolRetrying(client, "pricing_strategy_action", { id: strategyId, action: "archive" });
    const archivedStrategy = await tool<{ status?: string }>(client, "get_pricing_strategy", { id: strategyId });
    assertOk(
      archivedStrategy.status === "ARCHIVED",
      `archived strategy status (${String(archivedStrategy.status)})`,
    );
    step(25, "manage_pricing_strategy_objects + pricing_strategy_action: variant bound, archived");
  } catch (err) {
    failed = true;
    console.log(err instanceof Error ? err.message : String(err));
  } finally {
    // Cleanup always runs; each step reports but never masks the test failure.
    if (webhookId) {
      try {
        await toolRetrying(client, "delete_webhook", { id: webhookId });
        console.log("cleanup: webhook deleted");
      } catch (err) {
        failed = true;
        console.log(`cleanup: webhook delete failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (bundleId) {
      // Re-read instead of trusting a flag: an archive or unarchive whose response was
      // lost may still have been applied.
      try {
        const left = await tool<{ status?: string }>(client, "get_bundle", { id: bundleId });
        if (left.status !== "ARCHIVED") {
          await toolRetrying(client, "bundle_action", { id: bundleId, action: "archive" });
          console.log(`cleanup: bundle archived (was ${String(left.status)})`);
        }
      } catch (err) {
        failed = true;
        console.log(`cleanup: bundle archive failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (strategyId) {
      try {
        const left = await tool<{ status?: string }>(client, "get_pricing_strategy", { id: strategyId });
        if (left.status !== "ARCHIVED") {
          await toolRetrying(client, "pricing_strategy_action", { id: strategyId, action: "archive" });
          console.log(`cleanup: pricing strategy archived (was ${String(left.status)})`);
        }
      } catch (err) {
        failed = true;
        console.log(`cleanup: pricing strategy archive failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (similarCardId) {
      try {
        await toolRetrying(client, "delete_similar_cards", { product_card_id: similarCardId });
        console.log("cleanup: similar-cards settings deleted");
      } catch (err) {
        failed = true;
        console.log(`cleanup: similar-cards delete failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    let variantArchived = false;
    if (variantId) {
      try {
        await toolRetrying(client, "variant_action", { id: variantId, action: "archive" });
        const archived = await tool(client, "get_variant", { id: variantId });
        assertOk(archived.status === "ARCHIVED", "variant is ARCHIVED after archive");
        variantArchived = true;
        step(26, "variant_action: variant archived");
      } catch (err) {
        failed = true;
        console.log(`cleanup: variant archive failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (variantId && variantArchived && productId) {
      // list_variants trusts the ARCHIVED filter since the issue #54 guardrail was
      // removed, so a regression must fail e2e. The delete below runs either way.
      try {
        const listed = await archivedFilterListsVariant(client, productId, variantId);
        assertOk(listed, "list_variants status=ARCHIVED lists the just-archived variant (issue #54)");
        console.log("archived-filter: honored — the just-archived variant is listed");
      } catch (err) {
        failed = true;
        console.log(`archived-filter: REGRESSION — ${err instanceof Error ? err.message : err}`);
      }
    }
    if (variantId && variantArchived) {
      // Permanent delete is only legal for ARCHIVED variants; without it every
      // run leaves one more card in the merchant UI's archive tab (issue #54).
      try {
        await tool(client, "kit_request", {
          operation_id: "DeleteVariant",
          path_params: { id: variantId },
        });
        let readBack: unknown;
        try {
          readBack = await tool(client, "get_variant", { id: variantId });
        } catch (err) {
          assertOk(
            err instanceof ToolError && err.status === 404,
            `get_variant after delete returns 404 (got: ${err instanceof Error ? err.message : err})`,
          );
        }
        assertOk(readBack === undefined, "deleted variant must not be readable");
        step(27, "kit_request DeleteVariant: variant deleted, readback is 404");
      } catch (err) {
        failed = true;
        console.log(`cleanup: variant delete failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (categoryId) {
      try {
        await toolRetrying(client, "category_action", {
          id: categoryId,
          action: "archive",
          archive_variants: true,
        });
        step(28, "category_action: category archived");
      } catch (err) {
        failed = true;
        console.log(`cleanup: category archive failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    await client.close();
  }

  if (failed) {
    fatal("e2e FAILED");
  }
  console.log("e2e OK (product remains by design: the API has no product delete/archive)");
}

main().catch((err) => {
  console.log(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
