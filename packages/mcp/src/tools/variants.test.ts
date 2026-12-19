import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { KitClient } from "yandex-kit-core";

import { registerVariantTools } from "./variants.js";

interface RecordedCall {
  url: string;
  init: RequestInit | undefined;
}

/**
 * `payload` may be a function of the 0-based call index and the request URL,
 * to vary responses per call (by order, or by endpoint when a tool fans out).
 */
async function setup(payload: unknown = { ok: true }, status = 200) {
  const calls: RecordedCall[] = [];
  const client = new KitClient({
    token: "t",
    rps: 1000,
    fetchImpl: (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      const body =
        typeof payload === "function" ? payload(calls.length - 1, String(url)) : payload;
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });
  const server = new McpServer({ name: "test-server", version: "0.0.0" });
  registerVariantTools(server, client);
  const mcp = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return { calls, mcp };
}

function resultText(res: unknown): string {
  return (res as { content: { text: string }[] }).content[0]!.text;
}

test("list_variants passes page and filters through, clamps per_page to 100", async () => {
  const { calls, mcp } = await setup({ variants: [], total_count: 0 });
  const res = await mcp.callTool({
    name: "list_variants",
    arguments: { page: 3, per_page: 999, product_id: "prod-1", status: ["PUBLISHED"] },
  });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.equal(calls.length, 1);
  const url = new URL(calls[0]!.url);
  assert.equal(url.pathname, "/v1/variants");
  assert.equal(url.searchParams.get("page"), "3");
  assert.equal(url.searchParams.get("per_page"), "100");
  assert.equal(url.searchParams.get("product_id"), "prod-1");
  assert.deepEqual(url.searchParams.getAll("status"), ["PUBLISHED"]);
});

test("get_variant hits /v1/variants/{id}", async () => {
  const { calls, mcp } = await setup({ id: "v1" });
  await mcp.callTool({ name: "get_variant", arguments: { id: "v-42" } });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/variants/v-42");
  assert.equal(calls[0]!.init?.method, "GET");
});

test("create_variant with invalid body fails without any network call", async () => {
  const { calls, mcp } = await setup();
  // CreateVariantRequest requires both name and product_id.
  const res = await mcp.callTool({
    name: "create_variant",
    arguments: { variant: { name: "T-shirt" } },
  });
  assert.equal((res as { isError?: boolean }).isError, true);
  assert.equal(JSON.parse(resultText(res)).code, "LOCAL_VALIDATION_ERROR");
  assert.equal(calls.length, 0);
});

test("create_variant with a minimal valid body performs the request", async () => {
  const { calls, mcp } = await setup({ id: "v1" });
  const variant = { name: "T-shirt", product_id: "019b21d9-c5d9-777d-80bd-d67c664bc6d9" };
  const res = await mcp.callTool({ name: "create_variant", arguments: { variant } });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/variants");
  assert.equal(calls[0]!.init?.method, "POST");
  const headers = calls[0]!.init?.headers as Record<string, string>;
  assert.equal(headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0]!.init?.body as string), variant);
});

test("update_variant with an empty body fails without any network call", async () => {
  const { calls, mcp } = await setup();
  const res = await mcp.callTool({ name: "update_variant", arguments: { id: "v1", variant: {} } });
  assert.equal((res as { isError?: boolean }).isError, true);
  assert.equal(JSON.parse(resultText(res)).code, "EMPTY_UPDATE_BODY");
  assert.equal(calls.length, 0);
});

test("update_variant sends application/merge-patch+json", async () => {
  const { calls, mcp } = await setup({ id: "v1" });
  const res = await mcp.callTool({
    name: "update_variant",
    arguments: { id: "v1", variant: { name: "Renamed" } },
  });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/variants/v1");
  assert.equal(calls[0]!.init?.method, "PATCH");
  const headers = calls[0]!.init?.headers as Record<string, string>;
  assert.equal(headers["Content-Type"], "application/merge-patch+json");
});

test("variant_action archive hits /v1/variants/{id}/archive", async () => {
  const { calls, mcp } = await setup();
  const res = await mcp.callTool({ name: "variant_action", arguments: { id: "v1", action: "archive" } });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/variants/v1/archive");
  assert.equal(calls[0]!.init?.method, "POST");
});

test("variant_action unarchive hits /v1/variants/{id}/unarchive", async () => {
  const { calls, mcp } = await setup();
  await mcp.callTool({ name: "variant_action", arguments: { id: "v1", action: "unarchive" } });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/variants/v1/unarchive");
});

// Status-filter guard: the KIT API once stripped ARCHIVED from the status
// filter and returned the default listing (issue #54, fixed server-side by
// 2026-10). Out-of-filter items are still rejected as a free regression guard;
// everything else is trusted without extra calls.

