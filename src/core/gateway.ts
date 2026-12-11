/** Payment gateway abstraction + Paystack implementation (documented REST API, GHS, mobile money + cards). */

export interface InitializeInput {
  email: string;
  amountMinor: number;
  reference: string;
  callbackUrl: string;
  metadata?: Record<string, unknown>;
}
export interface InitializeResult {
  authorizationUrl: string;
  accessCode?: string;
}
export interface VerifyResult {
  status: "success" | "failed" | "abandoned" | "pending";
  amountMinor: number;
  currency: string;
  reference: string;
  channel?: string;
  gatewayTransactionId?: string;
  failureReason?: string;
}

export interface PaymentGateway {
  readonly name: "paystack";
  initialize(input: InitializeInput): Promise<InitializeResult>;
  verify(reference: string): Promise<VerifyResult>;
}

export class GatewayNotConfiguredError extends Error {
  constructor() {
    super("Payments are not configured on this site yet");
    this.name = "GatewayNotConfiguredError";
  }
}

export class PaystackGateway implements PaymentGateway {
  readonly name = "paystack" as const;
  constructor(private secretKey: string, private baseUrl = "https://api.paystack.co") {}

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${this.secretKey}`, "content-type": "application/json", ...(init?.headers ?? {}) },
    });
    const json = (await res.json().catch(() => ({}))) as { status?: boolean; message?: string; data?: T };
    if (!res.ok || json.status === false) throw new Error(`Paystack error: ${json.message ?? res.status}`);
    return json.data as T;
  }

  async initialize(input: InitializeInput): Promise<InitializeResult> {
    const data = await this.call<{ authorization_url: string; access_code: string }>("/transaction/initialize", {
      method: "POST",
      body: JSON.stringify({
        email: input.email,
        amount: input.amountMinor, // pesewas
        currency: "GHS",
        reference: input.reference,
        callback_url: input.callbackUrl,
        channels: ["mobile_money", "card", "bank_transfer"],
        metadata: input.metadata,
      }),
    });
    return { authorizationUrl: data.authorization_url, accessCode: data.access_code };
  }

  async verify(reference: string): Promise<VerifyResult> {
    const d = await this.call<{
      status: string; amount: number; currency: string; reference: string;
      channel?: string; id?: number; gateway_response?: string;
    }>(`/transaction/verify/${encodeURIComponent(reference)}`);
    const status = (["success", "failed", "abandoned"].includes(d.status) ? d.status : "pending") as VerifyResult["status"];
    return {
      status,
      amountMinor: d.amount,
      currency: d.currency,
      reference: d.reference,
      channel: d.channel,
      gatewayTransactionId: d.id != null ? String(d.id) : undefined,
      failureReason: status === "failed" ? d.gateway_response : undefined,
    };
  }
}

/** Test double: lets tests script what the "gateway" reports. */
export class FakeGateway implements PaymentGateway {
  readonly name = "paystack" as const;
  results = new Map<string, VerifyResult>();
  initialized: InitializeInput[] = [];
  async initialize(input: InitializeInput) {
    this.initialized.push(input);
    return { authorizationUrl: `https://checkout.example/${input.reference}` };
  }
  async verify(reference: string): Promise<VerifyResult> {
    return (
      this.results.get(reference) ?? { status: "pending", amountMinor: 0, currency: "GHS", reference }
    );
  }
}
