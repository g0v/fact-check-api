import { Buffer } from "node:buffer";
import type { Context } from "hono";
import type { ApiBindings, ApiEnv } from "../types/fact-check";
import { LIMITS } from "../config";
import { ApiError } from "../utils/errors";
import { readLimitedText } from "../utils/http";
import { validatePublicUrl } from "../utils/url";

// Nano（XNO）付款為選用 scheme：未設定任何 NANO_* 設定時完全停用，既有 x402 行為不變。
export const NANO_PAYMENT_HEADER = "NANO-PAYMENT";
export const NANO_PAYMENT_REQUIRED_HEADER = "NANO-PAYMENT-REQUIRED";
export const NANO_PAYMENT_RESPONSE_HEADER = "NANO-PAYMENT-RESPONSE";

// 1 XNO = 10^30 raw；所有金額一律以 BigInt 計算，不使用浮點數。
const RAW_PER_XNO = 10n ** 30n;
// 訂單標記：報價的最低 12 位 raw 是每張訂單隨機產生的標記（價值低於 10^-18 XNO），
// 讓鏈上公開的 send block 只能對應簽發給付款者的那張訂單，旁觀者無法搶先認領。
const ORDER_TAG_MODULUS = 10n ** 12n;
// 訂單效期：報價自簽發起凍結 15 分鐘（付款期限）。
export const NANO_ORDER_TTL_MS = 900_000;
// 兌換期限：自簽發起 58 分鐘內，已付款的 block 可兌換一次成功查核（含 core 失敗後重試）；
// 鏈上付款無法自動退款，因此兌換期限長於付款期限。claim TTL 為兌換期限後 60 秒，低於 DO 的 1 小時上限。
export const NANO_REDEEM_WINDOW_MS = 3_480_000;
const CLAIM_GRACE_MS = 60_000;
const ORDER_DOMAIN = "fact-check-api:nano-order:v1";
const MAX_HEADER_LENGTH = 4_096;
const MAX_RPC_RESPONSE_BYTES = 64_000;
const ACCOUNT_PATTERN = /^(?:nano|xrb)_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$/;
const BLOCK_HASH_PATTERN = /^[\dA-F]{64}$/;
const RAW_PATTERN = /^[1-9]\d{0,39}$/;

export type NanoConfiguration = {
  account: string;
  rpcUrl: URL;
  priceRaw: bigint;
  allowPrivateRpc: boolean;
  secret: string;
};

type NanoOrder = { v: 1; id: string; account: string; amount: string; iat: number; exp: number };

function configuredValue(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeAccount(account: string): string {
  return account.replace(/^xrb_/, "nano_");
}

// 將十進位 XNO 字串轉成 raw；最多 30 位小數，拒絕 0 與非十進位格式。
export function parseXnoToRaw(value: string): bigint {
  const match = /^(\d{1,9})(?:\.(\d{1,30}))?$/.exec(value);
  if (!match) throw new Error("NANO_PRICE 必須是十進位 XNO 金額，最多 30 位小數。");
  const raw = BigInt(match[1]) * RAW_PER_XNO + BigInt((match[2] ?? "").padEnd(30, "0"));
  if (raw <= 0n) throw new Error("NANO_PRICE 必須大於 0。");
  return raw;
}

function nanoRpcUrl(value: string, allowPrivate: boolean): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("NANO_RPC_URL 格式不正確。");
  }
  if (url.username || url.password) throw new Error("NANO_RPC_URL 不可包含帳號密碼。");
  if (allowPrivate) {
    if (!["http:", "https:"].includes(url.protocol)) {
      throw new Error("NANO_RPC_URL 必須是 HTTP／HTTPS 網址。");
    }
    return url;
  }
  // 未明確開啟 NANO_RPC_ALLOW_PRIVATE 時，只允許公開 HTTPS 主機，拒絕 loopback 與內網。
  if (url.protocol !== "https:") throw new Error("NANO_RPC_URL 必須使用 HTTPS。");
  try {
    return validatePublicUrl(value);
  } catch {
    throw new Error("NANO_RPC_URL 不可指向 loopback、內網或保留位址。");
  }
}