test("list_variants fails with STATUS_FILTER_IGNORED when the response has statuses outside the filter", async () => {
  const { calls, mcp } = await setup({
    variants: [
      { id: "v1", status: "PUBLISHED" },
      { id: "v2", status: "HIDDEN" },
    ],
    total_count: 2,
  });
  const res = await mcp.callTool({ name: "list_variants", arguments: { status: ["ARCHIVED"] } });
  assert.equal((res as { isError?: boolean }).isError, true);
  assert.equal(JSON.parse(resultText(res)).code, "STATUS_FILTER_IGNORED");
  assert.equal(calls.length, 1);
});

test("list_variants returns an empty archive as is, with no probe call", async () => {
  const { calls, mcp } = await setup({ variants: [], total_count: 0 });
  const res = await mcp.callTool({
    name: "list_variants",
    arguments: { product_id: "prod-P", status: ["ARCHIVED"] },
  });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.deepEqual(JSON.parse(resultText(res)).variants, []);
  assert.equal(calls.length, 1);
  assert.deepEqual(new URL(calls[0]!.url).searchParams.getAll("status"), ["ARCHIVED"]);
});

test("list_variants returns an empty later ARCHIVED page as is", async () => {
  const { calls, mcp } = await setup({ variants: [], total_count: 5 });
  const res = await mcp.callTool({
    name: "list_variants",
    arguments: { status: ["ARCHIVED"], page: 2 },
  });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.equal(calls.length, 1);
});

test("list_variants trusts a mixed filter even when no archived item comes back", async () => {
  const { calls, mcp } = await setup({
    variants: [{ id: "v1", status: "PUBLISHED" }],
    total_count: 1,
  });
  const res = await mcp.callTool({
    name: "list_variants",
    arguments: { status: ["PUBLISHED", "ARCHIVED"] },
  });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.equal(JSON.parse(resultText(res)).variants.length, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(new URL(calls[0]!.url).searchParams.getAll("status"), [
    "PUBLISHED",
    "ARCHIVED",
  ]);
});

test("list_variants passes archived variants through", async () => {
  const { calls, mcp } = await setup({
    variants: [{ id: "v1", status: "ARCHIVED" }],
    total_count: 1,
  });
  const res = await mcp.callTool({ name: "list_variants", arguments: { status: ["ARCHIVED"] } });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.equal(JSON.parse(resultText(res)).variants[0].status, "ARCHIVED");
  assert.equal(calls.length, 1);
});

test("list_variants all=true also detects an ignored status filter", async () => {
  const { mcp } = await setup({ variants: [{ id: "v1", status: "PUBLISHED" }] });
  const res = await mcp.callTool({
    name: "list_variants",
    arguments: { all: true, status: ["ARCHIVED"] },
  });
  assert.equal((res as { isError?: boolean }).isError, true);
  assert.equal(JSON.parse(resultText(res)).code, "STATUS_FILTER_IGNORED");
});

test("variant_action rejects an invalid action value", async () => {
  const { calls, mcp } = await setup();
  let errored = false;
  try {
    const res = await mcp.callTool({ name: "variant_action", arguments: { id: "v1", action: "delete" } });
    errored = (res as { isError?: boolean }).isError === true;
  } catch {
    errored = true; // zod input validation surfaces as a protocol error
  }
  assert.equal(errored, true);
  assert.equal(calls.length, 0);
});

test("bulk_update_prices POSTs the batch to /v1/variants/prices/bulk_update", async () => {
  const { calls, mcp } = await setup({});
  const res = await mcp.callTool({
    name: "bulk_update_prices",
    arguments: {
      items: [
        { variant_id: "v1", price: "1000.00" },
        { variant_id: "v2", price: "900", manual_discount_price: null },
      ],
    },
  });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/variants/prices/bulk_update");
  assert.equal(calls[0]!.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), {
    items: [
      { variant_id: "v1", price: "1000.00" },
      { variant_id: "v2", price: "900", manual_discount_price: null },
    ],
  });
});

test("bulk_update_prices stringifies numeric prices the API only accepts as decimals", async () => {
  const { calls, mcp } = await setup({});
  const res = await mcp.callTool({
    name: "bulk_update_prices",
    arguments: { items: [{ variant_id: "v1", price: 1000, manual_discount_price: 899.5 }] },
  });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), {
    items: [{ variant_id: "v1", price: "1000", manual_discount_price: "899.5" }],
  });
});

test("bulk_update_prices omits price keys that were not provided", async () => {
  const { calls, mcp } = await setup({});
  await mcp.callTool({
    name: "bulk_update_prices",
    arguments: { items: [{ variant_id: "v1", manual_discount_price: "10" }] },
  });
  const body = JSON.parse(String(calls[0]!.init?.body));
  assert.deepEqual(Object.keys(body.items[0]), ["variant_id", "manual_discount_price"]);
});

