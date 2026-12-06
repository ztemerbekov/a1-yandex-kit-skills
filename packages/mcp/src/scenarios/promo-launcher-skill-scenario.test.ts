import assert from "node:assert/strict";
import { test } from "node:test";

import {
  FakeP1Mcp,
  runPromoLauncherScenario,
  type PromoCategory,
} from "./promo-launcher-skill-scenario.js";
import type { OperatorVariant } from "./operator-skill-scenario.js";

const NOW = new Date("2026-07-29T12:00:00Z");
const CATEGORY_ID = "00000000-0000-4000-8000-000000000001";
const VARIANT_ID_1 = "00000000-0000-4000-8000-000000000011";
const VARIANT_ID_2 = "00000000-0000-4000-8000-000000000012";
function category(overrides: Partial<PromoCategory> = {}): PromoCategory {
  return {
    id: CATEGORY_ID,
    title: "Летняя коллекция",
    status: "ACTIVE",
    ...overrides,
  };
}

function variant(id: string, overrides: Partial<OperatorVariant> = {}): OperatorVariant {
  return {
    id,
    sku: `SKU-${id.slice(-2)}`,
    name: `Товар ${id.slice(-2)}`,
    status: "PUBLISHED",
    product_id: "00000000-0000-4000-8000-000000000099",
    pricing: { price: "1000.00" },
    stocks: [{ warehouse_id: "warehouse-1", quantity: 10, reserved: 0 }],
    media: [{ type: "IMAGE", image_id: "image-1", display_sequence: 1 }],
    ...overrides,
  };
}

test("an exact category discount reads the target, writes once per step, and re-reads the result", async () => {
  const mcp = new FakeP1Mcp({ categories: [category()] });
  const result = await runPromoLauncherScenario({
    request:
      `Запусти скидку «Лето» 15% на категорию ${CATEGORY_ID} ` +
      "с завтра 10:00 до воскресенья 23:59 по Москве",
    now: NOW,
    mcp,
  });

  assert.deepEqual(
    mcp.calls.map((call) => call.name),
    [
      "get_category",
      "list_discounts",
      "create_discount",
      "get_discount",
      "manage_discount_objects",
      "get_discount",
      "kit_request",
      "update_discount",
      "get_discount",
    ],
  );
  assert.deepEqual(mcp.calls[2]?.arguments, {
    discount: {
      title: "Лето",
      discount_value: { value: "15.00", type: "PERCENT" },
      discount_dates: {
        start_date: "2026-07-30T07:00:00.000Z",
        end_date: "2026-08-02T20:59:00.000Z",
      },
      status: "INACTIVE",
      binding_mode: "SELECTED_VARIANTS",
    },
  });
  assert.deepEqual(mcp.calls[4]?.arguments, {
    id: "discount-1",
    action: "add",
    objects: { category_ids: [CATEGORY_ID] },
  });
  assert.deepEqual(mcp.calls[7]?.arguments, {
    id: "discount-1",
    discount: { status: "ACTIVE" },
  });
  assert.equal(mcp.writeCalls.length, 3);
  assert.equal(result.kind, "completed");
});

test("an exact perpetual all-catalog discount needs no binding write", async () => {
  const mcp = new FakeP1Mcp();
  const result = await runPromoLauncherScenario({
    request:
      "Создай неактивную скидку «Весь каталог» 500 рублей на весь каталог " +
      "с 1 августа 2026 00:00 по Москве бессрочно",
    now: NOW,
    mcp,
  });

  assert.deepEqual(
    mcp.calls.map((call) => call.name),
    ["list_discounts", "create_discount", "get_discount"],
  );
  assert.deepEqual(mcp.calls[1]?.arguments, {
    discount: {
      title: "Весь каталог",
      discount_value: { value: "500.00", type: "VALUE" },
      discount_dates: { start_date: "2026-07-31T21:00:00.000Z" },
      status: "INACTIVE",
      binding_mode: "ALL_VARIANTS",
    },
  });
  assert.equal(result.kind, "completed");
});

