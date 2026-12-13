import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { api } from "../src/api";
import {
  parseXnoToRaw,
  NANO_ORDER_TTL_MS,
  NANO_REDEEM_WINDOW_MS,
} from "../src/api/middleware/nano";
import type { ApiBindings, ServiceBindingLike } from "../src/api/types/fact-check";
import { paymentClaimNamespace } from "./fixtures/payment-claim";

const network = "eip155:8453";
const facilitatorUrl = "https://facilitator.example.test";
const rpcUrl = "https://nano-rpc.example.com/rpc";
// 測試用格式正確的 Nano 地址，非真實收款地址。
const receiveAddress = `nano_1${"q".repeat(59)}`;
const otherAddress = `nano_3${"z".repeat(59)}`;
const orderSecret = "test-nano-order-secret-placeholder-0123456789";
const blockA = "A".repeat(64);
const blockB = "B".repeat(64);
const RAW = 10n ** 30n;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Block = {
  confirmed?: string;
  subtype?: string;
  amount?: string;
  destination?: string;
  type?: string;
};

function coreBinding(handler: (request: Request) => Promise<Response>): ServiceBindingLike {
  return { fetch: vi.fn(handler) };
}

function environment(core: ServiceBindingLike, extra: Partial<ApiBindings> = {}): ApiBindings {
  return {
    FACT_CHECK_CORE: core,
    PAYMENT_CLAIM_DO: paymentClaimNamespace(),
    PAY_TO: "0x06818A198832EcEE8Dc8f9B1492C8915921EfEAB",
    X402_NETWORK: network,
    X402_PRICE: "$0.05",
    FACILITATOR_URL: facilitatorUrl,
    NANO_RECEIVE_ADDRESS: receiveAddress,
    NANO_RPC_URL: rpcUrl,
    NANO_PRICE: "0.01",
    NANO_ORDER_SECRET: orderSecret,
    ...extra,
  };
}

// 同一 fetch 模擬 x402 facilitator 與 Nano 節點；節點以 block_info 回傳 blocks 中的內容。
function networkFetch(
  blocks: Map<string, Block>,
  options: { rpcStatus?: number; rpcThrows?: boolean; rpcLocation?: string } = {},
) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === new URL(rpcUrl).origin || url.hostname === "127.0.0.1") {
      if (options.rpcThrows) throw new Error("節點連線失敗");
      if (options.rpcLocation) {
        return new Response(null, { status: 302, headers: { Location: options.rpcLocation } });
      }
      if (options.rpcStatus) return new Response("節點錯誤", { status: options.rpcStatus });
      const body = (await request.json()) as { action: string; hash: string };
      const block = blocks.get(body.hash);
      if (body.action !== "block_info" || !block) {
        return Response.json({ error: "Block not found" });
      }
      return Response.json({
        block_account: otherAddress,
        amount: block.amount,
        balance: "0",
        confirmed: block.confirmed ?? "true",
        subtype: block.subtype ?? "send",
        contents: {
          type: block.type ?? "state",
          link_as_account: block.destination ?? receiveAddress,
        },
      });
    }
    if (url.pathname.endsWith("/supported")) {
      return Response.json({
        kinds: [{ x402Version: 2, scheme: "exact", network }],
        extensions: [],
      });
    }
    return Response.json({ isValid: false, invalidReason: "測試不使用 x402 付款。" });
  });
}

type Challenge = {
  scheme: string;
  account: string;
  amount: string;
  expiresAt: number;
  redeemBy: number;
  order: string;
  uri: string;
};

async function challenge(env: ApiBindings): Promise<Challenge> {
  const response = await api.request("/fact-check?text=測試主張", {}, env);
  expect(response.status).toBe(402);
  const header = response.headers.get("NANO-PAYMENT-REQUIRED");
  expect(header).toBeTruthy();
  return JSON.parse(Buffer.from(header!, "base64").toString("utf8")) as Challenge;
}

function proof(order: string, block: string): string {
  return Buffer.from(JSON.stringify({ order, block })).toString("base64");
}

function pay(env: ApiBindings, order: string, block: string) {
  return api.request(
    "/fact-check",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "NANO-PAYMENT": proof(order, block) },
      body: JSON.stringify({ text: "測試主張" }),
    },
    env,
  );
}

