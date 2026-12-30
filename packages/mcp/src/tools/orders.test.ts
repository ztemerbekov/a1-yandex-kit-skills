import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { KitClient } from "yandex-kit-core";

import { registerOrderTools } from "./orders.js";

interface RecordedCall {
  url: string;
  init: RequestInit | undefined;
}

async function setup(payload: unknown = { ok: true }, status = 200) {
  const calls: RecordedCall[] = [];
  const client = new KitClient({
    token: "t",
    rps: 1000,
    fetchImpl: (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(status === 204 ? null : JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });
  const server = new McpServer({ name: "test-server", version: "0.0.0" });
  registerOrderTools(server, client);
  const mcp = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return { calls, mcp };
}

test("registers exactly the thirteen order tools with correct annotations", async () => {
  const { mcp } = await setup();
  const { tools } = await mcp.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "bulk_cancel_orders",
    "bulk_confirm_orders",
    "cancel_order",
    "complete_order_delivery",
    "confirm_order",
    "generate_order_waybills",
    "get_delivery_label_formats",
    "get_order",
    "get_order_addons",
    "get_order_delivery_labels",
    "get_order_payment_link",
    "list_orders",
    "set_order_marking_codes",
  ]);
  const readOnly = new Set([
    "list_orders",
    "get_order",
    "get_order_addons",
    "get_order_payment_link",
    "get_order_delivery_labels",
    "get_delivery_label_formats",
  ]);
  for (const tool of tools) {
    assert.equal(
      tool.annotations?.readOnlyHint,
      readOnly.has(tool.name) ? true : undefined,
      `${tool.name} readOnlyHint`,
    );
  }
  assert.equal(tools.find((t) => t.name === "bulk_cancel_orders")?.annotations?.destructiveHint, true);
});

const BULK_ORDER_TOOLS = [
  { name: "bulk_confirm_orders", path: "/v1/orders/confirm" },
  { name: "bulk_cancel_orders", path: "/v1/orders/cancel" },
];

const orderId = (n: number) => `019b21d9-c5d9-777d-80bd-${String(n).padStart(12, "0")}`;

for (const { name, path } of BULK_ORDER_TOOLS) {
  test(`${name} posts the IDs once and maps 204 to ok`, async () => {
    const { calls, mcp } = await setup(null, 204);
    const order_ids = [orderId(1), orderId(2)];
    const res = await mcp.callTool({ name, arguments: { order_ids } });
    assert.deepEqual(res.content, [{ type: "text", text: '{"ok":true}' }]);
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0]!.url).pathname, path);
    assert.equal(calls[0]!.init?.method, "POST");
    assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), { order_ids });
  });

  test(`${name} surfaces the failed orders of a partial 400 without a retry`, async () => {
    const errors = [{ order_id: orderId(2), code: "NOT_FOUND", message: "Заказ не найден" }];
    const { calls, mcp } = await setup({ code: "VALIDATION_ERROR", message: "partial", errors }, 400);
    const res = (await mcp.callTool({ name, arguments: { order_ids: [orderId(1), orderId(2)] } })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    assert.equal(res.isError, true);
    assert.deepEqual(JSON.parse(res.content[0]!.text).errors, errors);
    assert.equal(calls.length, 1);
  });

  test(`${name} rejects repeats, an empty list and more than 15 IDs before the network`, async () => {
    const { calls, mcp } = await setup();
    for (const order_ids of [
      [orderId(1), orderId(1)],
      [],
      Array.from({ length: 16 }, (_, i) => orderId(i)),
    ]) {
      const res = (await mcp.callTool({ name, arguments: { order_ids } })) as { isError?: boolean };
      assert.equal(res.isError, true, `${order_ids.length} ids`);
    }
    assert.equal(calls.length, 0);
  });
}

test("list_orders passes page through and clamps per_page to 100", async () => {
  const { calls, mcp } = await setup({ orders: [], total_count: 0 });
  const res = await mcp.callTool({ name: "list_orders", arguments: { page: 3, per_page: 999 } });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.equal(calls.length, 1);
  const url = new URL(calls[0]!.url);
  assert.equal(url.pathname, "/v1/orders");
  assert.equal(url.searchParams.get("page"), "3");
  assert.equal(url.searchParams.get("per_page"), "100");
});