const configurationCache = new WeakMap<ApiBindings, NanoConfiguration | null>();

// 任一 NANO_* 設定存在即視為啟用，其餘必要設定缺少時拒絕啟動，不以部分設定放行。
export function nanoConfiguration(env: ApiBindings): NanoConfiguration | undefined {
  const cached = configurationCache.get(env);
  if (cached !== undefined) return cached ?? undefined;
  const account = configuredValue(env.NANO_RECEIVE_ADDRESS);
  const rpcUrl = configuredValue(env.NANO_RPC_URL);
  const price = configuredValue(env.NANO_PRICE);
  const secret = configuredValue(env.NANO_ORDER_SECRET);
  if (!account && !rpcUrl && !price && !secret) {
    configurationCache.set(env, null);
    return undefined;
  }
  if (!account || !rpcUrl || !price || !secret) {
    throw new Error(
      "Nano 付款設定 NANO_RECEIVE_ADDRESS、NANO_RPC_URL、NANO_PRICE、NANO_ORDER_SECRET 必須同時設定。",
    );
  }
  if (!ACCOUNT_PATTERN.test(account)) throw new Error("NANO_RECEIVE_ADDRESS 格式不正確。");
  if (secret.length < 32) throw new Error("NANO_ORDER_SECRET 至少需要 32 個字元。");
  const allowPrivateRpc = configuredValue(env.NANO_RPC_ALLOW_PRIVATE) === "true";
  const configuration: NanoConfiguration = {
    account: normalizeAccount(account),
    rpcUrl: nanoRpcUrl(rpcUrl, allowPrivateRpc),
    priceRaw: parseXnoToRaw(price),
    allowPrivateRpc,
    secret,
  };
  configurationCache.set(env, configuration);
  return configuration;
}

export function isNanoConfigured(env: ApiBindings): boolean {
  return [env.NANO_RECEIVE_ADDRESS, env.NANO_RPC_URL, env.NANO_PRICE, env.NANO_ORDER_SECRET].some(
    (value) => configuredValue(value).length > 0,
  );
}

async function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

// 簽章輸入為固定網域標籤與單一 base64url JSON 欄位，以「.」分隔；JSON 為結構化欄位，不是字串串接。
function signedInput(payload: string) {
  return new TextEncoder().encode(`${ORDER_DOMAIN}.${payload}`);
}

function randomTag(): bigint {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const value = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  return (value % (ORDER_TAG_MODULUS - 1n)) + 1n;
}

// 簽發訂單：報價在此凍結並寫入 HMAC 簽章的訂單內容，之後修改 NANO_PRICE 不影響已簽發訂單。
export async function issueNanoOrder(
  configuration: NanoConfiguration,
  now = Date.now(),
): Promise<string> {
  const base =
    ((configuration.priceRaw + ORDER_TAG_MODULUS - 1n) / ORDER_TAG_MODULUS) * ORDER_TAG_MODULUS;
  const amount = (base + randomTag()).toString();
  const order: NanoOrder = {
    v: 1,
    id: crypto.randomUUID(),
    account: configuration.account,
    amount,
    iat: now,
    exp: now + NANO_ORDER_TTL_MS,
  };
  const payload = Buffer.from(JSON.stringify(order)).toString("base64url");
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(configuration.secret, "sign"),
    signedInput(payload),
  );
  const token = `${payload}.${Buffer.from(signature).toString("base64url")}`;
  return Buffer.from(
    JSON.stringify({
      scheme: "nano",
      account: order.account,
      amount,
      expiresAt: order.exp,
      redeemBy: order.iat + NANO_REDEEM_WINDOW_MS,
      order: token,
      uri: `nano:${order.account}?amount=${amount}`,
    }),
  ).toString("base64");
}

function invalidPayment(message: string): ApiError {
  return new ApiError("INVALID_PAYMENT", message, 400);
}

function redeemDeadline(order: NanoOrder): number {
  return order.iat + NANO_REDEEM_WINDOW_MS;
}

