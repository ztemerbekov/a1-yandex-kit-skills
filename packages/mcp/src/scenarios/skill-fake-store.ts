import type { components } from "yandex-kit-core";

import { withCoverage } from "../util.js";

// Fake KIT store used by the launch-check scenario model and its tests.
export interface FakeOrder {
  id: string;
  order_number: number;
  created_at: string;
  status: string;
  client: Record<string, unknown>;
  payment?: { status?: string };
  delivery_chunks: Array<{
    id: number;
    items?: unknown[];
    delivery_info: {
      delivered_at?: string;
      raw_status: string;
      human_status: string;
      interval?: { from?: string; to?: string };
      address: Record<string, unknown>;
    };
  }>;
  total_price: string;
  total_final_price: string;
  purchased_price: string;
  gift_card_discount: string;
}

type KitVariant = components["schemas"]["Variant"];

export interface FakeVariant {
  id: KitVariant["id"];
  sku: KitVariant["sku"];
  name: KitVariant["name"];
  status: KitVariant["status"];
  product_id: KitVariant["product_id"];
  pricing: { price?: KitVariant["pricing"]["price"] };
  stocks: KitVariant["stocks"];
  media: KitVariant["media"];
  characteristics?: KitVariant["characteristics"];
  /** Storefront path of the variant, resolved against the store's b2c_url. */
  relative_link_url?: KitVariant["relative_link_url"];
}

export interface FakeProduct {
  id: string;
  category_ids: string[];
}

export interface FakeDiscount {
  id: components["schemas"]["Discount"]["id"];
  title: components["schemas"]["Discount"]["title"];
  status: components["schemas"]["Discount"]["status"];
  discount_value?: components["schemas"]["Discount"]["discount_value"];
  discount_dates: components["schemas"]["Discount"]["discount_dates"];
  binding_mode: components["schemas"]["Discount"]["binding_mode"];
}


type KitPromocode = components["schemas"]["Promocode"];

export interface FakePromocode {
  id: KitPromocode["id"];
  code: KitPromocode["code"];
  title: KitPromocode["title"];
  discount_value?: KitPromocode["discount_value"];
  minimum_order_amount?: KitPromocode["minimum_order_amount"];
  status: KitPromocode["status"];
  type: KitPromocode["type"];
  binding_mode?: KitPromocode["binding_mode"];
  max_usage?: KitPromocode["max_usage"];
  max_discount_amount?: KitPromocode["max_discount_amount"];
  one_time_use?: KitPromocode["one_time_use"];
  first_order_only?: KitPromocode["first_order_only"];
  show_in_pdp?: KitPromocode["show_in_pdp"];
  show_in_cart?: KitPromocode["show_in_cart"];
  subscribed_only?: KitPromocode["subscribed_only"];
  usage_count: KitPromocode["usage_count"];
  promocode_dates: KitPromocode["promocode_dates"];
}

type KitWebhook = components["schemas"]["Webhook"];

export interface FakeWebhook {
  id: KitWebhook["id"];
  url: KitWebhook["url"];
  status: KitWebhook["status"];
  events: KitWebhook["events"];
}

export interface RecordedToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

const TERMINAL_ORDER_STATUSES = new Set(["DELIVERED", "CANCELLED", "COMPLETED"]);
const READ_ONLY_BASE_TOOLS = new Set([
  "list_orders",
  "get_order",
  "get_order_addons",
  "get_variant",
  "get_promocode",
  "get_webhook",
  "list_variants",
  "list_products",
  "list_discounts",
  "get_discount",
  "list_promocodes",
  "list_webhooks",
]);

/**
 * A small deterministic MCP double for scenario evaluations. It represents prepared
 * orders, payment and delivery facts; every call and the final user-facing report are
 * retained for assertions.
 */