test("list_orders forwards updated_from/updated_to to the single-page query", async () => {
  const { calls, mcp } = await setup({ orders: [], total_count: 0 });
  const res = await mcp.callTool({
    name: "list_orders",
    arguments: { updated_from: "2026-10-01T00:00:00Z", updated_to: "2026-10-02T00:00:00Z" },
  });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.equal(calls.length, 1);
  const url = new URL(calls[0]!.url);
  assert.equal(url.searchParams.get("updated_from"), "2026-10-01T00:00:00Z");
  assert.equal(url.searchParams.get("updated_to"), "2026-10-02T00:00:00Z");
});

test("list_orders all=true keeps the update window on every auto-paginated page", async () => {
  const { calls, mcp } = await setup({ orders: [{ id: "o1" }], total_count: 1 });
  await mcp.callTool({
    name: "list_orders",
    arguments: { all: true, updated_from: "2026-10-01T00:00:00Z" },
  });
  assert.equal(calls.length, 1);
  const url = new URL(calls[0]!.url);
  assert.equal(url.searchParams.get("updated_from"), "2026-10-01T00:00:00Z");
  assert.equal(url.searchParams.get("per_page"), "100");
});

test("list_orders forwards sort_by/sort_direction for the incremental-sync recipe", async () => {
  const { calls, mcp } = await setup({ orders: [], total_count: 0 });
  await mcp.callTool({
    name: "list_orders",
    arguments: {
      updated_from: "2026-10-01T00:00:00Z",
      sort_by: "updated_at",
      sort_direction: "asc",
    },
  });
  const url = new URL(calls[0]!.url);
  assert.equal(url.searchParams.get("sort_by"), "updated_at");
  assert.equal(url.searchParams.get("sort_direction"), "asc");
});

test("list_orders all=true keeps the sort order on every auto-paginated page", async () => {
  const { calls, mcp } = await setup({ orders: [{ id: "o1" }], total_count: 1 });
  await mcp.callTool({
    name: "list_orders",
    arguments: { all: true, sort_by: "updated_at", sort_direction: "asc" },
  });
  const url = new URL(calls[0]!.url);
  assert.equal(url.searchParams.get("sort_by"), "updated_at");
  assert.equal(url.searchParams.get("sort_direction"), "asc");
});

test("list_orders rejects an unknown sort_by before any network call", async () => {
  const { calls, mcp } = await setup({ orders: [], total_count: 0 });
  const res = await mcp.callTool({ name: "list_orders", arguments: { sort_by: "total_price" } });
  assert.equal((res as { isError?: boolean }).isError, true);
  assert.equal(calls.length, 0);
});

test("list_orders omits the update window from the query when not requested", async () => {
  const { calls, mcp } = await setup({ orders: [], total_count: 0 });
  await mcp.callTool({ name: "list_orders", arguments: { page: 1 } });
  const url = new URL(calls[0]!.url);
  assert.equal(url.searchParams.has("updated_from"), false);
  assert.equal(url.searchParams.has("updated_to"), false);
  assert.equal(url.searchParams.has("sort_by"), false);
  assert.equal(url.searchParams.has("sort_direction"), false);
});

test("list_orders all=true fetches via listAll with per_page=100", async () => {
  const { calls, mcp } = await setup({ orders: [{ id: "o1" }], total_count: 1 });
  const res = await mcp.callTool({ name: "list_orders", arguments: { all: true } });
  assert.equal(calls.length, 1);
  const url = new URL(calls[0]!.url);
  assert.equal(url.searchParams.get("page"), "1");
  assert.equal(url.searchParams.get("per_page"), "100");
  const data = JSON.parse((res as { content: { text: string }[] }).content[0]!.text);
  assert.deepEqual(data, {
    items: [{ id: "o1" }],
    coverage: "complete",
    received: 1,
    total_count: 1,
    pages_read: 1,
    pages: 1,
    truncated: false,
  });
});