test("bulk_update_prices rejects a repeated variant before the network call", async () => {
  const { calls, mcp } = await setup({});
  const res = await mcp.callTool({
    name: "bulk_update_prices",
    arguments: {
      items: [
        { variant_id: "v1", price: "1" },
        { variant_id: "v1", price: "2" },
      ],
    },
  });
  assert.equal((res as { isError?: boolean }).isError, true);
  const payload = JSON.parse(resultText(res));
  assert.equal(payload.code, "DUPLICATE_VARIANT_ID");
  assert.match(payload.error, /v1/);
  assert.equal(calls.length, 0);
});

test("bulk_update_prices surfaces the per-item errors of a rejected batch", async () => {
  const itemError = { variant_id: "v2", code: "VARIANT_ARCHIVED", message: "Товар архивирован" };
  const { calls, mcp } = await setup(
    { code: "VALIDATION_ERROR", message: "Bulk failed", trace_id: "tr-2", errors: [itemError] },
    400,
  );
  const res = await mcp.callTool({
    name: "bulk_update_prices",
    arguments: { items: [{ variant_id: "v2", price: "1" }] },
  });
  assert.equal((res as { isError?: boolean }).isError, true);
  const payload = JSON.parse(resultText(res));
  assert.equal(payload.code, "VALIDATION_ERROR");
  assert.equal(payload.status, 400);
  assert.deepEqual(payload.errors, [itemError]);
  assert.equal(calls.length, 1);
});

test("bulk_update_prices rejects an empty batch before the network call", async () => {
  // .min(1) on the zod array rejects at the protocol layer, before the handler.
  const { calls, mcp } = await setup({});
  let errored = false;
  try {
    const res = await mcp.callTool({ name: "bulk_update_prices", arguments: { items: [] } });
    errored = (res as { isError?: boolean }).isError === true;
  } catch {
    errored = true; // zod input validation surfaces as a protocol error
  }
  assert.equal(errored, true);
  assert.equal(calls.length, 0);
});

test("bulk_update_prices rejects a batch above the 5000-item cap before the network call", async () => {
  // .max(5000) rejects oversized input before the O(n) duplicate scan runs.
  const { calls, mcp } = await setup({});
  const items = Array.from({ length: 5001 }, (_, i) => ({ variant_id: `v${i}`, price: "1" }));
  let errored = false;
  try {
    const res = await mcp.callTool({ name: "bulk_update_prices", arguments: { items } });
    errored = (res as { isError?: boolean }).isError === true;
  } catch {
    errored = true; // zod input validation surfaces as a protocol error
  }
  assert.equal(errored, true);
  assert.equal(calls.length, 0);
});

/** Store read + variant listing, keyed by path so ordering cannot skew the test. */
function linkPayloads(variants: unknown[], b2cUrl: unknown = "https://kit1234.kit.yandex.ru") {
  return (index: number, url?: string) =>
    String(url).includes("/v1/store")
      ? { id: "s1", slug: "kit1234", b2c_url: b2cUrl }
      : { variants, total_count: variants.length };
}

test("list_variant_links joins relative_link_url onto the store's b2c_url", async () => {
  const variants = [
    { id: "v1", name: "T-shirt", relative_link_url: "/products/t-shirt-100000?variant=100001" },
    { id: "v2", name: "Cap", relative_link_url: "/products/cap-100002?variant=100003" },
  ];
  const { calls, mcp } = await setup(linkPayloads(variants));
  const res = await mcp.callTool({
    name: "list_variant_links",
    arguments: { product_id: "prod-1", per_page: 50 },
  });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  const data = JSON.parse(resultText(res));
  assert.equal(data.b2c_url, "https://kit1234.kit.yandex.ru");
  assert.deepEqual(data.links, [
    {
      variant_id: "v1",
      name: "T-shirt",
      url: "https://kit1234.kit.yandex.ru/products/t-shirt-100000?variant=100001",
    },
    {
      variant_id: "v2",
      name: "Cap",
      url: "https://kit1234.kit.yandex.ru/products/cap-100002?variant=100003",
    },
  ]);
  // The coverage envelope survives, the raw variant records do not.
  assert.equal(data.coverage, "complete");
  assert.equal(data.received, 2);
  assert.equal(data.pages_read, 1);
  assert.equal(data.variants, undefined);
  assert.equal(calls.length, 2);
  const paths = calls.map((call) => new URL(call.url).pathname).sort();
  assert.deepEqual(paths, ["/v1/store", "/v1/variants"]);
  const listing = calls.find((call) => new URL(call.url).pathname === "/v1/variants")!;
  const query = new URL(listing.url).searchParams;
  assert.equal(query.get("product_id"), "prod-1");
  assert.equal(query.get("per_page"), "50");
});