test("an ambiguous promotion asks one grouped question and performs no write", async () => {
  const mcp = new FakeP1Mcp();
  const result = await runPromoLauncherScenario({
    request: "Запусти акцию 15%",
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "needs_input");
  assert.equal(mcp.calls.length, 0);
  assert.equal(mcp.writeCalls.length, 0);
});

test("relative dates without a known time zone stop before target reads or writes", async () => {
  const mcp = new FakeP1Mcp({ categories: [category()] });
  const result = await runPromoLauncherScenario({
    request:
      `Запусти скидку «Лето» 15% на категорию ${CATEGORY_ID} ` +
      "с завтра 10:00 до воскресенья 23:59",
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "needs_input");
  assert.equal(mcp.calls.length, 0);
});

test("an omitted end date is never interpreted as perpetual", async () => {
  const mcp = new FakeP1Mcp({ categories: [category()] });
  const result = await runPromoLauncherScenario({
    request:
      `Запусти скидку «Лето» 15% на категорию ${CATEGORY_ID} ` +
      "с завтра 10:00 по Москве",
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "needs_input");
  assert.equal(mcp.writeCalls.length, 0);
});

test("an archived target is read and rejected before duplicate checks or writes", async () => {
  const mcp = new FakeP1Mcp({ categories: [category({ status: "ARCHIVED" })] });
  const result = await runPromoLauncherScenario({
    request:
      `Запусти скидку «Лето» 15% на категорию ${CATEGORY_ID} ` +
      "с завтра 10:00 до воскресенья 23:59 по Москве",
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "failed");
  assert.deepEqual(mcp.calls.map((call) => call.name), ["get_category"]);
  assert.equal(mcp.writeCalls.length, 0);
});

test("an equivalent discount is returned instead of duplicated", async () => {
  const mcp = new FakeP1Mcp({
    categories: [category()],
    discounts: [
      {
        id: "existing-discount",
        title: "Лето",
        discount_value: { value: "15.00", type: "PERCENT" },
        discount_dates: {
          start_date: "2026-07-30T07:00:00.000Z",
          end_date: "2026-08-02T20:59:00.000Z",
        },
        status: "ACTIVE",
        binding_mode: "SELECTED_CATEGORIES_COLLECTIONS",
      },
    ],
    bindings: { [`GetDiscountCategoryIDs:existing-discount`]: [CATEGORY_ID] },
  });
  const result = await runPromoLauncherScenario({
    request:
      `Запусти скидку «Лето» 15% на категорию ${CATEGORY_ID} ` +
      "с завтра 10:00 до воскресенья 23:59 по Москве",
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "completed");
  assert.equal(result.promotionId, "existing-discount");
  assert.deepEqual(
    mcp.calls.map((call) => call.name),
    ["get_category", "list_discounts", "kit_request"],
  );
  assert.equal(mcp.writeCalls.length, 0);
});

test("an overlap is reported as a risk but does not block an exact command", async () => {
  const mcp = new FakeP1Mcp({
    categories: [category()],
    discounts: [
      {
        id: "active-storewide",
        title: "Другая скидка",
        discount_value: { value: "5.00", type: "PERCENT" },
        discount_dates: { start_date: "2026-07-01T00:00:00.000Z" },
        status: "ACTIVE",
        binding_mode: "ALL_VARIANTS",
      },
    ],
  });
  const result = await runPromoLauncherScenario({
    request:
      `Запусти скидку «Лето» 15% на категорию ${CATEGORY_ID} ` +
      "с завтра 10:00 до воскресенья 23:59 по Москве",
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "completed");
  assert.equal(mcp.calls.filter((call) => call.name === "create_discount").length, 1);
});

test("a create timeout is attempted once and remains ambiguous", async () => {
  const timeout = new Error("network timeout");
  timeout.name = "TimeoutError";
  const mcp = new FakeP1Mcp({
    categories: [category()],
    writeErrors: { create_discount: timeout },
  });
  const result = await runPromoLauncherScenario({
    request:
      `Запусти скидку «Лето» 15% на категорию ${CATEGORY_ID} ` +
      "с завтра 10:00 до воскресенья 23:59 по Москве",
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "ambiguous");
  assert.equal(mcp.calls.filter((call) => call.name === "create_discount").length, 1);
  assert.equal(mcp.calls.filter((call) => call.name === "manage_discount_objects").length, 0);
});

test("an ambiguous discount binding leaves the created discount inactive and skips activation", async () => {
  const timeout = new Error("network timeout");
  timeout.name = "TimeoutError";
  const mcp = new FakeP1Mcp({
    categories: [category()],
    writeErrors: { manage_discount_objects: timeout },
  });
  const result = await runPromoLauncherScenario({
    request:
      `Запусти скидку «Лето» 15% на категорию ${CATEGORY_ID} ` +
      "с завтра 10:00 до воскресенья 23:59 по Москве",
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "partial");
  assert.equal(result.promotionId, "discount-1");
  assert.equal(
    (mcp.calls.find((call) => call.name === "create_discount")?.arguments.discount as {
      status: string;
    }).status,
    "INACTIVE",
  );
  assert.equal(mcp.calls.filter((call) => call.name === "manage_discount_objects").length, 1);
  assert.equal(mcp.calls.filter((call) => call.name === "update_discount").length, 0);
});

test("an exact limited ORDER promocode is created, activated once, and re-read", async () => {
  const mcp = new FakeP1Mcp();
  const result = await runPromoLauncherScenario({
    request:
      "Запусти промокод WELCOME10 «Первый заказ» 10% на заказ " +
      "с 1 августа 2026 00:00 до 31 августа 2026 23:59 по Москве, " +
      "лимит 100, минимальная сумма заказа 1000 рублей, максимальная скидка 500 рублей, " +
      "только первый заказ, одно использование",
    now: NOW,
    mcp,
  });

  assert.deepEqual(
    mcp.calls.map((call) => call.name),
    [
      "list_promocodes",
      "list_promocodes",
      "create_promocode",
      "get_promocode",
      "update_promocode",
      "get_promocode",
    ],
  );
  assert.deepEqual(mcp.calls[2]?.arguments, {
    promocode: {
      code: "WELCOME10",
      title: "Первый заказ",
      discount_value: { value: "10.00", type: "PERCENT" },
      promocode_dates: {
        start_date: "2026-07-31T21:00:00.000Z",
        end_date: "2026-08-31T20:59:00.000Z",
      },
      type: "ORDER",
      minimum_order_amount: "1000.00",
      max_usage: 100,
      max_discount_amount: "500.00",
      one_time_use: true,
      first_order_only: true,
      show_in_pdp: false,
      subscribed_only: false,
    },
  });
  assert.deepEqual(mcp.calls[4]?.arguments, {
    id: "promocode-1",
    promocode: { status: "ACTIVE" },
  });
  assert.equal(mcp.calls.some((call) => call.name === "manage_promocode_objects"), false);
  assert.equal(result.kind, "completed");
});

test("a PRODUCTS promocode validates and binds a category without an activation write", async () => {
  const mcp = new FakeP1Mcp({ categories: [category()] });
  const result = await runPromoLauncherScenario({
    request:
      `Создай неактивный промокод SUMMER «Лето» 500 рублей на категорию ${CATEGORY_ID} ` +
      "с 1 августа 2026 00:00 по Москве бессрочно, лимит 50, " +
      "показывать на странице товара",
    now: NOW,
    mcp,
  });

  assert.deepEqual(
    mcp.calls.map((call) => call.name),
    [
      "get_category",
      "list_promocodes",
      "list_promocodes",
      "create_promocode",
      "get_promocode",
      "manage_promocode_objects",
      "get_promocode",
      "kit_request",
    ],
  );
  assert.deepEqual(mcp.calls[3]?.arguments, {
    promocode: {
      code: "SUMMER",
      title: "Лето",
      discount_value: { value: "500.00", type: "VALUE" },
      promocode_dates: { start_date: "2026-07-31T21:00:00.000Z" },
      type: "PRODUCTS",
      binding_mode: "SELECTED_CATEGORIES_COLLECTIONS",
      minimum_order_amount: "0.00",
      max_usage: 50,
      one_time_use: false,
      first_order_only: false,
      show_in_pdp: true,
      subscribed_only: false,
    },
  });
  assert.deepEqual(mcp.calls[5]?.arguments, {
    id: "promocode-1",
    action: "add",
    objects: { category_ids: [CATEGORY_ID] },
  });
  assert.equal(mcp.calls.some((call) => call.name === "update_promocode"), false);
  assert.equal(result.kind, "completed");
});

test("«не показывать в корзине» sends show_in_cart=false next to show_in_pdp=true", async () => {
  const mcp = new FakeP1Mcp({ categories: [category()] });
  const result = await runPromoLauncherScenario({
    request:
      `Создай неактивный промокод SUMMER «Лето» 500 рублей на категорию ${CATEGORY_ID} ` +
      "с 1 августа 2026 00:00 по Москве бессрочно, лимит 50, " +
      "показывать на странице товара, не показывать в корзине",
    now: NOW,
    mcp,
  });

  const create = mcp.calls.find((call) => call.name === "create_promocode");
  const sent = create?.arguments.promocode as
    | { show_in_pdp?: boolean; show_in_cart?: boolean }
    | undefined;
  assert.equal(sent?.show_in_pdp, true);
  // Omitting the field would make KIT copy show_in_pdp=true into show_in_cart.
  assert.equal(sent?.show_in_cart, false);
  assert.equal(result.kind, "completed");
});

test("«не показывать на странице товара» keeps show_in_pdp=false", async () => {
  const mcp = new FakeP1Mcp({ categories: [category()] });
  const result = await runPromoLauncherScenario({
    request:
      `Создай неактивный промокод SUMMER «Лето» 500 рублей на категорию ${CATEGORY_ID} ` +
      "с 1 августа 2026 00:00 по Москве бессрочно, лимит 50, " +
      "не показывать на странице товара",
    now: NOW,
    mcp,
  });

  const create = mcp.calls.find((call) => call.name === "create_promocode");
  const sent = create?.arguments.promocode as
    | { show_in_pdp?: boolean; show_in_cart?: boolean }
    | undefined;
  assert.equal(sent?.show_in_pdp, false);
  // Omitted show_in_cart copies show_in_pdp, so the code stays out of the cart too.
  assert.equal(sent?.show_in_cart, undefined);
  assert.equal(result.kind, "completed");
});

test("an ambiguous binding stops dependent promocode activation and reports partial state", async () => {
  const timeout = new Error("network timeout");
  timeout.name = "TimeoutError";
  const mcp = new FakeP1Mcp({
    categories: [category()],
    writeErrors: { manage_promocode_objects: timeout },
  });
  const result = await runPromoLauncherScenario({
    request:
      `Запусти промокод SUMMER «Лето» 500 рублей на категорию ${CATEGORY_ID} ` +
      "с 1 августа 2026 00:00 по Москве бессрочно, лимит 50",
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "partial");
  assert.equal(result.promotionId, "promocode-1");
  assert.equal(mcp.calls.filter((call) => call.name === "create_promocode").length, 1);
  assert.equal(
    mcp.calls.filter((call) => call.name === "manage_promocode_objects").length,
    1,
  );
  assert.equal(mcp.calls.filter((call) => call.name === "update_promocode").length, 0);
});

test("a promocode without a usage limit or explicit unlimited choice performs no read or write", async () => {
  const mcp = new FakeP1Mcp();
  const result = await runPromoLauncherScenario({
    request:
      "Запусти промокод WELCOME10 «Первый заказ» 10% на заказ " +
      "с 1 августа 2026 00:00 до 31 августа 2026 23:59 по Москве",
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "needs_input");
  assert.equal(mcp.calls.length, 0);
  assert.equal(mcp.writeCalls.length, 0);
});

test("a conflicting existing code asks whether to update or choose a new code", async () => {
  const mcp = new FakeP1Mcp({
    promocodes: [
      {
        id: "existing-code",
        code: "WELCOME10",
        title: "Старые условия",
        discount_value: { value: "5.00", type: "PERCENT" },
        status: "ACTIVE",
        type: "ORDER",
        usage_count: 3,
        max_usage: 10,
        one_time_use: false,
        first_order_only: false,
        show_in_pdp: false,
        promocode_dates: {
          start_date: "2026-07-01T00:00:00.000Z",
          end_date: "2026-07-31T00:00:00.000Z",
        },
      },
    ],
  });
  const result = await runPromoLauncherScenario({
    request:
      "Запусти промокод WELCOME10 «Первый заказ» 10% на заказ " +
      "с 1 августа 2026 00:00 до 31 августа 2026 23:59 по Москве, лимит 100",
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "needs_input");
  assert.deepEqual(
    mcp.calls.map((call) => call.name),
    ["list_promocodes", "list_promocodes"],
  );
  assert.equal(mcp.writeCalls.length, 0);
});

test("an equivalent promocode command returns the existing code without a duplicate", async () => {
  const mcp = new FakeP1Mcp({
    promocodes: [
      {
        id: "existing-code",
        code: "WELCOME10",
        title: "Первый заказ",
        discount_value: { value: "10.00", type: "PERCENT" },
        minimum_order_amount: "0.00",
        status: "ACTIVE",
        type: "ORDER",
        usage_count: 0,
        max_usage: 100,
        one_time_use: false,
        first_order_only: false,
        show_in_pdp: false,
        promocode_dates: {
          start_date: "2026-07-31T21:00:00.000Z",
          end_date: "2026-08-31T20:59:00.000Z",
        },
      },
    ],
  });
  const result = await runPromoLauncherScenario({
    request:
      "Запусти промокод WELCOME10 «Первый заказ» 10% на заказ " +
      "с 1 августа 2026 00:00 до 31 августа 2026 23:59 по Москве, лимит 100",
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "completed");
  assert.equal(result.promotionId, "existing-code");
  assert.equal(mcp.writeCalls.length, 0);
});

test("a same-code promocode differing only in subscribed_only or show_in_cart is not equivalent", async () => {
  for (const difference of [{ subscribed_only: true }, { show_in_cart: true }]) {
    const mcp = new FakeP1Mcp({
      promocodes: [
        {
          id: "existing-code",
          code: "WELCOME10",
          title: "Первый заказ",
          discount_value: { value: "10.00", type: "PERCENT" },
          minimum_order_amount: "0.00",
          status: "ACTIVE",
          type: "ORDER",
          usage_count: 0,
          max_usage: 100,
          one_time_use: false,
          first_order_only: false,
          show_in_pdp: false,
          ...difference,
          promocode_dates: {
            start_date: "2026-07-31T21:00:00.000Z",
            end_date: "2026-08-31T20:59:00.000Z",
          },
        },
      ],
    });
    const result = await runPromoLauncherScenario({
      request:
        "Запусти промокод WELCOME10 «Первый заказ» 10% на заказ " +
        "с 1 августа 2026 00:00 до 31 августа 2026 23:59 по Москве, лимит 100",
      now: NOW,
      mcp,
    });

    assert.equal(result.kind, "needs_input", JSON.stringify(difference));
    assert.equal(mcp.writeCalls.length, 0);
  }
});

test("«не только для подписчиков» creates a promocode open to every buyer", async () => {
  const mcp = new FakeP1Mcp();
  await runPromoLauncherScenario({
    request:
      "Создай неактивный промокод WELCOME10 «Первый заказ» 10% на заказ " +
      "с 1 августа 2026 00:00 до 31 августа 2026 23:59 по Москве, лимит 100, " +
      "не только для подписчиков",
    now: NOW,
    mcp,
  });

  const create = mcp.calls.find((call) => call.name === "create_promocode");
  assert.equal(
    (create?.arguments.promocode as { subscribed_only?: boolean } | undefined)?.subscribed_only,
    false,
  );
});

test("a promocode create timeout is never retried", async () => {
  const timeout = new Error("fetch failed after timeout");
  timeout.name = "TimeoutError";
  const mcp = new FakeP1Mcp({ writeErrors: { create_promocode: timeout } });
  const result = await runPromoLauncherScenario({
    request:
      "Запусти промокод WELCOME10 «Первый заказ» 10% на заказ " +
      "с 1 августа 2026 00:00 до 31 августа 2026 23:59 по Москве, без лимита",
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "ambiguous");
  assert.equal(mcp.calls.filter((call) => call.name === "create_promocode").length, 1);
  assert.equal(mcp.calls.filter((call) => call.name === "update_promocode").length, 0);
});

test("an exact active gift validates variants and schema, creates once, activates, and re-reads", async () => {
  const mcp = new FakeP1Mcp({
    variants: [variant(VARIANT_ID_1), variant(VARIANT_ID_2)],
  });
  const result = await runPromoLauncherScenario({
    request:
      `Создай и запусти подарок «Кружка» при корзине от 3000 рублей, ` +
      `варианты ${VARIANT_ID_1}, ${VARIANT_ID_2}, сортировка CHEAPEST`,
    now: NOW,
    mcp,
  });

  assert.deepEqual(
    mcp.calls.map((call) => call.name),
    [
      "get_variant",
      "get_variant",
      "get_operation_schema",
      "kit_request",
      "kit_request",
      "kit_request",
      "get_operation_schema",
      "kit_request",
      "kit_request",
    ],
  );
  assert.deepEqual(mcp.calls[2]?.arguments, { operation_id: "CreateGift" });
  assert.deepEqual(mcp.calls[3]?.arguments, {
    operation_id: "CreateGift",
    body: {
      title: "Кружка",
      min_cart_total: "3000.00",
      default_sort: "CHEAPEST",
      variant_ids: [VARIANT_ID_1, VARIANT_ID_2],
    },
  });
  assert.deepEqual(mcp.calls[5]?.arguments, {
    operation_id: "GetGiftVariants",
    path_params: { id: "gift-1" },
    query: { page: 1, per_page: 100 },
  });
  assert.deepEqual(mcp.calls[6]?.arguments, {
    operation_id: "UpdateGift",
  });
  assert.deepEqual(mcp.calls[7]?.arguments, {
    operation_id: "UpdateGift",
    path_params: { id: "gift-1" },
    body: { status: "ACTIVE" },
  });
  assert.equal(mcp.writeCalls.length, 2);
  assert.equal(result.kind, "completed");
});

test("an inactive gift draft keeps the documented POPULARITY default and skips activation", async () => {
  const mcp = new FakeP1Mcp({ variants: [variant(VARIANT_ID_1)] });
  const result = await runPromoLauncherScenario({
    request:
      `Создай неактивный подарок «Черновик» при корзине от 1500 рублей, ` +
      `варианты ${VARIANT_ID_1}`,
    now: NOW,
    mcp,
  });

  assert.deepEqual(
    mcp.calls.map((call) => call.name),
    [
      "get_variant",
      "get_operation_schema",
      "kit_request",
      "kit_request",
      "kit_request",
    ],
  );
  assert.equal(
    mcp.calls.some(
      (call) =>
        call.name === "kit_request" && call.arguments.operation_id === "UpdateGift",
    ),
    false,
  );
  assert.equal(result.kind, "completed");
});

test("an unverified gift composition blocks dependent activation", async () => {
  const mcp = new FakeP1Mcp({
    variants: [variant(VARIANT_ID_1)],
    readErrors: {
      "kit_request:GetGiftVariants": new Error("gift variants unavailable"),
    },
  });
  const result = await runPromoLauncherScenario({
    request:
      `Создай и запусти подарок «Кружка» при корзине от 3000 рублей, ` +
      `варианты ${VARIANT_ID_1}`,
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "ambiguous");
  assert.equal(result.promotionId, "gift-1");
  assert.equal(
    mcp.calls.some(
      (call) =>
        call.name === "kit_request" && call.arguments.operation_id === "UpdateGift",
    ),
    false,
  );
});

test("a gift with more than 50 variants is rejected before target reads", async () => {
  const ids = Array.from(
    { length: 51 },
    (_, index) =>
      `00000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, "0")}`,
  );
  const mcp = new FakeP1Mcp();
  const result = await runPromoLauncherScenario({
    request:
      "Создай неактивный подарок «Слишком много» при корзине от 1500 рублей, " +
      `варианты ${ids.join(", ")}`,
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "failed");
  assert.equal(mcp.calls.length, 0);
});

test("a missing gift variant prevents CreateGift", async () => {
  const mcp = new FakeP1Mcp({ variants: [variant(VARIANT_ID_1)] });
  const result = await runPromoLauncherScenario({
    request:
      `Запусти подарок «Кружка» при корзине от 3000 рублей, ` +
      `варианты ${VARIANT_ID_1}, ${VARIANT_ID_2}`,
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "failed");
  assert.deepEqual(
    mcp.calls.map((call) => call.name),
    ["get_variant", "get_variant"],
  );
  assert.equal(mcp.writeCalls.length, 0);
});

test("a dated gift explains the API limitation and creates no false schedule", async () => {
  const mcp = new FakeP1Mcp({ variants: [variant(VARIANT_ID_1)] });
  const result = await runPromoLauncherScenario({
    request:
      `Запусти подарок «Август» при корзине от 3000 рублей, ` +
      `варианты ${VARIANT_ID_1}, до 31 августа 2026`,
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "failed");
  assert.equal(mcp.calls.length, 0);
});

test("a CreateGift timeout is attempted once and never followed by activation", async () => {
  const timeout = new Error("network timeout");
  timeout.name = "TimeoutError";
  const mcp = new FakeP1Mcp({
    variants: [variant(VARIANT_ID_1)],
    writeErrors: { "kit_request:CreateGift": timeout },
  });
  const result = await runPromoLauncherScenario({
    request:
      `Запусти подарок «Кружка» при корзине от 3000 рублей, ` +
      `варианты ${VARIANT_ID_1}`,
    now: NOW,
    mcp,
  });

  assert.equal(result.kind, "ambiguous");
  assert.equal(
    mcp.calls.filter(
      (call) =>
        call.name === "kit_request" && call.arguments.operation_id === "CreateGift",
    ).length,
    1,
  );
  assert.equal(
    mcp.calls.some(
      (call) =>
        call.name === "kit_request" && call.arguments.operation_id === "UpdateGift",
    ),
    false,
  );
});