test("list_orders all=true reports coverage partial when the listing is truncated", async () => {
  // A short page that contradicts total_count: listAll flags truncation.
  const { mcp } = await setup({
    orders: Array.from({ length: 50 }, (_, i) => ({ id: `o${i}` })),
    total_count: 700,
  });
  const res = await mcp.callTool({ name: "list_orders", arguments: { all: true } });
  const data = JSON.parse((res as { content: { text: string }[] }).content[0]!.text);
  assert.equal(data.coverage, "partial");
  assert.equal(data.received, 50);
  assert.equal(data.total_count, 700);
  assert.equal(data.pages_read, 1);
  assert.equal(data.pages, 1);
  assert.equal(data.truncated, true);
});

test("list_orders single page reports coverage partial when total_count exceeds received", async () => {
  const { mcp } = await setup({ orders: [{ id: "o1" }, { id: "o2" }], total_count: 50 });
  const res = await mcp.callTool({ name: "list_orders", arguments: { page: 1 } });
  const data = JSON.parse((res as { content: { text: string }[] }).content[0]!.text);
  assert.equal(data.coverage, "partial");
  assert.equal(data.received, 2);
  assert.equal(data.total_count, 50);
  assert.equal(data.pages_read, 1);
  assert.deepEqual(data.orders, [{ id: "o1" }, { id: "o2" }]);
});

test("list_orders single page without total_count: a full page is partial (may continue)", async () => {
  const { mcp } = await setup({ orders: [{ id: "o1" }, { id: "o2" }, { id: "o3" }] });
  const res = await mcp.callTool({ name: "list_orders", arguments: { per_page: 3 } });
  const data = JSON.parse((res as { content: { text: string }[] }).content[0]!.text);
  assert.equal(data.coverage, "partial");
  assert.equal(data.received, 3);
  assert.equal(data.total_count, undefined);
  assert.equal(data.pages_read, 1);
});

test("list_orders single page without total_count: a short page is complete", async () => {
  const { mcp } = await setup({ orders: [{ id: "o1" }, { id: "o2" }] });
  const res = await mcp.callTool({ name: "list_orders", arguments: { per_page: 5 } });
  const data = JSON.parse((res as { content: { text: string }[] }).content[0]!.text);
  assert.equal(data.coverage, "complete");
  assert.equal(data.received, 2);
  assert.equal(data.pages_read, 1);
});

test("list_orders format:csv renders RFC 4180 CSV with a coverage comment line", async () => {
  const { mcp } = await setup({
    orders: [
      { id: "o1", status: "CREATED", total_price: "1200.00" },
      { id: "o2", status: "DELIVERED", total_price: "50.00" },
    ],
    total_count: 2,
  });
  const res = await mcp.callTool({
    name: "list_orders",
    arguments: { format: "csv", fields: ["id", "status", "total_price"] },
  });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  const text = (res as { content: { text: string }[] }).content[0]!.text;
  const lines = text.split("\r\n");
  assert.equal(lines[0], "# coverage: complete; received: 2; total_count: 2; pages_read: 1");
  assert.equal(lines[1], "id,status,total_price");
  assert.equal(lines[2], "o1,CREATED,1200.00");
  assert.equal(lines[3], "o2,DELIVERED,50.00");
  assert.equal(lines.length, 4);
});

test("list_orders CSV escapes quotes, commas and line breaks per RFC 4180", async () => {
  const { mcp } = await setup({
    orders: [{ id: "o1", acquiring_id: 'He said "hi", twice\nand left' }],
    total_count: 1,
  });
  const res = await mcp.callTool({
    name: "list_orders",
    arguments: { format: "csv", fields: ["id", "acquiring_id"] },
  });
  const text = (res as { content: { text: string }[] }).content[0]!.text;
  const [, header, ...rest] = text.split("\r\n");
  assert.equal(header, "id,acquiring_id");
  // The embedded LF stays inside the quoted cell, so the row spans two physical lines.
  assert.equal(rest.join("\r\n"), 'o1,"He said ""hi"", twice\nand left"');
});