function orderExpired(): ApiError {
  return invalidPayment("Nano 訂單已超過兌換期限，請重新取得付款要求。");
}

async function verifyOrder(configuration: NanoConfiguration, token: string): Promise<NanoOrder> {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw invalidPayment("Nano 訂單格式不正確。");
  const [payload, signature] = parts;
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(configuration.secret, "verify"),
    new Uint8Array(Buffer.from(signature, "base64url")),
    signedInput(payload),
  );
  if (!valid) throw invalidPayment("Nano 訂單簽章無效。");
  let order: Partial<NanoOrder>;
  try {
    order = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<NanoOrder>;
  } catch {
    throw invalidPayment("Nano 訂單格式不正確。");
  }
  if (
    order.v !== 1 ||
    typeof order.id !== "string" ||
    order.account !== configuration.account ||
    typeof order.amount !== "string" ||
    !RAW_PATTERN.test(order.amount) ||
    typeof order.iat !== "number" ||
    typeof order.exp !== "number" ||
    !Number.isSafeInteger(order.iat) ||
    !Number.isSafeInteger(order.exp) ||
    order.exp - order.iat !== NANO_ORDER_TTL_MS
  ) {
    throw invalidPayment("Nano 訂單內容不正確。");
  }
  if (redeemDeadline(order as NanoOrder) <= Date.now()) throw orderExpired();
  return order as NanoOrder;
}

function decodePaymentHeader(header: string): { order: string; block: string } {
  if (header.length > MAX_HEADER_LENGTH) throw invalidPayment("NANO-PAYMENT 標頭過長。");
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  } catch {
    throw invalidPayment("NANO-PAYMENT 標頭格式不正確。");
  }
  const value = decoded as { order?: unknown; block?: unknown } | null;
  if (
    !value ||
    typeof value.order !== "string" ||
    typeof value.block !== "string" ||
    !BLOCK_HASH_PATTERN.test(value.block.toUpperCase())
  ) {
    throw invalidPayment("NANO-PAYMENT 標頭格式不正確。");
  }
  return { order: value.order, block: value.block.toUpperCase() };
}

type BlockInfo = {
  confirmed?: unknown;
  subtype?: unknown;
  amount?: unknown;
  error?: unknown;
  contents?: { type?: unknown; link_as_account?: unknown } | null;
};

async function blockInfo(configuration: NanoConfiguration, hash: string): Promise<BlockInfo> {
  let text: string;
  try {
    const response = await fetch(configuration.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "block_info", json_block: "true", hash }),
      // 未開啟 NANO_RPC_ALLOW_PRIVATE 時不跟隨轉址，避免被導向內網；3xx 視為節點錯誤。
      redirect: configuration.allowPrivateRpc ? "follow" : "manual",
      signal: AbortSignal.timeout(LIMITS.fetchTimeoutMs),
    });
    if (!response.ok) throw new Error("Nano 節點回應錯誤。");
    text = await readLimitedText(response.body, MAX_RPC_RESPONSE_BYTES, LIMITS.fetchTimeoutMs);
    const parsed = JSON.parse(text) as BlockInfo | null;
    if (!parsed || typeof parsed !== "object") throw new Error("Nano 節點回應格式不正確。");
    return parsed;
  } catch {
    throw new ApiError("PAYMENT_VERIFICATION_UNAVAILABLE", "Nano 付款驗證暫時無法使用。", 502);
  }
}