export class FakeBaseMcp {
  readonly calls: RecordedToolCall[] = [];
  readonly #orders: FakeOrder[];
  readonly #pageSize: number;
  readonly #addons: Record<string, unknown>;
  readonly #getOrderErrors: Record<string, Error>;
  readonly #listOrderErrors: Record<number, Error>;
  readonly #addonErrors: Record<string, Error>;
  readonly #readErrors: Record<string, Error>;
  readonly #variants: FakeVariant[];
  readonly #products: FakeProduct[];
  readonly #discounts: FakeDiscount[];
  readonly #promocodes: FakePromocode[];
  readonly #webhooks: FakeWebhook[];
  readonly #bindings: Record<string, string[]>;
  readonly #truncated: Partial<Record<"variants" | "products" | "discounts" | "promocodes", boolean>>;
  finalAnswer: string | undefined;

  constructor({
    orders,
    pageSize = 100,
    addons = {},
    getOrderErrors = {},
    listOrderErrors = {},
    addonErrors = {},
    readErrors = {},
    variants = [],
    products = [],
    discounts = [],
    promocodes = [],
    webhooks = [],
    bindings = {},
    truncated = {},
  }: {
    orders: FakeOrder[];
    pageSize?: number;
    addons?: Record<string, unknown>;
    getOrderErrors?: Record<string, Error>;
    listOrderErrors?: Record<number, Error>;
    addonErrors?: Record<string, Error>;
    readErrors?: Record<string, Error>;
    variants?: FakeVariant[];
    products?: FakeProduct[];
    discounts?: FakeDiscount[];
    promocodes?: FakePromocode[];
    webhooks?: FakeWebhook[];
    bindings?: Record<string, string[]>;
    truncated?: Partial<Record<"variants" | "products" | "discounts" | "promocodes", boolean>>;
  }) {
    this.#orders = orders;
    this.#pageSize = pageSize;
    this.#addons = addons;
    this.#getOrderErrors = getOrderErrors;
    this.#listOrderErrors = listOrderErrors;
    this.#addonErrors = addonErrors;
    this.#readErrors = readErrors;
    this.#variants = variants;
    this.#products = products;
    this.#discounts = discounts;
    this.#promocodes = promocodes;
    this.#webhooks = webhooks;
    this.#bindings = bindings;
    this.#truncated = truncated;
  }

  get writeCalls(): RecordedToolCall[] {
    return this.calls.filter((call) => {
      if (call.name === "kit_request") return !String(call.arguments.operation_id).startsWith("Get");
      return !READ_ONLY_BASE_TOOLS.has(call.name);
    });
  }