test("list_orders CSV serializes an object column as escaped JSON and honors redact", async () => {
  const { mcp } = await setup({
    orders: [{ id: "o1", client: { first_name: "Иван", is_notify: true } }],
    total_count: 1,
  });
  const res = await mcp.callTool({
    name: "list_orders",
    arguments: { format: "csv", fields: ["id", "client"], redact: true },
  });
  const text = (res as { content: { text: string }[] }).content[0]!.text;
  const lines = text.split("\r\n");
  assert.equal(lines[2], 'o1,"{""first_name"":""[redacted]"",""is_notify"":true}"');
});

test("list_orders CSV with an unknown field fails listing the allowed fields, no output", async () => {
  const { mcp } = await setup({ orders: [{ id: "o1" }], total_count: 1 });
  const res = await mcp.callTool({
    name: "list_orders",
    arguments: { format: "csv", fields: ["id", "customer_phone"] },
  });
  assert.equal((res as { isError?: boolean }).isError, true);
  const payload = JSON.parse((res as { content: { text: string }[] }).content[0]!.text);
  assert.equal(payload.code, "UNKNOWN_CSV_FIELD");
  assert.match(payload.error, /customer_phone/);
  assert.match(payload.error, /Allowed fields: .*order_number.*client/);
});

test("list_orders fields without format:csv fails before returning anything", async () => {
  const { mcp } = await setup({ orders: [{ id: "o1" }], total_count: 1 });
  const res = await mcp.callTool({ name: "list_orders", arguments: { fields: ["id"] } });
  assert.equal((res as { isError?: boolean }).isError, true);
  const payload = JSON.parse((res as { content: { text: string }[] }).content[0]!.text);
  assert.equal(payload.code, "FIELDS_REQUIRE_CSV");
});

test("list_orders CSV of an empty listing is the comment plus the header row only", async () => {
  const { mcp } = await setup({ orders: [], total_count: 0 });
  const res = await mcp.callTool({ name: "list_orders", arguments: { format: "csv" } });
  const text = (res as { content: { text: string }[] }).content[0]!.text;
  const lines = text.split("\r\n");
  assert.equal(lines[0], "# coverage: complete; received: 0; total_count: 0; pages_read: 1");
  // Default columns: every top-level scalar field of Order from the response schema.
  assert.match(lines[1]!, /^id,order_number,created_at/);
  assert.doesNotMatch(lines[1]!, /client|delivery_chunks/);
  assert.equal(lines.length, 2);
});

const PII_ORDER = {
  id: "o1",
  order_number: 1234567,
  created_at: "2020-01-01T00:00:00Z",
  status: "CREATED",
  total_price: "1200.00",
  client: {
    first_name: "Иван",
    last_name: "Иванов",
    patronymic: "Иванович",
    phone: "+79991234567",
    email: "ivan@example.com",
    is_notify: true,
  },
  delivery_chunks: [
    {
      id: 0,
      total_price: "1200.00",
      delivery_info: {
        raw_status: "IN_TRANSIT",
        delivery_notes: "код домофона 42",
        delivery_service_type: "CDEK",
        address: {
          locality: "Москва",
          address: "ул. Ленина, 1",
          courier_locality: "Москва",
          courier_address: "ул. Ленина, 1",
          appartment: "5",
          entrance: "2",
          intercom: "42",
          pickup_point_id: "pp-1",
        },
      },
      items: [{ id: "i1", price: "1200.00", quantity: 2 }],
    },
  ],
};

