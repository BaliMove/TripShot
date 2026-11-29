import { NextRequest, NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";
import { buildFluxPrompt, buildKontextPrompt, type BgColor, type Gender } from "../../lib/styles";
import {
  buildFluxKontextWorkflow,
  buildFluxPulidWorkflow,
  executeComfyWorkflow,
  getComfyCapabilities,
  resolveComfyUiUrl,
  translatePromptWithOllama,
  uploadBase64ToComfyUI,
} from "../../lib/comfyui";

export const runtime = "nodejs";
export const maxDuration = 300;

interface ModelSuccessResult {
  success: true;
  imageUrl: string;
  timeSec: string;
}

interface ModelErrorResult {
  success: false;
  error: string;
}

type ModelResult = ModelSuccessResult | ModelErrorResult;

const STUDIO_STYLES = new Set([
  "corporate",
  "business_suit",
  "business",
  "studio",
  "astronaut",
  "van_gogh",
  "yearbook",
  "sherlock",
  "idol",
  "kdrama",
  "id_photo",
  "passport",
  "student",
]);

function parseBase64DataUrl(input: string): { mimeType: string; data: string } {
  const match = input.match(/^data:(image\/[\w+.-]+);base64,(.+)$/);
  if (match) return { mimeType: match[1], data: match[2] };
  return {
    mimeType: "image/jpeg",
    data: input.includes("base64,") ? input.split("base64,")[1] : input,
  };
}

/** Graceful Gemini Image API fallback when M5 Ultra local ComfyUI is offline or unreachable. */
async function generateWithGeminiFallback(opts: {
  imageBase64: string;
  customBgBase64?: string;
  prompt: string;
}): Promise<ModelSuccessResult> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY가 설정되어 있지 않아 폴백을 수행할 수 없습니다.");
  }

  const startTime = Date.now();
  const ai = new GoogleGenAI({ apiKey });
  const selfie = parseBase64DataUrl(opts.imageBase64);
  const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [
    {
      text: `Keep the exact same person from the reference selfie with 100% facial biometric fidelity (exact eyes, nose, mouth, face shape, hairstyle, skin tone). ${opts.prompt}`,
    },
    { inlineData: { mimeType: selfie.mimeType, data: selfie.data } },
  ];

  if (opts.customBgBase64) {
    const bg = parseBase64DataUrl(opts.customBgBase64);
    parts.push({ inlineData: { mimeType: bg.mimeType, data: bg.data } });
  }

  const candidateModels = [
    process.env.GEMINI_IMAGE_MODEL || "gemini-3.1-flash-image-preview",
    "gemini-2.5-flash-image",
  ];

  let lastErr: unknown = null;
  for (const model of candidateModels) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: [{ role: "user", parts }],
        config: { responseModalities: ["IMAGE", "TEXT"] },
      });

      const respParts = response.candidates?.[0]?.content?.parts || [];
      for (const part of respParts) {
        if (part.inlineData?.data) {
          const mime = part.inlineData.mimeType || "image/png";
          const timeSec = ((Date.now() - startTime) / 1000).toFixed(1);
          return {
            success: true,
            imageUrl: `data:${mime};base64,${part.inlineData.data}`,
            timeSec,
          };
        }
      }
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error("Gemini 폴백 이미지 생성에 실패했습니다.");
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const imageBase64: string | undefined = body.imageBase64;
    const customBgBase64: string | undefined = body.customBgBase64;
    const enhanceStyle: "subtle" | "vibrant" | undefined = body.enhanceStyle;
    const styleId: string = body.destination ?? body.styleId ?? body.style ?? "trolltunga";
    const gender: Gender = body.gender === "male" ? "male" : "female";
    const bgColor: BgColor | undefined = body.bgColor;
    const rawCustomPrompt: string | undefined = body.customPrompt;
    const rawCustomFixPrompt: string | undefined = body.customFixPrompt;
    const previousImageUrl: string | undefined = body.previousImageUrl;
    const targetModel: "flash_lite" | "pro" | undefined = body.targetModel;
    const engineMode: "pro" | "fast" | "both" =
      body.engineMode ?? (targetModel === "flash_lite" ? "fast" : "pro");
    const requestedIdWeight: number | undefined =
      typeof body.idWeight === "number" ? body.idWeight : undefined;

    if (!imageBase64) {
      return NextResponse.json(
        { error: "셀카 사진을 먼저 업로드해 주세요." },
        { status: 400 }
      );
    }

    const allowGeminiFallback =
      process.env.ENABLE_GEMINI_FALLBACK !== "false" && Boolean(process.env.GEMINI_API_KEY);

    // 1. Optional local Ollama translation for Korean custom/fix prompts
    const [translatedCustom, translatedFix] = await Promise.all([
      rawCustomPrompt ? translatePromptWithOllama(rawCustomPrompt) : Promise.resolve(null),
      rawCustomFixPrompt ? translatePromptWithOllama(rawCustomFixPrompt) : Promise.resolve(null),
    ]);

    // 2. Build clean FLUX + PuLID prompt
    let positivePrompt = "";
    let width = 896;
    let height = 1152;
    let idWeight = 0.95;

    if (customBgBase64) {
      const subject = gender === "male" ? "a stylish Korean man" : "a stylish Korean woman";
      const fixPart = translatedFix || rawCustomFixPrompt?.trim() || "";
      const lightPart =
        enhanceStyle === "vibrant"
          ? "luxury 5-star resort sunny golden hour aesthetic, vibrant colors, cinematic rim lighting"
          : "natural harmonious daylight matching the background scene, realistic shadows";
      positivePrompt = `A photorealistic travel photograph of ${subject} wearing sophisticated resort wear, seamlessly integrated into the background scene, ${lightPart}${
        fixPart ? `, ${fixPart}` : ""
      }, 35mm f/2.0 lens, sharp focus on face, natural skin texture, no text, no watermark`;
    } else {
      const built = buildFluxPrompt({
        styleId,
        gender,
        bgColor,
        customPrompt: rawCustomPrompt,
        customFixPrompt: rawCustomFixPrompt,
        translatedCustom: translatedCustom ?? undefined,
        translatedFix: translatedFix ?? undefined,
      });
      positivePrompt = built.positivePrompt;
      width = built.aspectRatio.width;
      height = built.aspectRatio.height;
      idWeight = built.recommendedIdWeight;
    }

    if (requestedIdWeight !== undefined) {
      idWeight = Math.min(1.1, Math.max(0.5, requestedIdWeight));
    }

    let comfyUrl: string | null = null;
    let localConnectError = "";
    try {
      comfyUrl = await resolveComfyUiUrl();
    } catch (err) {
      localConnectError = err instanceof Error ? err.message : String(err);
    }

    // If M5 Ultra ComfyUI is offline and Gemini fallback is enabled, serve smoothly instead of 500
    if (!comfyUrl) {
      if (allowGeminiFallback) {
        const fb = await generateWithGeminiFallback({
          imageBase64,
          customBgBase64,
          prompt: positivePrompt,
        });
        return NextResponse.json({
          lite: fb,
          pro: fb,
          meta: {
            engine: "Gemini Image API (M5 Ultra 로컬 AI 오프라인 자동 폴백)",
            fallbackReason: localConnectError,
            idWeight,
            engineMode,
          },
        });
      }
      return NextResponse.json({ error: localConnectError }, { status: 503 });
    }

    // 3. Detect installed ComfyUI nodes/models & upload images
    const [capabilities, selfieFilename] = await Promise.all([
      getComfyCapabilities(comfyUrl),
      uploadBase64ToComfyUI(comfyUrl, imageBase64, "selfie"),
    ]);

    let refImageFilename: string | undefined;
    let denoise = 1.0;

    if (previousImageUrl && previousImageUrl.startsWith("data:image/")) {
      refImageFilename = await uploadBase64ToComfyUI(comfyUrl, previousImageUrl, "prev");
      denoise = 0.56;
    } else if (customBgBase64) {
      refImageFilename = await uploadBase64ToComfyUI(comfyUrl, customBgBase64, "bg");
      denoise = 0.68;
    }

    const ARTISTIC_STYLES = new Set(["van_gogh", "cartoon", "webtoon", "oil_painting"]);
    const useFaceSwap = !ARTISTIC_STYLES.has(styleId);
    const useKontext = capabilities.hasKontext;

    const kontextBuilt = buildKontextPrompt({
      styleId,
      gender,
      bgColor,
      customPrompt: rawCustomPrompt,
      customFixPrompt: rawCustomFixPrompt,
      translatedCustom: translatedCustom ?? undefined,
      translatedFix: translatedFix ?? undefined,
    });

    let kontextPrompt = kontextBuilt.editPrompt;
    if (customBgBase64) {
      const subject = gender === "male" ? "this exact man from the first reference photo" : "this exact woman from the first reference photo";
      const fixPart = translatedFix || rawCustomFixPrompt?.trim() || "";
      const lightPart =
        enhanceStyle === "vibrant"
          ? "Enhance the lighting into a luxury 5-star resort sunny golden hour aesthetic with vibrant colors."
          : "Match the natural scene lighting and color tones of the second reference background photo.";
      kontextPrompt = `Keep the exact same person from the first reference photo, preserving their exact face, eyes, nose, mouth, hairstyle, and proportions with 100% fidelity. Place ${subject} wearing sophisticated resort wear seamlessly into the background from the second reference photo. ${lightPart}${fixPart ? ` ${fixPart}.` : ""} Photorealistic, no text, no watermark.`;
    } else if (previousImageUrl && previousImageUrl.startsWith("data:image/")) {
      const fixPart = translatedFix || rawCustomFixPrompt?.trim() || "";
      kontextPrompt = `Keep the exact same person from the first reference photo and preserve the scene, pose, and composition of the second reference image. Apply only this refinement seamlessly: ${fixPart}.`;
    }

    const isIdPhoto = ["id_photo", "passport", "student"].includes(styleId);
    const isStudioStyle = STUDIO_STYLES.has(styleId);
    const useKontextForMultiRef = Boolean(refImageFilename) && useKontext;
    const activeComfyUrl = comfyUrl;

    const runLane = async (mode: "fast" | "pro"): Promise<ModelResult> => {
      try {
        const workflow = useKontextForMultiRef
          ? buildFluxKontextWorkflow({
              selfieFilename,
              editPrompt: kontextPrompt,
              width,
              height,
              mode,
              guidance: 2.5,
              refImageFilename,
              zoomOutSelfie: false,
              capabilities,
            })
          : buildFluxPulidWorkflow({
              selfieFilename,
              positivePrompt,
              width,
              height,
              idWeight,
              mode,
              useFaceSwap,
              wideScenic: !isIdPhoto && !isStudioStyle,
              refImageFilename,
              denoise,
              capabilities,
            });
        const res = await executeComfyWorkflow(activeComfyUrl, workflow);
        return {
          success: true,
          imageUrl: res.imageUrl,
          timeSec: res.timeSec,
        };
      } catch (err: unknown) {
        return {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    let liteResult: ModelResult;
    let proResult: ModelResult;

    if (engineMode === "both") {
      // Sequential execution on single Apple Silicon MPS device to avoid memory contention
      liteResult = await runLane("fast");
      proResult = await runLane("pro");
    } else if (engineMode === "fast") {
      liteResult = await runLane("fast");
      proResult = { ...liteResult };
    } else {
      proResult = await runLane("pro");
      liteResult = { ...proResult };
    }

    if (!liteResult.success && !proResult.success) {
      if (allowGeminiFallback) {
        try {
          const fb = await generateWithGeminiFallback({
            imageBase64,
            customBgBase64,
            prompt: positivePrompt,
          });
          return NextResponse.json({
            lite: fb,
            pro: fb,
            meta: {
              engine: "Gemini Image API (로컬 AI 워크플로우 오류 자동 폴백)",
              fallbackReason: proResult.error || liteResult.error,
              idWeight,
              engineMode,
            },
          });
        } catch {
          // Return original local error below
        }
      }
      return NextResponse.json(
        {
          error: proResult.error || liteResult.error || "로컬 AI 이미지 생성에 실패했습니다.",
        },
        { status: 500 }
      );
    }

    return NextResponse.json({
      lite: liteResult,
      pro: proResult,
      meta: {
        engine: useKontextForMultiRef
          ? "M5 Ultra 96GB Local AI (FLUX.1-Kontext-dev ReferenceLatent)"
          : `M5 Ultra 96GB Local AI (FLUX.1-dev + PuLID${capabilities.hasReActor ? " + ReActor" : ""})`,
        idWeight,
        engineMode,
      },
    });
  } catch (err: unknown) {
    console.error("Local AI Generate Error:", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "M5 Ultra 로컬 AI 서버와 통신 중 오류가 발생했습니다.",
      },
      { status: 500 }
    );
  }
}