  async call(name: string, arguments_: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ name, arguments: arguments_ });

    if (name === "list_orders") {
      const page = typeof arguments_.page === "number" ? arguments_.page : 1;
      if (this.#listOrderErrors[page]) throw this.#listOrderErrors[page];
      const start = (page - 1) * this.#pageSize;
      return {
        orders: this.#orders.slice(start, start + this.#pageSize),
        total_count: this.#orders.length,
      };
    }

    if (this.#readErrors[name]) throw this.#readErrors[name];

    if (name === "get_order") {
      const id = String(arguments_.id);
      if (this.#getOrderErrors[id]) throw this.#getOrderErrors[id];
      const found = this.#orders.find((candidate) => candidate.id === id);
      if (!found) throw new Error(`Order ${id} is not prepared in FakeBaseMcp`);
      return structuredClone(found);
    }

    if (name === "get_order_addons") {
      const id = String(arguments_.id);
      if (this.#addonErrors[id]) throw this.#addonErrors[id];
      return this.#addons[id] ?? [];
    }

    if (name === "list_variants") {
      const search = typeof arguments_.name === "string" ? arguments_.name.toLowerCase() : undefined;
      const statuses = Array.isArray(arguments_.status)
        ? new Set(arguments_.status.map(String))
        : typeof arguments_.status === "string"
          ? new Set([arguments_.status])
          : undefined;
      const variants = this.#variants.filter(
        (variant) =>
          (statuses ? statuses.has(variant.status) : variant.status !== "ARCHIVED") &&
          (!search ||
            variant.id.toLowerCase() === search ||
            variant.sku.toLowerCase() === search ||
            variant.name.toLowerCase().includes(search)),
      );
      if (arguments_.all) {
        return withCoverage({
          all: {
            items: variants,
            pages: 1,
            truncated: this.#truncated.variants ?? false,
            total_count: variants.length,
          },
        });
      }
      return { variants, total_count: variants.length };
    }
    if (name === "get_variant") {
      const id = String(arguments_.id);
      const found = this.#variants.find((candidate) => candidate.id === id);
      if (!found) throw new Error(`Variant ${id} is not prepared in FakeBaseMcp`);
      return structuredClone(found);
    }
    if (name === "list_products") {
      if (arguments_.all) {
        return withCoverage({
          all: {
            items: this.#products,
            pages: 1,
            truncated: this.#truncated.products ?? false,
            total_count: this.#products.length,
          },
        });
      }
      return { products: this.#products };
    }
    if (name === "list_discounts") {
      const requestedStatuses = Array.isArray(arguments_.status)
        ? new Set(arguments_.status.map(String))
        : new Set([String(arguments_.status ?? "ACTIVE")]);
      const discounts = this.#discounts.filter((discount) => requestedStatuses.has(discount.status));
      if (arguments_.all) {
        return withCoverage({
          all: {
            items: discounts,
            pages: 1,
            truncated: this.#truncated.discounts ?? false,
            total_count: discounts.length,
          },
        });
      }
      return { discounts, total_count: discounts.length };
    }
    if (name === "get_discount") {
      const id = String(arguments_.id);
      const found = this.#discounts.find((candidate) => candidate.id === id);
      if (!found) throw new Error(`Discount ${id} is not prepared in FakeBaseMcp`);
      return structuredClone(found);
    }
    if (name === "list_promocodes") {
      const status = typeof arguments_.status === "string" ? arguments_.status : undefined;
      const promocodes = this.#promocodes.filter((promocode) => !status || promocode.status === status);
      if (arguments_.all) {
        return withCoverage({
          all: {
            items: promocodes,
            pages: 1,
            truncated: this.#truncated.promocodes ?? false,
            total_count: promocodes.length,
          },
        });
      }
      return { promocodes, total_count: promocodes.length };
    }
    if (name === "get_promocode") {
      const id = String(arguments_.id);
      const found = this.#promocodes.find((candidate) => candidate.id === id);
      if (!found) throw new Error(`Promocode ${id} is not prepared in FakeBaseMcp`);
      return structuredClone(found);
    }
    if (name === "list_webhooks") return { webhooks: this.#webhooks, total_count: this.#webhooks.length };
    if (name === "get_webhook") {
      const id = String(arguments_.id);
      const found = this.#webhooks.find((candidate) => candidate.id === id);
      if (!found) throw new Error(`Webhook ${id} is not prepared in FakeBaseMcp`);
      return structuredClone(found);
    }
    if (name === "kit_request") {
      const operationId = String(arguments_.operation_id);
      const id = String((arguments_.path_params as Record<string, unknown> | undefined)?.id);
      const ids = this.#bindings[`${operationId}:${id}`] ?? [];
      if (operationId.includes("Category")) return { category_ids: ids, total_count: ids.length };
      if (operationId.includes("Collection")) return { collection_ids: ids, total_count: ids.length };
      return { variant_ids: ids, total_count: ids.length };
    }

    throw new Error(`Unsupported FakeBaseMcp tool: ${name}`);
  }

  finish(report: string): void {
    this.finalAnswer = report;
  }
}

export interface FakeCategory {
  id: string;
  title: string;
  status: "ACTIVE" | "ARCHIVED";
}

export interface FakeCollection {
  id: string;
  title: string;
  status: "ACTIVE" | "INACTIVE";
}

export interface FakeStore {
  id: string;
  slug: string;
  b2c_url?: string;
}

export interface FakeWarehouse {
  id: string;
  title: string;
  status: "ACTIVE" | "ARCHIVED";
}

export interface FakeGift {
  id: string;
  title: string;
  min_cart_total: string;
  status: "ACTIVE" | "INACTIVE";
  default_sort: "POPULARITY" | "CHEAPEST" | "EXPENSIVE" | "NEWEST" | "OLDEST";
}

type FakePageEntity =
  | "orders"
  | "products"
  | "variants"
  | "categories"
  | "warehouses"
  | "discounts"
  | "promocodes"
  | "gifts";

interface FakeStoreFixture {
  store?: FakeStore;
  orders?: FakeOrder[];
  variants?: FakeVariant[];
  products?: FakeProduct[];
  categories?: FakeCategory[];
  collections?: FakeCollection[];
  warehouses?: FakeWarehouse[];
  discounts?: FakeDiscount[];
  promocodes?: FakePromocode[];
  gifts?: FakeGift[];
  webhooks?: FakeWebhook[];
  bindings?: Record<string, string[]>;
  readErrors?: Record<string, Error>;
  truncated?: Partial<Record<"variants" | "products" | "discounts" | "promocodes", boolean>>;
  pageSize?: number | Partial<Record<FakePageEntity, number>>;
}

interface CoverageListing<T> {
  items: T[];
  coverage?: "complete" | "partial";
  received?: number;
  total_count?: number;
  pages_read?: number;
  // Compatibility fields retained by withCoverage for external consumers.
  pages?: number;
  truncated?: boolean;
}

const READ_ONLY_STORE_TOOLS = new Set([
  "get_store",
  "list_orders",
  "get_order",
  "get_order_addons",
  "list_products",
  "get_product",
  "list_variants",
  "get_variant",
  "list_categories",
  "get_category",
  "list_collections",
  "get_collection",
  "list_warehouses",
  "get_warehouse",
  "list_discounts",
  "get_discount",
  "list_promocodes",
  "get_promocode",
  "list_gifts",
  "get_gift",
  "list_webhooks",
  "get_webhook",
  "get_operation_schema",
]);

/**
 * Orders, catalog, promotions and webhooks are delegated to FakeBaseMcp; store, gift,
 * category and warehouse entities share its call journal and object arrays.
 */
export class FakeStoreMcp {
  readonly #base: FakeBaseMcp;
  readonly #store: FakeStore | undefined;
  readonly #orders: FakeOrder[];
  readonly #variants: FakeVariant[];
  readonly #products: FakeProduct[];
  readonly #categories: FakeCategory[];
  readonly #collections: FakeCollection[];
  readonly #warehouses: FakeWarehouse[];
  readonly #discounts: FakeDiscount[];
  readonly #promocodes: FakePromocode[];
  readonly #gifts: FakeGift[];
  readonly #bindings: Record<string, string[]>;
  readonly #readErrors: Record<string, Error>;
  readonly #pageSize: Record<FakePageEntity, number>;

  constructor({
    store,
    orders = [],
    variants = [],
    products = [],
    categories = [],
    collections = [],
    warehouses = [],
    discounts = [],
    promocodes = [],
    gifts = [],
    webhooks = [],
    bindings = {},
    readErrors = {},
    truncated = {},
    pageSize = 100,
  }: FakeStoreFixture = {}) {
    this.#store = store;
    this.#orders = orders;
    this.#variants = variants;
    this.#products = products;
    this.#categories = categories;
    this.#collections = collections;
    this.#warehouses = warehouses;
    this.#discounts = discounts;
    this.#promocodes = promocodes;
    this.#gifts = gifts;
    this.#bindings = bindings;
    this.#readErrors = readErrors;
    const sizeFor = (
      entity: FakePageEntity,
    ): number =>
      typeof pageSize === "number" ? pageSize : (pageSize[entity] ?? 100);
    this.#pageSize = {
      orders: sizeFor("orders"),
      products: sizeFor("products"),
      variants: sizeFor("variants"),
      categories: sizeFor("categories"),
      warehouses: sizeFor("warehouses"),
      discounts: sizeFor("discounts"),
      promocodes: sizeFor("promocodes"),
      gifts: sizeFor("gifts"),
    };
    this.#base = new FakeBaseMcp({
      orders,
      variants,
      products,
      discounts,
      promocodes,
      webhooks,
      bindings,
      readErrors,
      truncated,
    });
  }

  get calls(): RecordedToolCall[] {
    return this.#base.calls;
  }

  get writeCalls(): RecordedToolCall[] {
    return this.calls.filter((call) => {
      if (call.name === "kit_request") {
        return !String(call.arguments.operation_id).startsWith("Get");
      }
      return !READ_ONLY_STORE_TOOLS.has(call.name);
    });
  }

  get finalAnswer(): string | undefined {
    return this.#base.finalAnswer;
  }

  #record(name: string, arguments_: Record<string, unknown>): void {
    this.#base.calls.push({ name, arguments: arguments_ });
  }

  #page<T>(
    items: T[],
    entity: FakePageEntity,
    arguments_: Record<string, unknown>,
  ): { items: T[]; total_count: number } {
    const page = typeof arguments_.page === "number" ? arguments_.page : 1;
    const size = this.#pageSize[entity];
    const start = (page - 1) * size;
    return {
      items: items.slice(start, start + size),
      total_count: items.length,
    };
  }

  #preparedReadError(name: string, arguments_: Record<string, unknown>): Error | undefined {
    const page = typeof arguments_.page === "number" ? arguments_.page : undefined;
    return (page ? this.#readErrors[`${name}:${page}`] : undefined) ?? this.#readErrors[name];
  }

  async call(name: string, arguments_: Record<string, unknown>): Promise<unknown> {
    if (name === "get_store") {
      this.#record(name, arguments_);
      if (this.#readErrors[name]) throw this.#readErrors[name];
      if (!this.#store) throw new Error("Store is not prepared in FakeStoreMcp");
      return structuredClone(this.#store);
    }

    if (name === "list_orders") {
      this.#record(name, arguments_);
      const error = this.#preparedReadError(name, arguments_);
      if (error) throw error;
      const page = this.#page(this.#orders, "orders", arguments_);
      return { orders: page.items, total_count: page.total_count };
    }

    if (name === "list_variants" && arguments_.all !== true) {
      this.#record(name, arguments_);
      const error = this.#preparedReadError(name, arguments_);
      if (error) throw error;
      const statuses = Array.isArray(arguments_.status)
        ? new Set(arguments_.status.map(String))
        : undefined;
      const filtered = this.#variants.filter(
        (variant) => !statuses || statuses.has(variant.status),
      );
      const page = this.#page(filtered, "variants", arguments_);
      return { variants: page.items, total_count: page.total_count };
    }

    if (name === "list_products" && arguments_.all !== true) {
      this.#record(name, arguments_);
      const error = this.#preparedReadError(name, arguments_);
      if (error) throw error;
      const page = this.#page(this.#products, "products", arguments_);
      return { products: page.items, total_count: page.total_count };
    }

    if (name === "list_categories") {
      this.#record(name, arguments_);
      const error = this.#preparedReadError(name, arguments_);
      if (error) throw error;
      const statuses = Array.isArray(arguments_.status)
        ? new Set(arguments_.status.map(String))
        : undefined;
      const filtered = this.#categories.filter(
        (category) => !statuses || statuses.has(category.status),
      );
      const page = this.#page(filtered, "categories", arguments_);
      return { categories: page.items, total_count: page.total_count };
    }

    if (name === "list_warehouses") {
      this.#record(name, arguments_);
      const error = this.#preparedReadError(name, arguments_);
      if (error) throw error;
      const statuses = Array.isArray(arguments_.status)
        ? new Set(arguments_.status.map(String))
        : undefined;
      const filtered = this.#warehouses.filter(
        (warehouse) => !statuses || statuses.has(warehouse.status),
      );
      const page = this.#page(filtered, "warehouses", arguments_);
      return { warehouses: page.items, total_count: page.total_count };
    }

    if (name === "list_discounts" && arguments_.all !== true) {
      this.#record(name, arguments_);
      const error = this.#preparedReadError(name, arguments_);
      if (error) throw error;
      const statuses = Array.isArray(arguments_.status)
        ? new Set(arguments_.status.map(String))
        : new Set([String(arguments_.status ?? "ACTIVE")]);
      const filtered = this.#discounts.filter((discount) => statuses.has(discount.status));
      const page = this.#page(filtered, "discounts", arguments_);
      return { discounts: page.items, total_count: page.total_count };
    }

    if (name === "list_promocodes" && arguments_.all !== true) {
      this.#record(name, arguments_);
      const error = this.#preparedReadError(name, arguments_);
      if (error) throw error;
      const status = typeof arguments_.status === "string" ? arguments_.status : undefined;
      const filtered = this.#promocodes.filter(
        (promocode) => !status || promocode.status === status,
      );
      const page = this.#page(filtered, "promocodes", arguments_);
      return { promocodes: page.items, total_count: page.total_count };
    }

    if (name === "get_operation_schema") {
      this.#record(name, arguments_);
      if (this.#readErrors[name]) throw this.#readErrors[name];
      return {
        operationId: arguments_.operation_id,
        requestSchema: { type: "object" },
      };
    }

    if (name === "kit_request" && String(arguments_.operation_id).includes("Gift")) {
      this.#record(name, arguments_);
      const operationId = String(arguments_.operation_id);
      const readError =
        this.#readErrors[`kit_request:${operationId}`] ?? this.#readErrors[operationId];
      if (readError && operationId.startsWith("Get")) throw readError;
      const id = String(
        (arguments_.path_params as Record<string, unknown> | undefined)?.id ?? "",
      );

      if (operationId === "GetGifts") {
        const status = String(
          (arguments_.query as Record<string, unknown> | undefined)?.status ?? "",
        );
        const gifts = this.#gifts.filter((gift) => !status || gift.status === status);
        const page = this.#page(gifts, "gifts", {
          ...((arguments_.query as Record<string, unknown> | undefined) ?? {}),
        });
        return { gifts: structuredClone(page.items), total_count: page.total_count };
      }
      if (operationId === "GetGiftById") {
        const found = this.#gifts.find((candidate) => candidate.id === id);
        if (!found) throw new Error(`Gift ${id} is not prepared in FakeStoreMcp`);
        return structuredClone(found);
      }
      if (operationId === "GetGiftVariants") {
        const variantIds = this.#bindings[`GetGiftVariants:${id}`] ?? [];
        return { variant_ids: [...variantIds], total_count: variantIds.length };
      }
    }

    if (name === "get_category") {
      this.#record(name, arguments_);
      if (this.#readErrors[name]) throw this.#readErrors[name];
      const id = String(arguments_.id);
      const found = this.#categories.find((candidate) => candidate.id === id);
      if (!found) throw new Error(`Category ${id} is not prepared in FakeStoreMcp`);
      return structuredClone(found);
    }

    if (name === "get_collection") {
      this.#record(name, arguments_);
      if (this.#readErrors[name]) throw this.#readErrors[name];
      const id = String(arguments_.id);
      const found = this.#collections.find((candidate) => candidate.id === id);
      if (!found) throw new Error(`Collection ${id} is not prepared in FakeStoreMcp`);
      return structuredClone(found);
    }

    return this.#base.call(name, arguments_);
  }

  finish(report: string): void {
    this.#base.finish(report);
  }
}
