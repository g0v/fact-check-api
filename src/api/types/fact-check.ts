export type FactCheckInput = { text: string; url?: string };

export type DurableObjectNamespaceLike = {
  idFromName(name: string): unknown;
  get(id: unknown): {
    fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  };
};

export type ServiceBindingLike = {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
};

export type ApiBindings = {
  PAY_TO?: string;
  X402_NETWORK?: string;
  X402_PRICE?: string;
  FACILITATOR_URL?: string;
  FACILITATOR_AUTH_TOKEN?: string;
  CDP_API_KEY_ID?: string;
  CDP_API_KEY_SECRET?: string;
  // 選用 Nano（XNO）付款；四項須同時設定才啟用，全部未設定時停用。
  NANO_RECEIVE_ADDRESS?: string;
  NANO_RPC_URL?: string;
  NANO_PRICE?: string;
  NANO_ORDER_SECRET?: string;
  // 設為 "true" 才允許 NANO_RPC_URL 使用 HTTP、內網／loopback 主機並跟隨轉址。
  NANO_RPC_ALLOW_PRIVATE?: string;
  PAYMENT_CLAIM_DO?: DurableObjectNamespaceLike;
  RATE_LIMITER?: {
    limit(options: { key: string }): Promise<{ success: boolean }>;
  };
  RATE_LIMIT_WINDOW_MS?: string | number;
  RATE_LIMIT_DO?: DurableObjectNamespaceLike;
  FACT_CHECK_CORE?: ServiceBindingLike;
};

export type ApiEnv = {
  Bindings: ApiBindings;
  Variables: { requestId: string };
};
