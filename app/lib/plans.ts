export type PlanId = "starter" | "pro" | "ultimate";

export interface ServerPlanConfig {
  id: PlanId;
  name: string;
  amount: string;
  currency: "USD";
  credits: number;
}

export const SERVER_PLAN_CATALOG: Readonly<Record<PlanId, ServerPlanConfig>> = Object.freeze({
  starter: { id: "starter", name: "Starter Plan", amount: "9.00", currency: "USD", credits: 20 },
  pro: { id: "pro", name: "Pro Plan", amount: "19.00", currency: "USD", credits: 60 },
  ultimate: { id: "ultimate", name: "Ultimate Plan", amount: "39.00", currency: "USD", credits: 150 },
});

export function getPayPalApiBase(): string {
  return process.env.PAYPAL_ENV === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";
}

export async function getPayPalAccessToken(): Promise<string> {
  const clientId = process.env.PAYPAL_CLIENT_ID || process.env.NEXT_PUBLIC_PAYPAL_CLIENT_ID;
  const clientSecret = process.env.PAYPAL_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("PayPal 서버 인증 키(PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET)가 설정되지 않았습니다.");
  }
  const auth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const res = await fetch(`${getPayPalApiBase()}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    throw new Error(`PayPal 토큰 발급 실패 (${res.status})`);
  }
  const data = await res.json();
  return data.access_token as string;
}