describe("Nano 付款 scheme", () => {
  it("parseXnoToRaw 以 BigInt 將 XNO 轉成 raw，拒絕 0 與非十進位格式", () => {
    expect(parseXnoToRaw("1")).toBe(RAW);
    expect(parseXnoToRaw("0.05")).toBe(5n * 10n ** 28n);
    expect(parseXnoToRaw(`0.${"0".repeat(29)}1`)).toBe(1n);
    for (const value of ["0", "0.0", "1e3", "-1", ".5", `0.${"0".repeat(30)}1`, "abc"]) {
      expect(() => parseXnoToRaw(value)).toThrow();
    }
  });

  it("未設定 NANO_* 時，402 不含 Nano 訂單、NANO-PAYMENT 被忽略且 CORS 不變", async () => {
    const fetcher = networkFetch(new Map());
    vi.stubGlobal("fetch", fetcher);
    const core = coreBinding(async () => Response.json({ ok: true }));
    const env = environment(core, {
      NANO_RECEIVE_ADDRESS: undefined,
      NANO_RPC_URL: undefined,
      NANO_PRICE: undefined,
      NANO_ORDER_SECRET: undefined,
    });
    const response = await api.request(
      "/fact-check?text=測試",
      { headers: { "NANO-PAYMENT": proof("x.y", blockA) } },
      env,
    );
    expect(response.status).toBe(402);
    expect(response.headers.has("NANO-PAYMENT-REQUIRED")).toBe(false);
    expect(response.headers.get("Access-Control-Allow-Headers")).not.toContain("NANO");
    expect(fetcher.mock.calls.some(([input]) => String(input).startsWith(rpcUrl))).toBe(false);
    expect(core.fetch).not.toHaveBeenCalled();
  });

  it("402 附上凍結報價的 Nano 訂單，金額含隨機訂單標記且不低於 NANO_PRICE", async () => {
    vi.stubGlobal("fetch", networkFetch(new Map()));
    const core = coreBinding(async () => Response.json({ ok: true }));
    const env = environment(core);
    const first = await challenge(env);
    const second = await challenge(env);
    const price = parseXnoToRaw("0.01");
    for (const order of [first, second]) {
      expect(order).toMatchObject({ scheme: "nano", account: receiveAddress });
      expect(BigInt(order.amount) > price).toBe(true);
      expect(BigInt(order.amount) < price + 2n * 10n ** 12n).toBe(true);
      expect(order.uri).toBe(`nano:${receiveAddress}?amount=${order.amount}`);
      expect(order.expiresAt - Date.now()).toBeLessThanOrEqual(NANO_ORDER_TTL_MS);
      expect(order.redeemBy - order.expiresAt).toBe(NANO_REDEEM_WINDOW_MS - NANO_ORDER_TTL_MS);
    }
    expect(first.amount).not.toBe(second.amount);
    const preflight = await api.request("/fact-check", { method: "OPTIONS" }, env);
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("NANO-PAYMENT");
    expect(preflight.headers.get("Access-Control-Expose-Headers")).toContain(
      "NANO-PAYMENT-REQUIRED",
    );
    expect(core.fetch).not.toHaveBeenCalled();
  });

  it("已確認且金額相符的 send block 進入 core 一次，並回 NANO-PAYMENT-RESPONSE", async () => {
    const blocks = new Map<string, Block>();
    const fetcher = networkFetch(blocks);
    vi.stubGlobal("fetch", fetcher);
    const core = coreBinding(async () => Response.json({ status: "completed" }));
    const env = environment(core);
    const order = await challenge(env);
    blocks.set(blockA, { amount: order.amount });

    const response = await pay(env, order.order, blockA.toLowerCase());
    expect(response.status).toBe(200);
    expect(core.fetch).toHaveBeenCalledTimes(1);
    const receipt = JSON.parse(
      Buffer.from(response.headers.get("NANO-PAYMENT-RESPONSE")!, "base64").toString("utf8"),
    );
    expect(receipt).toMatchObject({
      success: true,
      scheme: "nano",
      block: blockA,
      amount: order.amount,
    });
    const rpcCall = fetcher.mock.calls.find(([input]) => String(input).startsWith(rpcUrl))!;
    expect(rpcCall[1]).toMatchObject({ method: "POST", redirect: "manual" });
    expect(JSON.parse(String(rpcCall[1]!.body))).toEqual({
      action: "block_info",
      json_block: "true",
      hash: blockA,
    });
  });

  it("同一 block 並發與重放只執行一次 core，且不能再支付另一張訂單", async () => {
    const blocks = new Map<string, Block>();
    vi.stubGlobal("fetch", networkFetch(blocks));
    const core = coreBinding(async () => Response.json({ status: "completed" }));
    const env = environment(core);
    const order = await challenge(env);
    blocks.set(blockA, { amount: order.amount });

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => pay(env, order.order, blockA)),
    );
    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
    const conflicts = responses.filter((response) => response.status === 409);
    expect(conflicts).toHaveLength(4);
    for (const response of conflicts) {
      expect(await response.json()).toMatchObject({ error: "PAYMENT_ALREADY_CLAIMED" });
    }
    expect((await pay(env, order.order, blockA)).status).toBe(409);

    const another = await challenge(env);
    const reused = await pay(env, another.order, blockA);
    expect(reused.status).toBe(400);
    expect(await reused.json()).toMatchObject({ error: "INVALID_PAYMENT" });
    expect(core.fetch).toHaveBeenCalledTimes(1);
  });

  it("Nano claim key 與 x402 分開，為 nano:block:<hash> 的 SHA-256", async () => {
    const blocks = new Map<string, Block>();
    vi.stubGlobal("fetch", networkFetch(blocks));
    const core = coreBinding(async () => Response.json({ status: "completed" }));
    const namespace = paymentClaimNamespace();
    const idFromName = vi.spyOn(namespace, "idFromName");
    const env = environment(core, { PAYMENT_CLAIM_DO: namespace });
    const order = await challenge(env);
    blocks.set(blockA, { amount: order.amount });
    expect((await pay(env, order.order, blockA)).status).toBe(200);
    const expected = createHash("sha256").update(`nano:block:${blockA}`).digest("hex");
    expect(idFromName).toHaveBeenCalledWith(expected);
  });

  it("訂單報價在簽發時凍結，之後修改 NANO_PRICE 不影響已簽發訂單", async () => {
    const blocks = new Map<string, Block>();
    vi.stubGlobal("fetch", networkFetch(blocks));
    const core = coreBinding(async () => Response.json({ status: "completed" }));
    const namespace = paymentClaimNamespace();
    const order = await challenge(environment(core, { PAYMENT_CLAIM_DO: namespace }));
    blocks.set(blockA, { amount: order.amount });
    const repriced = environment(core, { PAYMENT_CLAIM_DO: namespace, NANO_PRICE: "5" });
    expect((await pay(repriced, order.order, blockA)).status).toBe(200);
  });

  it("竄改、換金鑰、換收款地址或超過兌換期限的訂單回 400，不呼叫節點或 core", async () => {
    const blocks = new Map<string, Block>();
    const fetcher = networkFetch(blocks);
    vi.stubGlobal("fetch", fetcher);
    const core = coreBinding(async () => Response.json({ status: "completed" }));
    const env = environment(core);
    const order = await challenge(env);
    blocks.set(blockA, { amount: "1" });
    const [payload, signature] = order.order.split(".");
    const forged = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    forged.amount = "1";
    const tampered = `${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${signature}`;
    const cases: [ApiBindings, string][] = [
      [env, tampered],
      [environment(core, { NANO_ORDER_SECRET: `${orderSecret}-rotated` }), order.order],
      [environment(core, { NANO_RECEIVE_ADDRESS: otherAddress }), order.order],
      [env, "not-a-token"],
    ];
    for (const [target, token] of cases) {
      const response = await pay(target, token, blockA);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "INVALID_PAYMENT" });
    }
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + NANO_REDEEM_WINDOW_MS + 1);
    expect((await pay(env, order.order, blockA)).status).toBe(400);
    expect(fetcher.mock.calls.some(([input]) => String(input).startsWith(rpcUrl))).toBe(false);
    expect(core.fetch).not.toHaveBeenCalled();
  });

  it("低於報價拒絕；超付且訂單標記相符時接受，標記不符拒絕", async () => {
    const blocks = new Map<string, Block>();
    vi.stubGlobal("fetch", networkFetch(blocks));
    const core = coreBinding(async () => Response.json({ status: "completed" }));
    const env = environment(core);
    const order = await challenge(env);
    const quoted = BigInt(order.amount);
    blocks.set(blockA, { amount: (quoted - 1n).toString() });
    blocks.set(blockB, { amount: (quoted + 1n).toString() });
    const blockC = "C".repeat(64);
    blocks.set(blockC, { amount: (quoted + RAW).toString() });
    expect((await pay(env, order.order, blockA)).status).toBe(400);
    expect((await pay(env, order.order, blockB)).status).toBe(400);
    expect(core.fetch).not.toHaveBeenCalled();
    expect((await pay(env, order.order, blockC)).status).toBe(200);
    expect(core.fetch).toHaveBeenCalledTimes(1);
  });

  it("未確認、非 send、收款地址不符或找不到的 block 不進入 core，未確認者確認後可重試", async () => {
    const blocks = new Map<string, Block>();
    vi.stubGlobal("fetch", networkFetch(blocks));
    const core = coreBinding(async () => Response.json({ status: "completed" }));
    const env = environment(core);
    const order = await challenge(env);
    const cases: [Block | undefined, number][] = [
      [{ amount: order.amount, confirmed: "false" }, 409],
      [{ amount: order.amount, subtype: "receive" }, 400],
      [{ amount: order.amount, destination: otherAddress }, 400],
      [{ amount: order.amount, type: "send" }, 400],
      [undefined, 400],
    ];
    for (const [block, status] of cases) {
      if (block) blocks.set(blockA, block);
      else blocks.delete(blockA);
      expect((await pay(env, order.order, blockA)).status).toBe(status);
    }
    expect(core.fetch).not.toHaveBeenCalled();
    blocks.set(blockA, { amount: order.amount });
    expect((await pay(env, order.order, blockA)).status).toBe(200);
  });

  it("core 回錯誤時釋放 block 占位，訂單效期內可用同一 block 重試", async () => {
    const blocks = new Map<string, Block>();
    vi.stubGlobal("fetch", networkFetch(blocks));
    let fail = true;
    const core = coreBinding(async () =>
      fail ? Response.json({ error: "busy" }, { status: 502 }) : Response.json({ ok: true }),
    );
    const env = environment(core);
    const order = await challenge(env);
    blocks.set(blockA, { amount: order.amount });
    const failed = await pay(env, order.order, blockA);
    expect(failed.status).toBe(502);
    expect(failed.headers.has("NANO-PAYMENT-RESPONSE")).toBe(false);
    fail = false;
    expect((await pay(env, order.order, blockA)).status).toBe(200);
    expect((await pay(env, order.order, blockA)).status).toBe(409);
  });

  it("付款確認後 core 拋例外，以相同付款證明重試成功，之後不能再次支付", async () => {
    const blocks = new Map<string, Block>();
    vi.stubGlobal("fetch", networkFetch(blocks));
    let fail = true;
    const core = coreBinding(async () => {
      if (fail) throw new Error("core 逾時");
      return Response.json({ ok: true });
    });
    const env = environment(core);
    const order = await challenge(env);
    blocks.set(blockA, { amount: order.amount });
    const failed = await pay(env, order.order, blockA);
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(failed.headers.has("NANO-PAYMENT-RESPONSE")).toBe(false);
    fail = false;
    const retried = await pay(env, order.order, blockA);
    expect(retried.status).toBe(200);
    expect(retried.headers.has("NANO-PAYMENT-RESPONSE")).toBe(true);
    expect((await pay(env, order.order, blockA)).status).toBe(409);
    expect(core.fetch).toHaveBeenCalledTimes(2);
  });

  it("付款期限過後、兌換期限內，已付款 block 仍可重試；超過兌換期限則拒絕", async () => {
    const blocks = new Map<string, Block>();
    vi.stubGlobal("fetch", networkFetch(blocks));
    let fail = true;
    const core = coreBinding(async () =>
      fail ? Response.json({ error: "busy" }, { status: 502 }) : Response.json({ ok: true }),
    );
    const namespace = paymentClaimNamespace();
    const env = environment(core, { PAYMENT_CLAIM_DO: namespace });
    const order = await challenge(env);
    blocks.set(blockA, { amount: order.amount });
    blocks.set(blockB, { amount: order.amount });
    expect((await pay(env, order.order, blockA)).status).toBe(502);
    expect((await pay(env, order.order, blockB)).status).toBe(502);

    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(order.expiresAt + 1);
    fail = false;
    expect((await pay(env, order.order, blockA)).status).toBe(200);

    // 兌換期限過後：未成功兌換的 block 不再受理；已兌換的 block 在占位清除後仍不能再支付。
    clock.mockReturnValue(now + NANO_REDEEM_WINDOW_MS + 61_000);
    await namespace.runAlarm(createHash("sha256").update(`nano:block:${blockA}`).digest("hex"));
    for (const block of [blockA, blockB]) {
      const response = await pay(env, order.order, block);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "INVALID_PAYMENT" });
    }
    const fresh = await challenge(env);
    expect((await pay(env, fresh.order, blockA)).status).toBe(400);
    expect(core.fetch).toHaveBeenCalledTimes(3);
  });

  it("節點錯誤、連線失敗或轉址回 502，不跟隨轉址也不進入 core", async () => {
    const core = coreBinding(async () => Response.json({ ok: true }));
    for (const options of [
      { rpcStatus: 500 },
      { rpcThrows: true },
      { rpcLocation: "http://127.0.0.1:7076/" },
    ]) {
      const fetcher = networkFetch(new Map(), options);
      vi.stubGlobal("fetch", fetcher);
      const env = environment(core);
      const order = await challenge(env);
      const response = await pay(env, order.order, blockA);
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ error: "PAYMENT_VERIFICATION_UNAVAILABLE" });
      expect(fetcher.mock.calls.some(([input]) => String(input).includes("127.0.0.1"))).toBe(false);
    }
    expect(core.fetch).not.toHaveBeenCalled();
  });

  it("NANO_RPC_URL 指向 loopback、內網或非 HTTPS，或設定不完整時拒絕啟動", async () => {
    const fetcher = networkFetch(new Map());
    vi.stubGlobal("fetch", fetcher);
    const core = coreBinding(async () => Response.json({ ok: true }));
    const invalid: Partial<ApiBindings>[] = [
      { NANO_RPC_URL: "http://127.0.0.1:7076" },
      { NANO_RPC_URL: "https://127.0.0.1:7076" },
      { NANO_RPC_URL: "https://10.0.0.5/rpc" },
      { NANO_RPC_URL: "https://[::1]/rpc" },
      { NANO_RPC_URL: "https://localhost/rpc" },
      { NANO_RPC_URL: "https://node.internal/rpc" },
      { NANO_RPC_URL: "http://nano-rpc.example.com/rpc" },
      { NANO_RPC_URL: "https://user:pass@nano-rpc.example.com/rpc" },
      { NANO_ORDER_SECRET: undefined },
      { NANO_ORDER_SECRET: "too-short" },
      { NANO_PRICE: "0" },
      { NANO_RECEIVE_ADDRESS: "0x06818A198832EcEE8Dc8f9B1492C8915921EfEAB" },
    ];
    for (const extra of invalid) {
      const response = await api.request(
        "/fact-check?text=測試",
        { headers: { "NANO-PAYMENT": proof("x.y", blockA) } },
        environment(core, extra),
      );
      expect(response.status).toBe(500);
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect(core.fetch).not.toHaveBeenCalled();
  });

  it("NANO_RPC_ALLOW_PRIVATE=true 時才允許內網 HTTP 節點並跟隨轉址", async () => {
    const blocks = new Map<string, Block>();
    const fetcher = networkFetch(blocks);
    vi.stubGlobal("fetch", fetcher);
    const core = coreBinding(async () => Response.json({ ok: true }));
    const env = environment(core, {
      NANO_RPC_URL: "http://127.0.0.1:7076",
      NANO_RPC_ALLOW_PRIVATE: "true",
    });
    const order = await challenge(env);
    blocks.set(blockA, { amount: order.amount });
    expect((await pay(env, order.order, blockA)).status).toBe(200);
    const rpcCall = fetcher.mock.calls.find(([input]) => String(input).includes("127.0.0.1"))!;
    expect(rpcCall[1]).toMatchObject({ redirect: "follow" });
  });

  it("NANO-PAYMENT 格式錯誤或與 x402 標頭同時提供時回 400", async () => {
    const fetcher = networkFetch(new Map());
    vi.stubGlobal("fetch", fetcher);
    const core = coreBinding(async () => Response.json({ ok: true }));
    const env = environment(core);
    const order = await challenge(env);
    const headers: Record<string, string>[] = [
      { "NANO-PAYMENT": "%%%" },
      { "NANO-PAYMENT": proof(order.order, "1234") },
      { "NANO-PAYMENT": "A".repeat(5000) },
      { "NANO-PAYMENT": proof(order.order, blockA), "PAYMENT-SIGNATURE": "x" },
      { "NANO-PAYMENT": proof(order.order, blockA), "X-PAYMENT": "x" },
    ];
    for (const header of headers) {
      const response = await api.request("/fact-check?text=測試", { headers: header }, env);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "INVALID_PAYMENT" });
    }
    expect(fetcher.mock.calls.some(([input]) => String(input).startsWith(rpcUrl))).toBe(false);
    expect(core.fetch).not.toHaveBeenCalled();
  });
});
