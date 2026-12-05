/**
 * Paystack API client: payments in, bank lookups, transfers out.
 *
 * Needs PAYSTACK_SECRET_KEY. PAYSTACK_BASE_URL points tests at a pretend
 * Paystack. Amounts are whole kobo everywhere.
 */

const BASE = process.env.PAYSTACK_BASE_URL ?? "https://api.paystack.co";
const SECRET = process.env.PAYSTACK_SECRET_KEY!;

/**
 * Full transaction verification response from Paystack
 */
export interface PaystackVerifyResponse {
  status: string;
  message: string;
  data: {
    id: number;
    domain: string;
    status: string;
    reference: string;
    amount: number;
    message: string | null;
    gateway_response: string;
    paid_at: string;
    created_at: string;
    channel: string;
    currency: string;
    ip_address: string;
    metadata: Record<string, unknown>;
    log: {
      time_spent: number;
      attempts: number;
      authentication: string;
      errors: number;
      success: boolean;
      mobile: boolean;
      input: unknown[];
      channel: string | null;
      history: {
        type: string;
        message: string;
        time: number;
      }[];
    };
    fees: number | null;
    fees_split: unknown | null;
    authorization: {
      authorization_code: string;
      bin: string;
      last4: string;
      exp_month: string;
      exp_year: string;
      channel: string;
      card_type: string;
      bank: string;
      country_code: string;
      brand: string;
      reusable: boolean;
      signature: string;
      account_name: string | null;
    };
    customer: {
      id: number;
      first_name: string | null;
      last_name: string | null;
      email: string;
      customer_code: string;
      phone: string | null;
      metadata: Record<string, unknown> | null;
      risk_action: string;
    };
    plan: unknown | null;
    split: unknown;
    order_id: string | null;
    paidAt: string;
    createdAt: string;
    requested_amount: number;
    source: {
      type: string;
      source: string;
      entry_point: string;
      identifier: string | null;
    };
  };
}

/**
 * Bank information from Paystack
 */
export interface PaystackBank {
  /** Unique bank identifier */
  id: number;
  /** Bank name */
  name: string;
  /** URL-friendly bank slug */
  slug: string;
  /** Bank code (used for transfers) */
  code: string;
  /** Bank longcode for direct debits */
  longcode: string;
  /** Payment gateway provider */
  gateway: string | null;
  /** Whether bank supports direct bank payments */
  pay_with_bank: boolean;
  /** Whether bank supports bank transfers */
  pay_with_bank_transfer: boolean;
  /** Whether bank is active */
  active: boolean;
  /** Whether bank is deleted */
  is_deleted: boolean;
  /** Country where bank operates */
  country: string;
  /** Currency code (e.g., NGN, GHS) */
  currency: string;
  /** Bank account type */
  type: string;
  /** Creation timestamp */
  createdAt: string;
  /** Last update timestamp */
  updatedAt: string;
}

/**
 * Response from listing banks
 */
export interface PaystackBankListResponse {
  /** Array of bank objects */
  data: PaystackBank[];
  /** Pagination metadata */
  meta: {
    total: number;
    skipped: number;
    perPage: number;
    page: number;
    pageCount: number;
  };
}

/**
 * Account verification result
 */
export interface PaystackAccountVerification {
  /** Bank account number */
  account_number: string;
  /** Account holder's name */
  account_name: string;
  /** Bank code */
  bank_code: string;
  /** Bank name */
  bank_name: string;
}

/**
 * Details of a transfer recipient's bank account
 */
export interface TransferRecipientDetails {
  /** Card authorization code (if applicable) */
  authorization_code: string | null;
  /** Bank account number */
  account_number: string;
  /** Account holder name (if verified) */
  account_name: string | null;
  /** Bank code */
  bank_code: string;
  /** Bank name */
  bank_name: string;
}

/**
 * Transfer recipient object
 */
export interface PaystackTransferRecipient {
  /** Whether recipient is active */
  active: boolean;
  /** Creation timestamp */
  createdAt: string;
  /** Currency code */
  currency: string;
  /** Environment domain (test/live) */
  domain: string;
  /** Paystack internal ID */
  id: number;
  /** Integration ID */
  integration: number;
  /** Recipient's name */
  name: string;
  /** Unique recipient code for transfers */
  recipient_code: string;
  /** Recipient type (nuban, ghipss, mobile_money, basa) */
  type: "nuban" | "ghipss" | "mobile_money" | "basa";
  /** Last update timestamp */
  updatedAt: string;
  /** Whether recipient is deleted */
  is_deleted: boolean;
  /** Bank account details */
  details: TransferRecipientDetails;
}

/**
 * Transfer status values
 */
export type TransferStatus = "pending" | "success" | "failed";

/**
 * Transfer object from Paystack
 */
