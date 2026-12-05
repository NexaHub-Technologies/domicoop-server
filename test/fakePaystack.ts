/**
 * A pretend Paystack. It remembers payments and transfers, and can be told to
 * misbehave: lose a reply, refuse, or answer with rubbish.
 */
import crypto from "crypto";

export interface FakeCharge {
  id: number;
  reference: string;
  amount: number;
  fees: number;
  status: string;
  currency: string;
  channel: string;
  paid_at: string;
  customer: { email: string };
}
export interface FakeTransfer {
  id: number;
  reference: string;
  amount: number;
  status: string;
  transfer_code: string;
  fee_charged: number;
  currency: string;
}

export type SendMode =
  | "success"
  | "otp"
  | "pending"
  | "failed"
  | "refuse" // clear no, nothing made
  | "lost-reply" // money sent, reply never arrives
  | "lost-request" // nothing made, no reply
  | "html" // money sent, reply is a web page
  | "500"; // nothing made, server error

export const fake = {
  charges: new Map<string, FakeCharge>(),
  transfers: new Map<string, FakeTransfer>(),
  settlements: [] as unknown[],
  refunds: [] as { transaction: string; amount: number }[],
  /** How many times each thing was asked for. */
  calls: [] as string[],
  sendMode: "success" as SendMode,
  verifyDown: false,
  refundMode: "ok" as "ok" | "refuse" | "lost",
  balance: 1_000_000_000_00,
  accountName: null as string | null,
  otp: "123456",

  reset() {
    this.charges.clear();
    this.transfers.clear();
    this.settlements = [];
    this.refunds = [];
    this.calls = [];
    this.sendMode = "success";
    this.verifyDown = false;
    this.refundMode = "ok";
    this.balance = 1_000_000_000_00;
    this.accountName = null;
  },

  pay(
    reference: string,
    amount: number,
    email: string,
    extra: Partial<FakeCharge> = {},
  ): FakeCharge {
    const charge: FakeCharge = {
      id: Math.floor(Math.random() * 1e9),
      reference,
      amount,
      fees: Math.round(amount * 0.02),
      status: "success",
      currency: "NGN",
      channel: "card",
      paid_at: new Date().toISOString(),
      customer: { email },
      ...extra,
    };
    this.charges.set(reference, charge);
    return charge;
  },
};

export const sign = (text: string): string =>
  crypto.createHmac("sha512", "sk_test_pretend").update(text).digest("hex");

const ok = (data: unknown, meta?: unknown) =>
  Response.json({ status: true, message: "ok", data, meta });
const no = (status: number, message: string) =>
  Response.json({ status: false, message }, { status });
const never = () => new Promise<Response>(() => {});

export function startFakePaystack(): { url: string } {
  const server = Bun.serve({
    port: 0,
    idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url);
      const path = decodeURIComponent(url.pathname);
      const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as any) : {};
      fake.calls.push(`${req.method} ${url.pathname}`);

      if (path.startsWith("/transaction/verify/")) {
        if (fake.verifyDown) return never();
        const charge = fake.charges.get(path.slice("/transaction/verify/".length));
        return charge ? ok(charge) : no(404, "Transaction reference not found.");
      }
      if (path === "/transaction")
        return ok(
          [...fake.charges.values()].filter((c) => c.status === "success"),
          { pageCount: 1 },
        );
      if (path === "/settlement") return ok(fake.settlements, { pageCount: 1 });
      if (path === "/balance") return ok([{ currency: "NGN", balance: fake.balance }]);
      if (path === "/bank/resolve") {
        return ok({
          account_number: url.searchParams.get("account_number"),
          account_name: fake.accountName ?? "MEMBER TEST",
        });
      }
      if (path === "/transferrecipient")
        return ok({ recipient_code: `RCP_${body.account_number}` });
      if (path.startsWith("/transfer/verify/")) {
        if (fake.verifyDown) return never();
        const transfer = fake.transfers.get(path.slice("/transfer/verify/".length));
        return transfer ? ok(transfer) : no(404, "Transfer not found");
      }
      if (path === "/transfer/finalize_transfer") {
        const transfer = [...fake.transfers.values()].find(
          (t) => t.transfer_code === body.transfer_code,
        );
        if (!transfer) return no(404, "Transfer not found");
        if (body.otp !== fake.otp) return no(400, "OTP provided does not match");
        transfer.status = "success";
        return ok(transfer);
      }
      if (path === "/transfer/resend_otp") return ok(null);
      if (path === "/transfer" && req.method === "GET")
        return ok([...fake.transfers.values()], { pageCount: 1 });
      if (path === "/transfer") {
        const mode = fake.sendMode;
        if (mode === "refuse")
          return no(400, "Your balance is not enough to fulfil this request");
        if (mode === "lost-request") return never();
        if (mode === "500") return no(500, "Something went wrong");
        if (fake.transfers.has(body.reference)) return no(400, "Duplicate reference");
        const transfer: FakeTransfer = {
          id: Math.floor(Math.random() * 1e9),
          reference: body.reference,
          amount: body.amount,
          status: mode === "otp" || mode === "pending" || mode === "failed" ? mode : "success",
          transfer_code: `TRF_${crypto.randomUUID()}`,
          fee_charged: 5000,
          currency: "NGN",
        };
        fake.transfers.set(body.reference, transfer);
        if (mode === "lost-reply") return never();
        if (mode === "html") return new Response("<html>Bad gateway</html>", { status: 502 });
        return ok(transfer);
      }
      if (path === "/refund") {
        if (fake.refundMode === "refuse") return no(400, "Transaction cannot be refunded");
        if (fake.refundMode === "lost") return never();
        fake.refunds.push({ transaction: body.transaction, amount: body.amount });
        return ok({ id: fake.refunds.length, status: "pending" });
      }
      return no(404, `No pretend route for ${path}`);
    },
  });
  return { url: `http://127.0.0.1:${server.port}` };
}