// 驗證鏈上 send block：已確認、state send、收款地址相符、金額不低於凍結報價且訂單標記相符。
async function verifyBlock(
  configuration: NanoConfiguration,
  order: NanoOrder,
  hash: string,
): Promise<string> {
  const info = await blockInfo(configuration, hash);
  if (info.error !== undefined) throw invalidPayment("找不到此 Nano block。");
  if (info.confirmed !== "true" && info.confirmed !== true) {
    throw new ApiError("PAYMENT_NOT_CONFIRMED", "Nano block 尚未確認，請稍後以相同付款重試。", 409);
  }
  if (
    info.subtype !== "send" ||
    !info.contents ||
    info.contents.type !== "state" ||
    typeof info.contents.link_as_account !== "string" ||
    normalizeAccount(info.contents.link_as_account) !== configuration.account
  ) {
    throw invalidPayment("Nano block 不是付給本服務收款地址的 send block。");
  }
  if (typeof info.amount !== "string" || !RAW_PATTERN.test(info.amount)) {
    throw invalidPayment("Nano block 金額格式不正確。");
  }
  const paid = BigInt(info.amount);
  const quoted = BigInt(order.amount);
  if (paid < quoted) throw invalidPayment("Nano 付款金額低於訂單報價。");
  // 超付時只要訂單標記（最低 12 位 raw）相符即接受，超付部分不退款。
  if (paid % ORDER_TAG_MODULUS !== quoted % ORDER_TAG_MODULUS) {
    throw invalidPayment("Nano 付款金額與訂單標記不符。");
  }
  return info.amount;
}

async function blockKey(hash: string): Promise<string> {
  // 身分前綴與 EIP-3009 的 `eip3009:` 分開，不同 scheme 不會共用同一顆 claim 物件。
  return Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`nano:block:${hash}`)),
  ).toString("hex");
}

async function claimRequest(
  stub: ReturnType<NonNullable<ApiBindings["PAYMENT_CLAIM_DO"]>["get"]>,
  path: "reserve" | "release",
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await stub.fetch(`https://payment-claim/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error("付款 claim 失敗。");
  const result = (await response.json()) as Record<string, unknown> | null;
  if (!result || typeof result !== "object") throw new Error("付款 claim 回應格式不正確。");
  return result;
}

// Nano 付款流程：訂單簽章 → block_info 驗證 → block hash 原子占位 → core。
// core 回 >=400 或拋例外時釋放占位，付款者可在兌換期限內以同一 block 重試。
// 成功後占位保留至兌換期限後 60 秒，期限過後訂單本身已失效，同一 block 不能再支付。
export async function nanoPayment(
  c: Context<ApiEnv>,
  next: () => Promise<void>,
  configuration: NanoConfiguration,
  header: string,
): Promise<Response | void> {
  const namespace = c.env.PAYMENT_CLAIM_DO;
  if (!namespace) throw new ApiError("PAYMENT_CLAIM_UNAVAILABLE", "付款防重放服務未設定。", 500);
  const proof = decodePaymentHeader(header);
  const order = await verifyOrder(configuration, proof.order);
  const amount = await verifyBlock(configuration, order, proof.block);
  if (redeemDeadline(order) <= Date.now()) throw orderExpired();

  const key = await blockKey(proof.block);
  const reservationId = crypto.randomUUID();
  const stub = namespace.get(namespace.idFromName(key));
  let result: Record<string, unknown>;
  try {
    result = await claimRequest(stub, "reserve", {
      authorizationKey: key,
      reservationId,
      amount,
      expiresAt: redeemDeadline(order) + CLAIM_GRACE_MS,
    });
    if (typeof result.reserved !== "boolean") throw new Error("付款 claim 回應格式不正確。");
  } catch {
    throw new ApiError("PAYMENT_CLAIM_UNAVAILABLE", "付款防重放服務暫時無法使用。", 500);
  }
  if (!result.reserved) {
    throw new ApiError(
      "PAYMENT_ALREADY_CLAIMED",
      "此 Nano block 已用於查核請求，請以新的付款重試。",
      409,
    );
  }

  let delivered = false;
  try {
    await next();
    delivered = c.res.status < 400;
  } finally {
    if (!delivered) {
      try {
        await claimRequest(stub, "release", { reservationId });
      } catch {
        // 無法確認釋放時保留占位至到期，不放行重複使用。
      }
    }
  }
  if (!delivered) return;
  c.header(
    NANO_PAYMENT_RESPONSE_HEADER,
    Buffer.from(
      JSON.stringify({
        success: true,
        scheme: "nano",
        block: proof.block,
        amount,
        order: order.id,
      }),
    ).toString("base64"),
  );
}