test("get_order redact:true masks nested personal fields but not ids/amounts/statuses", async () => {
  const { mcp } = await setup(PII_ORDER);
  const res = await mcp.callTool({ name: "get_order", arguments: { id: "o1", redact: true } });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  const data = JSON.parse((res as { content: { text: string }[] }).content[0]!.text);
  // personal fields masked, including nested ones
  assert.deepEqual(data.client, {
    first_name: "[redacted]",
    last_name: "[redacted]",
    patronymic: "[redacted]",
    phone: "[redacted]",
    email: "[redacted]",
    is_notify: true,
  });
  const info = data.delivery_chunks[0].delivery_info;
  assert.equal(info.delivery_notes, "[redacted]");
  // The nested address object is walked, not stamped over as a whole.
  assert.deepEqual(info.address, {
    locality: "[redacted]",
    address: "[redacted]",
    courier_locality: "[redacted]",
    courier_address: "[redacted]",
    appartment: "[redacted]",
    entrance: "[redacted]",
    intercom: "[redacted]",
    pickup_point_id: "pp-1", // identifier, not PII
  });
  assert.equal(info.delivery_service_type, "CDEK"); // logistics, not PII
  // ids, amounts, statuses and dates survive untouched
  assert.equal(data.id, "o1");
  assert.equal(data.order_number, 1234567);
  assert.equal(data.created_at, "2020-01-01T00:00:00Z");
  assert.equal(data.status, "CREATED");
  assert.equal(data.total_price, "1200.00");
  assert.deepEqual(data.delivery_chunks[0].items, [{ id: "i1", price: "1200.00", quantity: 2 }]);
});

test("get_order without redact returns personal fields untouched", async () => {
  const { mcp } = await setup(PII_ORDER);
  const res = await mcp.callTool({ name: "get_order", arguments: { id: "o1" } });
  const data = JSON.parse((res as { content: { text: string }[] }).content[0]!.text);
  assert.deepEqual(data, PII_ORDER);
});

test("list_orders redact:true masks personal fields inside every listed order", async () => {
  const { calls, mcp } = await setup({ orders: [PII_ORDER], total_count: 1 });
  const res = await mcp.callTool({ name: "list_orders", arguments: { redact: true } });
  const data = JSON.parse((res as { content: { text: string }[] }).content[0]!.text);
  assert.equal(data.orders[0].client.phone, "[redacted]");
  assert.equal(data.orders[0].id, "o1");
  assert.equal(data.total_count, 1);
  // redact is response-side only: the request carries no redact flag
  assert.equal(new URL(calls[0]!.url).searchParams.get("redact"), null);
});

test("get_order hits /v1/orders/{id}", async () => {
  const { calls, mcp } = await setup({ id: "o1" });
  await mcp.callTool({ name: "get_order", arguments: { id: "abc-123" } });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/orders/abc-123");
  assert.equal(calls[0]!.init?.method, "GET");
});

test("confirm_order POSTs to /v1/orders/{id}/confirm without a body", async () => {
  const { calls, mcp } = await setup({});
  const res = await mcp.callTool({ name: "confirm_order", arguments: { id: "abc-123" } });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/orders/abc-123/confirm");
  assert.equal(calls[0]!.init?.method, "POST");
  assert.equal(calls[0]!.init?.body, undefined);
});

test("cancel_order POSTs to /v1/orders/{id}/cancel without a body", async () => {
  const { calls, mcp } = await setup({});
  const res = await mcp.callTool({
    name: "cancel_order",
    arguments: { id: "abc-123", reason: "customer requested cancellation" },
  });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/orders/abc-123/cancel");
  assert.equal(calls[0]!.init?.method, "POST");
  assert.equal(calls[0]!.init?.body, undefined);
});

test("cancel_order documents owner reason as log context that KIT does not store", async () => {
  const { mcp } = await setup({});
  const { tools } = await mcp.listTools();
  const cancel = tools.find((tool) => tool.name === "cancel_order");
  const reason = (
    cancel?.inputSchema as {
      properties?: { reason?: { description?: string } };
    }
  ).properties?.reason;

  assert.ok(reason);
  assert.match(reason.description ?? "", /not sent to or stored by the KIT API/i);
});

test("get_order_addons hits /v1/orders/{id}/addons", async () => {
  const { calls, mcp } = await setup({ order_addons: [] });
  await mcp.callTool({ name: "get_order_addons", arguments: { id: "abc-123" } });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/orders/abc-123/addons");
  assert.equal(calls[0]!.init?.method, "GET");
});

