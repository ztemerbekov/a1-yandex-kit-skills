import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { KitClient } from "yandex-kit-core";

import { registerBundleTools } from "./bundles.js";

interface RecordedCall {
  url: string;
  init: RequestInit | undefined;
}

/** `routes` maps a URL pathname to the JSON payload it answers; unknown paths get 204. */
async function setup(routes: Record<string, unknown> = {}) {
  const calls: RecordedCall[] = [];
  const client = new KitClient({
    token: "t",
    rps: 1000,
    fetchImpl: (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      const payload = routes[new URL(String(url)).pathname];
      if (payload === undefined) return new Response(null, { status: 204 });
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });
  const server = new McpServer({ name: "test-server", version: "0.0.0" });
  registerBundleTools(server, client);
  const mcp = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return { calls, mcp };
}

function resultText(res: unknown): string {
  return (res as { content: { text: string }[] }).content[0]!.text;
}

function isError(res: unknown): boolean {
  return (res as { isError?: boolean }).isError === true;
}

const VALID_BUNDLE = {
  title: "Кофемашина + кофемолка",
  discount: 10,
  status: "INACTIVE",
  type: "MULTI_COMPONENT",
  components: [
    { component_type: "PRODUCT_CARDS", display_sequence: 1 },
    { component_type: "CATEGORIES_AND_COLLECTIONS", display_sequence: 2, min_sum: "1000.00" },
  ],
};

test("tools/list contains the bundle tools with their annotations", async () => {
  const { mcp } = await setup();
  const { tools } = await mcp.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "bundle_action",
    "create_bundle",
    "get_bundle",
    "list_bundles",
    "manage_bundle_component_objects",
    "update_bundle",
  ]);
  const byName = new Map(tools.map((t) => [t.name, t]));
  assert.equal(byName.get("list_bundles")?.annotations?.readOnlyHint, true);
  assert.equal(byName.get("get_bundle")?.annotations?.readOnlyHint, true);
});

test("list_bundles without status leaves the API default (ACTIVE+INACTIVE) in place", async () => {
  const { calls, mcp } = await setup({ "/v1/bundles": { bundles: [], total_count: 0 } });
  const res = await mcp.callTool({ name: "list_bundles", arguments: {} });
  assert.equal(isError(res), false);
  const url = new URL(calls[0]!.url);
  assert.equal(url.pathname, "/v1/bundles");
  assert.equal(url.searchParams.has("status"), false);
  assert.equal(url.searchParams.has("sort_direction"), false);
  assert.equal(url.searchParams.get("per_page"), "25");
});

test("list_bundles passes status and sort_direction and clamps per_page to 100", async () => {
  const { calls, mcp } = await setup({ "/v1/bundles": { bundles: [], total_count: 0 } });
  await mcp.callTool({
    name: "list_bundles",
    arguments: { status: ["ARCHIVED", "ACTIVE"], sort_direction: "asc", page: 2, per_page: 999 },
  });
  const url = new URL(calls[0]!.url);
  assert.deepEqual(url.searchParams.getAll("status"), ["ARCHIVED", "ACTIVE"]);
  assert.equal(url.searchParams.get("sort_direction"), "asc");
  assert.equal(url.searchParams.get("page"), "2");
  assert.equal(url.searchParams.get("per_page"), "100");
});

test("list_bundles all=true keeps the filters and reports coverage", async () => {
  const { calls, mcp } = await setup({
    "/v1/bundles": { bundles: [{ id: "b1", title: "Set" }], total_count: 1 },
  });
  const res = await mcp.callTool({
    name: "list_bundles",
    arguments: { status: ["ARCHIVED"], all: true },
  });
  const url = new URL(calls[0]!.url);
  assert.deepEqual(url.searchParams.getAll("status"), ["ARCHIVED"]);
  assert.equal(url.searchParams.get("per_page"), "100");
  const data = JSON.parse(resultText(res));
  assert.deepEqual(data.items, [{ id: "b1", title: "Set" }]);
  assert.equal(data.coverage, "complete");
});

test("get_bundle reads the bound objects of each component by its type", async () => {
  const { calls, mcp } = await setup({
    "/v1/bundles/b1": {
      id: "b1",
      title: "Set",
      components: [
        { id: "c-cards", component_type: "PRODUCT_CARDS", display_sequence: 1, min_sum: "0" },
        { id: "c-groups", component_type: "CATEGORIES_AND_COLLECTIONS", display_sequence: 2, min_sum: "0" },
        { id: "c-all", component_type: "ALL", display_sequence: 3, min_sum: "0" },
      ],
    },
    "/v1/bundles/b1/components/c-cards/cards": { product_card_ids: ["card-1"], total_count: 1 },
    "/v1/bundles/b1/components/c-groups/categories": { category_ids: ["cat-1"], total_count: 1 },
    "/v1/bundles/b1/components/c-groups/collections": { collection_ids: [], total_count: 0 },
  });
  const res = await mcp.callTool({ name: "get_bundle", arguments: { id: "b1" } });
  assert.equal(isError(res), false);
  assert.deepEqual(
    calls.map((c) => new URL(c.url).pathname),
    [
      "/v1/bundles/b1",
      "/v1/bundles/b1/components/c-cards/cards",
      "/v1/bundles/b1/components/c-groups/categories",
      "/v1/bundles/b1/components/c-groups/collections",
    ],
  );
  const [cards, groups, all] = JSON.parse(resultText(res)).components;
  assert.deepEqual(cards.cards.items, ["card-1"]);
  assert.equal(cards.cards.coverage, "complete");
  assert.equal(cards.categories, undefined);
  assert.deepEqual(groups.categories.items, ["cat-1"]);
  assert.deepEqual(groups.collections.items, []);
  assert.equal(groups.cards, undefined);
  assert.deepEqual(all, { id: "c-all", component_type: "ALL", display_sequence: 3, min_sum: "0" });
});

