import { NextRequest, NextResponse } from "next/server";
import {
  SERVER_PLAN_CATALOG,
  getPayPalAccessToken,
  getPayPalApiBase,
  type PlanId,
} from "../../../../lib/plans";

export const runtime = "nodejs";

const processedOrderIds = new Set<string>();

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const orderId = String(body?.orderId || "").trim();
    const planId = String(body?.planId || "").toLowerCase().trim() as PlanId;
    const plan = SERVER_PLAN_CATALOG[planId];

    if (!orderId || !/^[A-Za-z0-9_-]{8,64}$/.test(orderId)) {
      return NextResponse.json(
        { success: false, error: "유효하지 않은 주문 번호입니다." },
        { status: 400 }
      );
    }
    if (!plan) {
      return NextResponse.json(
        { success: false, error: "유효하지 않은 플랜 ID입니다." },
        { status: 400 }
      );
    }
    if (processedOrderIds.has(orderId)) {
      return NextResponse.json(
        { success: false, error: "이미 처리 완료된 결제 주문입니다." },
        { status: 409 }
      );
    }

    const accessToken = await getPayPalAccessToken();
    const capRes = await fetch(
      `${getPayPalApiBase()}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(15000),
      }
    );

    const capData = await capRes.json();
    if (!capRes.ok || capData?.status !== "COMPLETED") {
      return NextResponse.json(
        { success: false, error: "PayPal 결제가 완료(COMPLETED) 상태가 아닙니다." },
        { status: 400 }
      );
    }

    const captureUnit = capData?.purchase_units?.[0]?.payments?.captures?.[0];
    const paidValue = Number(captureUnit?.amount?.value);
    const paidCurrency = captureUnit?.amount?.currency_code;
    const expectedValue = Number(plan.amount);

    if (
      captureUnit?.status !== "COMPLETED" ||
      paidCurrency !== plan.currency ||
      !Number.isFinite(paidValue) ||
      Math.abs(paidValue - expectedValue) > 0.001
    ) {
      return NextResponse.json(
        { success: false, error: "결제 금액 또는 통화가 서버 플랜 정보와 일치하지 않습니다." },
        { status: 400 }
      );
    }

    processedOrderIds.add(orderId);

    return NextResponse.json({
      success: true,
      orderId,
      planId: plan.id,
      addedCredits: plan.credits,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : "결제 검증 중 오류가 발생했습니다.",
      },
      { status: 500 }
    );
  }
}