test("complete_order_delivery POSTs to /v1/orders/{id}/delivery/complete without a body", async () => {
  const { calls, mcp } = await setup({});
  const res = await mcp.callTool({ name: "complete_order_delivery", arguments: { id: "abc-123" } });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/orders/abc-123/delivery/complete");
  assert.equal(calls[0]!.init?.method, "POST");
  assert.equal(calls[0]!.init?.body, undefined);
});

test("set_order_marking_codes POSTs the batch to /v1/orders/{id}/marking-codes", async () => {
  const { calls, mcp } = await setup({});
  const res = await mcp.callTool({
    name: "set_order_marking_codes",
    arguments: {
      id: "abc-123",
      items: [
        {
          order_item_id: "00000000-0000-0000-0000-000000000001",
          marking_code: "0104670147122765215Fx_t42mlIYny91EE1192Z5CcNr9XGy6luZHI79Fy20sQ=",
        },
        { order_item_id: "00000000-0000-0000-0000-000000000002", marking_code: null },
      ],
    },
  });
  assert.equal((res as { isError?: boolean }).isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!.url).pathname, "/v1/orders/abc-123/marking-codes");
  assert.equal(calls[0]!.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), {
    items: [
      {
        order_item_id: "00000000-0000-0000-0000-000000000001",
        marking_code: "0104670147122765215Fx_t42mlIYny91EE1192Z5CcNr9XGy6luZHI79Fy20sQ=",
      },
      { order_item_id: "00000000-0000-0000-0000-000000000002", marking_code: null },
    ],
  });
});

test("set_order_marking_codes rejects a repeated order item before the network call", async () => {
  const { calls, mcp } = await setup({});
  const res = await mcp.callTool({
    name: "set_order_marking_codes",
    arguments: {
      id: "abc-123",
      items: [
        { order_item_id: "00000000-0000-0000-0000-000000000001", marking_code: "code-a" },
        { order_item_id: "00000000-0000-0000-0000-000000000001", marking_code: null },
      ],
    },
  });
  assert.equal((res as { isError?: boolean }).isError, true);
  const payload = JSON.parse((res as { content: { text: string }[] }).content[0]!.text);
  assert.equal(payload.code, "DUPLICATE_ORDER_ITEM_ID");
  assert.match(payload.error, /00000000-0000-0000-0000-000000000001/);
  assert.equal(calls.length, 0);
});

test("set_order_marking_codes rejects an empty batch before the network call", async () => {
  // .min(1) on the zod array rejects at the protocol layer, before the handler.
  const { calls, mcp } = await setup({});
  let errored = false;
  try {
    const res = await mcp.callTool({
      name: "set_order_marking_codes",
      arguments: { id: "abc-123", items: [] },
    });
    errored = (res as { isError?: boolean }).isError === true;
  } catch {
    errored = true;
  }
  assert.equal(errored, true);
  assert.equal(calls.length, 0);
});

test("get_order_payment_link hits the path and passes the source label", async () => {
  const payload = { payment_url: "https://checkout.kit.yandex.ru/orders/x?signature=s" };
  const { calls, mcp } = await setup(payload);
  const res = (await mcp.callTool({
    name: "get_order_payment_link",
    arguments: { id: "o1", source: "crm" },
  })) as { isError?: boolean; content: { text: string }[] };
  assert.ok(!res.isError);
  assert.deepEqual(JSON.parse(res.content[0]!.text), payload);
  const url = new URL(calls[0]!.url);
  assert.equal(url.pathname, "/v1/orders/o1/payment-link");
  assert.equal(url.searchParams.get("source"), "crm");
});

test("generate_order_waybills posts the validated body", async () => {
  const payload = { waybills: [], skipped: [] };
  const { calls, mcp } = await setup(payload);
  const items = [{ order_id: "0198a4c0-0000-7000-8000-000000000001", delivery_chunk_id: 1 }];
  const res = (await mcp.callTool({
    name: "generate_order_waybills",
    arguments: { items },
  })) as { isError?: boolean; content: { text: string }[] };
  assert.ok(!res.isError);
  const url = new URL(calls[0]!.url);
  assert.equal(url.pathname, "/v1/orders/waybills");
  assert.equal(calls[0]!.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), { items });
});