export interface PaystackTransfer {
  /** Transfer session IDs */
  transfersessionid: string[];
  /** Transfer trial IDs */
  transfertrials: string[];
  /** Environment domain (test/live) */
  domain: string;
  /** Transfer amount in smallest currency unit */
  amount: number;
  /** Currency code */
  currency: string;
  /** Unique transfer reference */
  reference: string;
  /** Source of funds (e.g., 'balance') */
  source: string;
  /** Source details */
  source_details: null;
  /** Transfer reason/narration */
  reason: string;
  /** Current transfer status */
  status: TransferStatus;
  /** Failure details if any */
  failures: null;
  /** Unique transfer code */
  transfer_code: string;
  /** Titan code if applicable */
  titan_code: null;
  /** Timestamp when transfer completed */
  transferred_at: null;
  /** Paystack internal transfer ID */
  id: number;
  /** Integration ID */
  integration: number;
  /** Request ID */
  request: number;
  /** Recipient ID */
  recipient: number;
  /** Creation timestamp */
  createdAt: string;
  /** Last update timestamp */
  updatedAt: string;
}

/**
 * Transfer event data from webhooks
 */
export interface PaystackTransferEventData {
  /** Transfer amount in kobo/pesewas */
  amount: number;
  /** Creation timestamp */
  createdAt: string;
  /** Currency code */
  currency: string;
  /** Environment domain (test/live) */
  domain: string;
  /** Failure details if any */
  failures: null;
  /** Paystack internal transfer ID */
  id: number;
  /** Integration ID */
  integration: number;
  /** Transfer reason/narration */
  reason: string;
  /** Unique transfer reference */
  reference: string;
  /** Source of funds */
  source: string;
  /** Source details */
  source_details: null;
  /** Transfer status */
  status: TransferStatus;
  /** Titan code */
  titan_code: null;
  /** Unique transfer code */
  transfer_code: string;
  /** Request ID */
  request: number;
  /** Timestamp when transfer completed */
  transferred_at: null;
  /** Last update timestamp */
  updatedAt: string;
  /** Recipient information */
  recipient: {
    /** Whether recipient is active */
    active: boolean;
    /** Creation timestamp */
    createdAt: string;
    /** Currency code */
    currency: string;
    /** Description */
    description: string;
    /** Environment domain */
    domain: string;
    /** Recipient email */
    email: string | null;
    /** Recipient ID */
    id: number;
    /** Integration ID */
    integration: number;
    /** Custom metadata */
    metadata: Record<string, unknown> | null;
    /** Recipient name */
    name: string;
    /** Unique recipient code */
    recipient_code: string;
    /** Recipient type */
    type: string;
    /** Last update timestamp */
    updatedAt: string;
    /** Whether deleted */
    is_deleted: boolean;
    /** Alias for is_deleted */
    isDeleted: boolean;
    /** Bank account details */
    details: TransferRecipientDetails;
  };
  /** Session information */
  session: {
    /** Provider */
    provider: string | null;
    /** Session ID */
    id: string | null;
  };
  /** Fee charged for transfer */
  fee_charged: number;
  /** Fees breakdown */
  fees_breakdown: null;
  /** Gateway response */
  gateway_response: null;
}

/**
 * Paystack webhook event
 */
export interface PaystackTransferEvent {
  /** Event type (e.g., 'transfer.success') */
  event: string;
  /** Event payload data */
  data: PaystackTransferEventData;
}

/**
 * Something went wrong talking to Paystack.
 *
 * `definite` is the part that matters for money. True means Paystack read the
 * request and said no. False means we don't know what happened (no reply, a
 * broken reply, a server error): the transfer may or may not be on its way,
 * so it must be looked up, never sent again.
 */
export class PaystackError extends Error {
  constructor(
    message: string,
    readonly definite: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = "PaystackError";
  }

  /** Paystack has no record of what we asked about. */
  get notFound(): boolean {
    return this.definite && (this.status === 404 || /not found/i.test(this.message));
  }
}

const TIMEOUT_MS = Number(process.env.PAYSTACK_TIMEOUT_MS ?? 15_000);

/**
 * Make an authenticated request to the Paystack API. Always ends within the
 * time limit, and only ever throws PaystackError.
 */
