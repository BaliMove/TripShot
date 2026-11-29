import { NextRequest, NextResponse } from "next/server";
import {
  SERVER_PLAN_CATALOG,
  getPayPalAccessToken,
  getPayPalApiBase,
  type PlanId,
} from "../../../../lib/plans";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const planId = String(body?.planId || "").toLowerCase().trim() as PlanId;
    const plan = SERVER_PLAN_CATALOG[planId];

    if (!plan) {
      return NextResponse.json(
        { success: false, error: "유효하지 않은 플랜 ID입니다." },
        { status: 400 }
      );
    }

    const accessToken = await getPayPalAccessToken();
    const orderRes = await fetch(`${getPayPalApiBase()}/v2/checkout/orders`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        intent: "CAPTURE",
        application_context: {
          shipping_preference: "NO_SHIPPING",
          user_action: "PAY_NOW",
          brand_name: "TripShot.world",
        },
        purchase_units: [
          {
            custom_id: plan.id,
            description: `TripShot.world ${plan.name} (${plan.credits} credits)`,
            amount: {
              currency_code: plan.currency,
              value: plan.amount,
            },
          },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    });

    const orderData = await orderRes.json();
    if (!orderRes.ok || !orderData?.id) {
      return NextResponse.json(
        { success: false, error: "PayPal 주문 생성에 실패했습니다." },
        { status: 502 }
      );
    }

    return NextResponse.json({
      success: true,
      orderId: orderData.id,
      planId: plan.id,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : "PayPal 주문 생성 중 오류가 발생했습니다.",
      },
      { status: 500 }
    );
  }
}