test("generate_order_waybills rejects a repeated order+chunk pair before any network call", async () => {
  const { calls, mcp } = await setup();
  const item = { order_id: "0198a4c0-0000-7000-8000-000000000001", delivery_chunk_id: 1 };
  const res = (await mcp.callTool({
    name: "generate_order_waybills",
    arguments: { items: [item, item] },
  })) as { isError?: boolean; content: { text: string }[] };
  assert.ok(res.isError);
  assert.match(res.content[0]!.text, /only once per request/);
  assert.equal(calls.length, 0);
});

test("get_order_delivery_labels hits the path and passes the requested size", async () => {
  const payload = {
    delivery_labels: [
      {
        delivery_chunk_id: 1,
        delivery_service: "CDEK",
        url: "https://example.com/l.pdf?X-Amz-Signature=s",
        expires_at: "2026-09-18T12:00:00Z",
        label_format: "100x150",
      },
    ],
    skipped: [{ delivery_chunk_id: 2, reason: "SELF_PICKUP" }],
  };
  const { calls, mcp } = await setup(payload);
  const res = (await mcp.callTool({
    name: "get_order_delivery_labels",
    arguments: { id: "o1", label_format: "100x150" },
  })) as { isError?: boolean; content: { text: string }[] };
  assert.ok(!res.isError);
  assert.deepEqual(JSON.parse(res.content[0]!.text), payload);
  const url = new URL(calls[0]!.url);
  assert.equal(url.pathname, "/v1/orders/o1/delivery-labels");
  assert.equal(calls[0]!.init?.method, "GET");
  assert.equal(url.searchParams.get("label_format"), "100x150");
});

test("get_order_delivery_labels omits label_format when no size is requested", async () => {
  const { calls, mcp } = await setup({ delivery_labels: [], skipped: [] });
  await mcp.callTool({ name: "get_order_delivery_labels", arguments: { id: "o1" } });
  assert.equal(new URL(calls[0]!.url).searchParams.has("label_format"), false);
});

test("get_order_delivery_labels rejects an empty format ID before the network call", async () => {
  const { calls, mcp } = await setup({});
  let errored = false;
  try {
    const res = await mcp.callTool({
      name: "get_order_delivery_labels",
      arguments: { id: "o1", label_format: "" },
    });
    errored = (res as { isError?: boolean }).isError === true;
  } catch {
    errored = true; // zod input validation surfaces as a protocol error
  }
  assert.equal(errored, true);
  assert.equal(calls.length, 0);
});

test("get_delivery_label_formats repeats delivery_service per value", async () => {
  const payload = { services: [{ delivery_service: "CDEK", mode: "PROVIDER_DEFAULT", formats: [] }] };
  const { calls, mcp } = await setup(payload);
  const res = (await mcp.callTool({
    name: "get_delivery_label_formats",
    arguments: { delivery_service: ["CDEK", "YANDEX_DELIVERY"] },
  })) as { isError?: boolean; content: { text: string }[] };
  assert.ok(!res.isError);
  assert.deepEqual(JSON.parse(res.content[0]!.text), payload);
  const url = new URL(calls[0]!.url);
  assert.equal(url.pathname, "/v1/delivery/label-formats");
  assert.deepEqual(url.searchParams.getAll("delivery_service"), ["CDEK", "YANDEX_DELIVERY"]);
});

test("get_delivery_label_formats rejects an empty service list before the network call", async () => {
  const { calls, mcp } = await setup({});
  let errored = false;
  try {
    const res = await mcp.callTool({
      name: "get_delivery_label_formats",
      arguments: { delivery_service: [] },
    });
    errored = (res as { isError?: boolean }).isError === true;
  } catch {
    errored = true; // .min(1) rejects at the protocol layer
  }
  assert.equal(errored, true);
  assert.equal(calls.length, 0);
});
