import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export type PaymentProviderConfig = {
  keyId: string;
  keySecret: string;
  webhookSecret?: string;
};

export function getPaymentProviderConfig(environment: NodeJS.ProcessEnv = process.env) {
  const keyId = environment.RAZORPAY_KEY_ID;
  const keySecret = environment.RAZORPAY_KEY_SECRET;
  const webhookSecret = environment.RAZORPAY_WEBHOOK_SECRET;
  if (!keyId && !keySecret && !webhookSecret) return undefined;
  if (!keyId || !keySecret) {
    throw new Error("RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must both be configured");
  }
  return { keyId, keySecret, webhookSecret } satisfies PaymentProviderConfig;
}

export function getApplicationFeePaise(environment: NodeJS.ProcessEnv = process.env) {
  const value = environment.APPLICATION_FEE_PAISE ?? "10000";
  const amount = Number(value);
  if (!Number.isSafeInteger(amount) || amount < 100) {
    throw new Error("APPLICATION_FEE_PAISE must be an integer of at least 100 paise");
  }
  return amount;
}

export function razorpayReceipt(applicantId: string) {
  return `app-${createHash("sha256").update(applicantId).digest("hex").slice(0, 32)}`;
}

export async function createRazorpayOrder(
  config: PaymentProviderConfig,
  applicantId: string,
  amountPaise: number
) {
  const response = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${config.keyId}:${config.keySecret}`).toString("base64")}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      amount: amountPaise,
      currency: "INR",
      receipt: razorpayReceipt(applicantId),
      notes: { applicantId }
    }),
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) {
    console.error(`Razorpay order creation failed with HTTP ${response.status}`);
    throw new Error("Razorpay could not create the payment order");
  }
  const order = await response.json() as { id?: unknown; amount?: unknown; currency?: unknown };
  if (typeof order.id !== "string" || order.amount !== amountPaise || order.currency !== "INR") {
    throw new Error("Razorpay returned an order with unexpected amount or currency");
  }
  return { orderId: order.id, amountPaise };
}

export async function getRazorpayCapturedPayment(config: PaymentProviderConfig, paymentId: string) {
  const response = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
    headers: {
      authorization: `Basic ${Buffer.from(`${config.keyId}:${config.keySecret}`).toString("base64")}`
    },
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) {
    console.error(`Razorpay payment lookup failed with HTTP ${response.status}`);
    throw new Error("Razorpay could not confirm the payment status");
  }
  const payment = await response.json() as {
    id?: unknown;
    order_id?: unknown;
    amount?: unknown;
    currency?: unknown;
    status?: unknown;
  };
  if (payment.id !== paymentId || typeof payment.order_id !== "string" ||
    !Number.isSafeInteger(payment.amount) || payment.currency !== "INR" ||
    (payment.status !== "created" && payment.status !== "captured" &&
      payment.status !== "authorized" && payment.status !== "failed" && payment.status !== "refunded")) {
    throw new Error("Razorpay returned invalid payment details");
  }
  return {
    paymentId,
    orderId: payment.order_id,
    amountPaise: Number(payment.amount),
    currency: payment.currency,
    status: payment.status
  } as const;
}

export function verifyRazorpayPaymentSignature(
  orderId: string,
  paymentId: string,
  signature: string,
  keySecret: string
) {
  const expected = createHmac("sha256", keySecret).update(`${orderId}|${paymentId}`).digest();
  let received: Buffer;
  try {
    received = Buffer.from(signature, "hex");
  } catch {
    return false;
  }
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export function verifyRazorpayWebhookSignature(rawBody: Buffer, signature: string, secret: string) {
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  let received: Buffer;
  try {
    received = Buffer.from(signature, "hex");
  } catch {
    return false;
  }
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export type TwilioChannel = "sms" | "whatsapp";

export function isTwilioConfigured(environment: NodeJS.ProcessEnv = process.env) {
  return Boolean(environment.TWILIO_ACCOUNT_SID || environment.TWILIO_AUTH_TOKEN ||
    environment.TWILIO_SMS_FROM || environment.TWILIO_WHATSAPP_FROM);
}

export function validateTwilioConfiguration(environment: NodeJS.ProcessEnv = process.env) {
  if (!isTwilioConfigured(environment)) return false;
  if (!environment.TWILIO_ACCOUNT_SID || !environment.TWILIO_AUTH_TOKEN || !environment.TWILIO_SMS_FROM) {
    throw new Error("TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_SMS_FROM are required together");
  }
  return true;
}

export async function sendTwilioMessage(
  to: string,
  channel: TwilioChannel,
  environment: NodeJS.ProcessEnv = process.env
) {
  const accountSid = environment.TWILIO_ACCOUNT_SID;
  const authToken = environment.TWILIO_AUTH_TOKEN;
  const smsFrom = environment.TWILIO_SMS_FROM;
  const whatsappFrom = environment.TWILIO_WHATSAPP_FROM;
  if (!accountSid || !authToken || (channel === "sms" && !smsFrom) ||
    (channel === "whatsapp" && !whatsappFrom)) {
    return { delivered: false, reference: `CONFIG-MISSING-${channel.toUpperCase()}-${randomUUID()}` };
  }

  const channelAddress = (value: string) => `whatsapp:${value}`;
  const response = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`,
    {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        To: channel === "whatsapp" ? channelAddress(to) : to,
        From: channel === "whatsapp" ? channelAddress(whatsappFrom!) : smsFrom!,
        Body: "ParikshaHub has an update for your application. Sign in to the official portal to view details."
      }),
      signal: AbortSignal.timeout(10_000)
    }
  );
  if (!response.ok) {
    console.error(`Twilio ${channel} delivery failed with HTTP ${response.status}`);
    return { delivered: false, reference: `TWILIO-HTTP-${response.status}-${randomUUID()}` };
  }
  const result = await response.json() as { sid?: unknown };
  if (typeof result.sid !== "string" || !result.sid) {
    throw new Error("Twilio returned a successful response without a message SID");
  }
  return { delivered: true, reference: result.sid };
}

export async function sendDepartmentWebhook(
  endpoint: string,
  payload: Record<string, unknown>,
  signature: string
) {
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        "x-parikshahub-signature": `sha256=${signature}`,
        "x-parikshahub-revision": String(payload.revision)
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) {
      console.error(`Department webhook delivery failed with HTTP ${response.status}`);
    }
    return response.ok;
  } catch (error) {
    console.error(
      "Department webhook request failed",
      error instanceof Error ? error.message : "unknown network error"
    );
    return false;
  }
}
