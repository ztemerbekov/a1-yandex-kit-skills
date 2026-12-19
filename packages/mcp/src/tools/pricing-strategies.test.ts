import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { KitClient } from "yandex-kit-core";

import { registerPricingStrategyTools } from "./pricing-strategies.js";

interface RecordedCall {
  url: string;
  init: RequestInit | undefined;
}

async function setup(payload: unknown = null) {
  const calls: RecordedCall[] = [];
  const client = new KitClient({
    token: "t",
    rps: 1000,
    fetchImpl: (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (payload === null) return new Response(null, { status: 204 });
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });
  const server = new McpServer({ name: "test-server", version: "0.0.0" });
  registerPricingStrategyTools(server, client);
  const mcp = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return { calls, mcp };
}

function result(res: unknown): { isError?: boolean; data: Record<string, unknown> } {
  const r = res as { isError?: boolean; content: { text: string }[] };
  return { isError: r.isError, data: JSON.parse(r.content[0]!.text) };
}

const ID = "019b21d9-c5d9-777d-80bd-d67c664bc6f1";
const VALID = {
  title: "Ниже Ozon на 5%",
  value: { value: "5", type: "PERCENT" },
  dates: { start_date: "2027-01-01T00:00:00Z" },
  status: "INACTIVE",
  binding_mode: "SELECTED_VARIANTS",
  effect_direction: "SUBTRACT",
  price_index_sources: ["ozon"],
};

test("list_pricing_strategies leaves the default status set to the API", async () => {
  const { calls, mcp } = await setup({ strategies: [], total_count: 0 });
  await mcp.callTool({ name: "list_pricing_strategies", arguments: {} });
  const url = new URL(calls[0]!.url);
  assert.equal(url.pathname, "/v1/pricing-strategies");
  assert.equal(url.searchParams.has("status"), false);
});

test("list_pricing_strategies passes the ARCHIVED filter", async () => {
  const { calls, mcp } = await setup({ strategies: [], total_count: 0 });
  await mcp.callTool({ name: "list_pricing_strategies", arguments: { status: ["ARCHIVED"] } });
  assert.deepEqual(new URL(calls[0]!.url).searchParams.getAll("status"), ["ARCHIVED"]);
});

test("list_pricing_strategy_objects reads the endpoint of the requested object type", async () => {
  const { calls, mcp } = await setup({ category_ids: [], total_count: 0 });
  await mcp.callTool({ name: "list_pricing_strategy_objects", arguments: { id: ID, type: "categories" } });
  assert.equal(new URL(calls[0]!.url).pathname, `/v1/pricing-strategies/${ID}/categories`);
});

test("create_pricing_strategy validates before the network and POSTs a valid body", async () => {
  const { calls, mcp } = await setup({ id: ID });
  const bad = result(
    await mcp.callTool({
      name: "create_pricing_strategy",
      arguments: { strategy: { ...VALID, price_index_sources: ["avito"] } },
    }),
  );
  assert.equal(bad.isError, true);
  assert.equal(calls.length, 0);

  await mcp.callTool({ name: "create_pricing_strategy", arguments: { strategy: VALID } });
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/pricing-strategies");
  assert.equal(calls[0]!.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), VALID);
});

test("update_pricing_strategy refuses an empty body and PATCHes the status", async () => {
  const { calls, mcp } = await setup({ id: ID });
  const empty = result(await mcp.callTool({ name: "update_pricing_strategy", arguments: { id: ID, strategy: {} } }));
  assert.equal(empty.data.code, "EMPTY_UPDATE_BODY");
  assert.equal(calls.length, 0);
  await mcp.callTool({ name: "update_pricing_strategy", arguments: { id: ID, strategy: { status: "ACTIVE" } } });
  assert.equal(calls[0]!.init?.method, "PATCH");
  assert.equal(new URL(calls[0]!.url).pathname, `/v1/pricing-strategies/${ID}`);
});

test("pricing_strategy_action hits archive and unarchive", async () => {
  const { calls, mcp } = await setup();
  await mcp.callTool({ name: "pricing_strategy_action", arguments: { id: ID, action: "archive" } });
  await mcp.callTool({ name: "pricing_strategy_action", arguments: { id: ID, action: "unarchive" } });
  assert.deepEqual(
    calls.map((c) => new URL(c.url).pathname),
    [`/v1/pricing-strategies/${ID}/archive`, `/v1/pricing-strategies/${ID}/unarchive`],
  );
});

test("manage_pricing_strategy_objects refuses variants mixed with categories, sends a clean batch", async () => {
  const { calls, mcp } = await setup();
  const mixed = result(
    await mcp.callTool({
      name: "manage_pricing_strategy_objects",
      arguments: { id: ID, action: "add", objects: { product_variant_ids: [ID], category_ids: [ID] } },
    }),
  );
  assert.equal(mixed.isError, true);
  const none = result(
    await mcp.callTool({ name: "manage_pricing_strategy_objects", arguments: { id: ID, action: "add", objects: {} } }),
  );
  assert.equal(none.isError, true);
  assert.equal(calls.length, 0);

  await mcp.callTool({
    name: "manage_pricing_strategy_objects",
    arguments: { id: ID, action: "remove", objects: { category_ids: [ID] } },
  });
  assert.equal(new URL(calls[0]!.url).pathname, `/v1/pricing-strategies/${ID}/objects/remove`);
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), { category_ids: [ID] });
});