test("list_variant_links reports a variant without a link as url:null", async () => {
  const variants = [{ id: "v1", name: "No link" }];
  const { mcp } = await setup(linkPayloads(variants));
  const res = await mcp.callTool({ name: "list_variant_links", arguments: {} });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.deepEqual(JSON.parse(resultText(res)).links, [
    { variant_id: "v1", name: "No link", url: null },
  ]);
});

test("list_variant_links fails instead of guessing when the store has no b2c_url", async () => {
  const { mcp } = await setup(linkPayloads([{ id: "v1", relative_link_url: "/products/x" }], null));
  const res = await mcp.callTool({ name: "list_variant_links", arguments: {} });
  assert.equal((res as { isError?: boolean }).isError, true);
  assert.equal(JSON.parse(resultText(res)).code, "STORE_URL_UNAVAILABLE");
});

const V1 = "019b21d9-c5d9-777d-80bd-d67c664bc6a1";
const V2 = "019b21d9-c5d9-777d-80bd-d67c664bc6a2";

test("bulk_update_variants POSTs a plain JSON batch to /v1/variants/bulk_update", async () => {
  const { calls, mcp } = await setup({});
  const items = [{ id: V1, name: "A" }, { id: V2, sort_weight: 10 }];
  await mcp.callTool({ name: "bulk_update_variants", arguments: { items } });
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/variants/bulk_update");
  assert.equal(new Headers(calls[0]!.init?.headers).get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), { items });
});

test("bulk_update_variants rejects a repeated id before the network call", async () => {
  const { calls, mcp } = await setup({});
  const res = await mcp.callTool({
    name: "bulk_update_variants",
    arguments: { items: [{ id: V1, name: "A" }, { id: V1, name: "B" }] },
  });
  assert.equal(JSON.parse(resultText(res)).code, "DUPLICATE_VARIANT_ID");
  assert.equal(calls.length, 0);
});

test("bulk_create_variants POSTs to /v1/variants/bulk_create", async () => {
  const { calls, mcp } = await setup({ items: [{ id: V1 }] });
  await mcp.callTool({
    name: "bulk_create_variants",
    arguments: { items: [{ product_id: V2, name: "A", pricing: { price: "10" } }] },
  });
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/variants/bulk_create");
});

test("get_variant_external_ids reads /v1/variants/{id}/external_ids", async () => {
  const { calls, mcp } = await setup({ external_ids: [] });
  await mcp.callTool({ name: "get_variant_external_ids", arguments: { id: V1 } });
  assert.equal(new URL(calls[0]!.url).pathname, `/v1/variants/${V1}/external_ids`);
});

test("bulk_update_variant_external_ids keeps null (unlink) in the body", async () => {
  const { calls, mcp } = await setup({ items: [{ index: 0, variant_id: V1, status: "applied" }] });
  const items = [
    {
      variant_id: V1,
      external_ids: [
        { system_type: "1C", external_id: "00-123" },
        { system_type: "moysklad", external_id: null },
      ],
    },
  ];
  await mcp.callTool({ name: "bulk_update_variant_external_ids", arguments: { items } });
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/variants/external_ids/bulk_update");
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), { items });
});

test("bulk_update_variant_external_ids rejects a system repeated for one variant", async () => {
  const { calls, mcp } = await setup({});
  const res = await mcp.callTool({
    name: "bulk_update_variant_external_ids",
    arguments: {
      items: [
        {
          variant_id: V1,
          external_ids: [
            { system_type: "1C", external_id: "a" },
            { system_type: "1C", external_id: "b" },
          ],
        },
      ],
    },
  });
  assert.equal(JSON.parse(resultText(res)).code, "DUPLICATE_SYSTEM_TYPE");
  assert.equal(calls.length, 0);
});

test("bulk_update_variant_external_ids surfaces per-position results of a 409", async () => {
  const items = [
    { index: 0, variant_id: V1, status: "error", errors: [{ system_type: "1C", code: "EXTERNAL_ID_CONFLICT", message: "taken" }] },
    { index: 1, variant_id: V2, status: "not_applied" },
  ];
  const { mcp } = await setup({ code: "CONFLICT", message: "conflict", items }, 409);
  const res = await mcp.callTool({
    name: "bulk_update_variant_external_ids",
    arguments: {
      items: [
        { variant_id: V1, external_ids: [{ system_type: "1C", external_id: "a" }] },
        { variant_id: V2, external_ids: [{ system_type: "1C", external_id: "b" }] },
      ],
    },
  });
  const payload = JSON.parse(resultText(res));
  assert.equal(payload.status, 409);
  assert.deepEqual(payload.items, items);
});