test("get_bundle marks a component list cut at 500 IDs as partial", async () => {
  const ids = Array.from({ length: 100 }, (_, i) => `card-${i}`);
  const { mcp } = await setup({
    "/v1/bundles/b1": { id: "b1", components: [{ id: "c1", component_type: "PRODUCT_CARDS" }] },
    "/v1/bundles/b1/components/c1/cards": { product_card_ids: ids, total_count: 700 },
  });
  const res = await mcp.callTool({ name: "get_bundle", arguments: { id: "b1" } });
  const cards = JSON.parse(resultText(res)).components[0].cards;
  assert.equal(cards.received, 500);
  assert.equal(cards.total_count, 700);
  assert.equal(cards.coverage, "partial");
});

test("create_bundle without components fails before the network", async () => {
  const { calls, mcp } = await setup();
  const res = await mcp.callTool({
    name: "create_bundle",
    arguments: { bundle: { title: "Set", discount: 10 } },
  });
  assert.equal(isError(res), true);
  assert.equal(JSON.parse(resultText(res)).code, "LOCAL_VALIDATION_ERROR");
  assert.equal(calls.length, 0);
});

test("create_bundle rejects a discount outside 1-99 before the network", async () => {
  const { calls, mcp } = await setup();
  const res = await mcp.callTool({
    name: "create_bundle",
    arguments: { bundle: { ...VALID_BUNDLE, discount: 100 } },
  });
  assert.equal(isError(res), true);
  assert.equal(calls.length, 0);
});

test("create_bundle POSTs a valid body unchanged", async () => {
  const { calls, mcp } = await setup({ "/v1/bundles": { id: "b1" } });
  const res = await mcp.callTool({ name: "create_bundle", arguments: { bundle: VALID_BUNDLE } });
  assert.equal(isError(res), false);
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/bundles");
  assert.equal(calls[0]!.init?.method, "POST");
  assert.deepEqual(JSON.parse(calls[0]!.init?.body as string), VALID_BUNDLE);
});

test("update_bundle with an empty body fails before the network", async () => {
  const { calls, mcp } = await setup();
  const res = await mcp.callTool({ name: "update_bundle", arguments: { id: "b1", bundle: {} } });
  assert.equal(JSON.parse(resultText(res)).code, "EMPTY_UPDATE_BODY");
  assert.equal(calls.length, 0);
});

test("update_bundle rejects status ARCHIVED — archiving goes through bundle_action", async () => {
  const { calls, mcp } = await setup();
  const res = await mcp.callTool({
    name: "update_bundle",
    arguments: { id: "b1", bundle: { status: "ARCHIVED" } },
  });
  assert.equal(isError(res), true);
  assert.equal(calls.length, 0);
});

test("update_bundle sends a plain application/json PATCH", async () => {
  const { calls, mcp } = await setup({ "/v1/bundles/b1": { id: "b1" } });
  const res = await mcp.callTool({
    name: "update_bundle",
    arguments: { id: "b1", bundle: { status: "ACTIVE" } },
  });
  assert.equal(isError(res), false);
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/bundles/b1");
  assert.equal(calls[0]!.init?.method, "PATCH");
  const headers = calls[0]!.init?.headers as Record<string, string>;
  assert.equal(headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0]!.init?.body as string), { status: "ACTIVE" });
});

test("bundle_action maps archive/unarchive to their POST endpoints", async () => {
  for (const action of ["archive", "unarchive"] as const) {
    const { calls, mcp } = await setup();
    const res = await mcp.callTool({ name: "bundle_action", arguments: { id: "b1", action } });
    assert.deepEqual(JSON.parse(resultText(res)), { ok: true });
    assert.equal(new URL(calls[0]!.url).pathname, `/v1/bundles/b1/${action}`);
    assert.equal(calls[0]!.init?.method, "POST");
  }
});

test("manage_bundle_component_objects add/remove hit the component's objects endpoint", async () => {
  for (const action of ["add", "remove"] as const) {
    const { calls, mcp } = await setup();
    const objects = { category_ids: ["cat-1"], collection_ids: ["col-1"] };
    const res = await mcp.callTool({
      name: "manage_bundle_component_objects",
      arguments: { id: "b1", component_id: "c1", action, objects },
    });
    assert.equal(isError(res), false);
    assert.equal(new URL(calls[0]!.url).pathname, `/v1/bundles/b1/components/c1/objects/${action}`);
    assert.equal(calls[0]!.init?.method, "POST");
    assert.deepEqual(JSON.parse(calls[0]!.init?.body as string), objects);
  }
});

test("manage_bundle_component_objects rejects bad object sets before the network", async () => {
  const cases: Record<string, unknown>[] = [
    {},
    { product_card_ids: [] },
    { product_card_ids: ["card-1"], category_ids: ["cat-1"] },
    { category_ids: Array.from({ length: 501 }, (_, i) => `cat-${i}`) },
  ];
  for (const objects of cases) {
    const { calls, mcp } = await setup();
    const res = await mcp.callTool({
      name: "manage_bundle_component_objects",
      arguments: { id: "b1", component_id: "c1", action: "add", objects },
    });
    assert.equal(isError(res), true, JSON.stringify(objects));
    assert.equal(calls.length, 0);
  }
});