async function paystackRequest<T>(
  path: string,
  options: RequestInit = {},
  onBody?: (body: Record<string, unknown>) => void,
): Promise<T> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${BASE}${path}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${SECRET}`,
        "Content-Type": "application/json",
        ...options.headers,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    throw new PaystackError(
      `Paystack did not answer: ${err instanceof Error ? err.message : "network error"}`,
      false,
    );
  }

  let json: { status?: boolean; message?: string; data?: T } | null = null;
  try {
    json = JSON.parse(text);
  } catch {
    // handled below
  }
  if (!json || typeof json !== "object") {
    throw new PaystackError(
      `Paystack sent an unreadable reply (${res.status})`,
      false,
      res.status,
    );
  }
  if (!json.status || !res.ok) {
    // 5xx and 429 say nothing about whether the request was carried out
    const definite = res.status < 500 && res.status !== 429 && res.status !== 408;
    throw new PaystackError(
      json.message || `Paystack error ${res.status}`,
      definite,
      res.status,
    );
  }
  onBody?.(json as Record<string, unknown>);
  return json.data as T;
}

/** Any value placed in a Paystack address goes through here. */
const enc = encodeURIComponent;

/** Paystack amounts are whole kobo. Anything else is a bug: stop before sending. */
function wholeKobo(amount: number): number {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error(`Not a whole kobo amount: ${amount}`);
  }
  return amount;
}

/** One page of a Paystack list call, with paging details. */
interface ListResult<T> {
  data: T[];
  meta?: { pageCount?: number };
}

/** Like paystackRequest, but keeps `meta` (the page count). */
async function paystackList<T>(path: string): Promise<ListResult<T>> {
  let meta: ListResult<T>["meta"];
  const data = await paystackRequest<T[]>(path, {}, (body) => {
    meta = body.meta as ListResult<T>["meta"];
  });
  return { data: data ?? [], meta };
}

export interface PaystackSettlement {
  id: number;
  status: string;
  currency: string;
  /** Kobo paid into the cooperative's bank account. */
  total_amount: number;
  settlement_date: string;
}

export interface PaystackTransferState {
  status: string;
  reference: string;
  amount: number;
  transfer_code: string;
  fee_charged?: number;
}

/**
 * Paystack API client.
 *
 * All amounts are whole kobo. All failures are PaystackError: check
 * `definite` before deciding that something did not happen.
 */
export const paystack = {
  /** Look up money coming in, by reference. */
  verifyTransaction: (reference: string): Promise<PaystackVerifyResponse["data"]> =>
    paystackRequest(`/transaction/verify/${enc(reference)}`),

  /** Successful payments between two times, newest first. */
  listSuccessfulTransactions: (from: Date, to: Date, page = 1) =>
    paystackList<PaystackVerifyResponse["data"]>(
      `/transaction?status=success&perPage=100&page=${page}&from=${enc(from.toISOString())}&to=${enc(to.toISOString())}`,
    ),

  listTransfers: (from: Date, to: Date, page = 1) =>
    paystackList<PaystackTransferState>(
      `/transfer?perPage=100&page=${page}&from=${enc(from.toISOString())}&to=${enc(to.toISOString())}`,
    ),

  listSettlements: (from: Date, to: Date, page = 1) =>
    paystackList<PaystackSettlement>(
      `/settlement?status=success&perPage=100&page=${page}&from=${enc(from.toISOString())}&to=${enc(to.toISOString())}`,
    ),

  /** Our Paystack balance, in kobo. */
  balance: async (): Promise<number> => {
    const rows = await paystackRequest<{ currency: string; balance: number }[]>("/balance");
    const ngn = rows.find((r) => r.currency === "NGN");
    if (!ngn) throw new PaystackError("Paystack returned no naira balance", false);
    return ngn.balance;
  },

  listBanks: (params?: {
    perPage?: number;
    page?: number;
  }): Promise<PaystackBankListResponse> => {
    const query = new URLSearchParams();
    query.set("currency", "NGN");
    if (params?.perPage) query.set("perPage", params.perPage.toString());
    if (params?.page) query.set("page", params.page.toString());
    return paystackRequest<PaystackBankListResponse>(`/bank?${query.toString()}`);
  },

  /** The name a bank has for an account. Check it before paying anyone. */
  resolveAccount: (
    accountNumber: string,
    bankCode: string,
  ): Promise<PaystackAccountVerification> =>
    paystackRequest(
      `/bank/resolve?account_number=${enc(accountNumber)}&bank_code=${enc(bankCode)}`,
    ),

  createTransferRecipient: (payload: {
    name: string;
    account_number: string;
    bank_code: string;
  }): Promise<{ recipient_code: string }> =>
    paystackRequest("/transferrecipient", {
      method: "POST",
      body: JSON.stringify({ type: "nuban", currency: "NGN", ...payload }),
    }),

  /** Send money. `reference` must already be saved in payouts. */
  initiateTransfer: (payload: {
    amountKobo: number;
    recipient: string;
    reference: string;
    reason: string;
  }): Promise<PaystackTransferState> => {
    const amount = wholeKobo(payload.amountKobo);
    return paystackRequest("/transfer", {
      method: "POST",
      body: JSON.stringify({
        source: "balance",
        currency: "NGN",
        amount,
        recipient: payload.recipient,
        reference: payload.reference,
        reason: payload.reason,
      }),
    });
  },

  /** Look up money going out, by reference. */
  verifyTransfer: (reference: string): Promise<PaystackTransferState> =>
    paystackRequest(`/transfer/verify/${enc(reference)}`),

  /** Confirm a transfer with the code Paystack sent to the business phone. */
  finalizeTransfer: (payload: {
    transfer_code: string;
    otp: string;
  }): Promise<PaystackTransferState> =>
    paystackRequest("/transfer/finalize_transfer", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  /** A new code is sent; older codes stop working. */
  resendTransferOtp: (transfer_code: string): Promise<void> =>
    paystackRequest("/transfer/resend_otp", {
      method: "POST",
      body: JSON.stringify({ transfer_code, reason: "transfer" }),
    }),

  /** Send a payment back to whoever paid it. */
  refund: (reference: string, amountKobo: number): Promise<{ id: number; status: string }> =>
    paystackRequest("/refund", {
      method: "POST",
      body: JSON.stringify({ transaction: reference, amount: wholeKobo(amountKobo) }),
    }),
};
