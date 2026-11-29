import { randomUUID } from "crypto";

const PRIMARY_COMFY_URL = (process.env.COMFYUI_URL || "http://100.95.38.53:8188").replace(/\/$/, "");
const FALLBACK_COMFY_URL = (process.env.COMFYUI_FALLBACK_URL || "http://192.168.1.14:8188").replace(/\/$/, "");
const TUNNEL_COMFY_URL = (
  process.env.COMFYUI_TUNNEL_URL || "https://starter-tax-continent-ronald.trycloudflare.com"
).replace(/\/$/, "");
const OLLAMA_URL = (process.env.OLLAMA_URL || "http://100.95.38.53:11434").replace(/\/$/, "");
const TUNNEL_OLLAMA_URL = (
  process.env.OLLAMA_TUNNEL_URL || "https://unique-buying-circus-academy.trycloudflare.com"
).replace(/\/$/, "");

export interface ComfyHealthInfo {
  connected: boolean;
  url: string;
  deviceName: string;
  ramTotalGb: number;
  ramFreeGb: number;
  comfyVersion?: string;
  modelsReady: {
    flux: boolean;
    kontext: boolean;
    pulid: boolean;
    turboLora: boolean;
    faceDetector: boolean;
  };
  missingModels: string[];
}

/** Resolve reachable ComfyUI URL (Tailscale first, LAN second, Cloudflare Tunnel third). */
export async function resolveComfyUiUrl(): Promise<string> {
  const candidates = Array.from(new Set([PRIMARY_COMFY_URL, FALLBACK_COMFY_URL, TUNNEL_COMFY_URL]));
  for (const url of candidates) {
    try {
      const res = await fetch(`${url}/system_stats`, {
        signal: AbortSignal.timeout(3500),
        cache: "no-store",
      });
      if (res.ok) return url;
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    `M5 Ultra 로컬 AI 서버(ComfyUI)에 연결할 수 없습니다. (${candidates.join(" 또는 ")})`
  );
}

/** Query ComfyUI health and check whether required models/nodes are ready. */
export async function getComfyHealth(): Promise<ComfyHealthInfo> {
  let url = PRIMARY_COMFY_URL;
  try {
    url = await resolveComfyUiUrl();
  } catch {
    return {
      connected: false,
      url,
      deviceName: "M5 Ultra 96GB (Offline)",
      ramTotalGb: 96,
      ramFreeGb: 0,
      modelsReady: { flux: false, kontext: false, pulid: false, turboLora: false, faceDetector: false },
      missingModels: ["ComfyUI 서버 연결 불가"],
    };
  }

  const [statsRes, objRes] = await Promise.all([
    fetch(`${url}/system_stats`, { cache: "no-store" }),
    fetch(`${url}/object_info`, { cache: "no-store" }),
  ]);

  const stats = await statsRes.json();
  const objInfo = objRes.ok ? await objRes.json() : {};

  const ramTotalGb = Math.round((stats?.system?.ram_total || 0) / 1024 ** 3);
  const ramFreeGb = Math.round(((stats?.system?.ram_free || 0) / 1024 ** 3) * 10) / 10;
  const deviceName = stats?.devices?.[0]?.name || "mps";

  const unetList: string[] = objInfo?.UnetLoaderGGUF?.input?.required?.unet_name?.[0] || [];
  const pulidList: string[] = objInfo?.PulidFluxModelLoader?.input?.required?.pulid_file?.[0] || [];
  const loraList: string[] = objInfo?.LoraLoaderModelOnly?.input?.required?.lora_name?.[0] || [];
  const bboxList: string[] = objInfo?.UltralyticsDetectorProvider?.input?.required?.model_name?.[0] || [];

  const modelsReady = {
    flux: unetList.some((m) => m.includes("flux1-dev")),
    kontext: unetList.some((m) => m.includes("flux1-kontext-dev")),
    pulid: pulidList.some((m) => m.includes("pulid_flux")),
    turboLora: loraList.some((m) => m.includes("flux_turbo_alpha")),
    faceDetector: bboxList.some((m) => m.includes("face_yolov8m")),
  };

  const missingModels: string[] = [];
  if (!modelsReady.flux) missingModels.push("flux1-dev-Q8_0.gguf");
  if (!modelsReady.pulid) missingModels.push("pulid_flux_v0.9.1.safetensors");
  if (!modelsReady.turboLora) missingModels.push("flux_turbo_alpha.safetensors");
  if (!modelsReady.faceDetector) missingModels.push("bbox/face_yolov8m.pt");

  return {
    connected: true,
    url,
    deviceName: `Apple M5 Ultra (${deviceName.toUpperCase()})`,
    ramTotalGb,
    ramFreeGb,
    comfyVersion: stats?.system?.comfyui_version,
    modelsReady,
    missingModels,
  };
}

const KOREAN_LANDMARK_ENRICHER: Array<{ match: RegExp; scene: string }> = [
  {
    match: /에펠탑.*(위|전망대|옥상|꼭대기)/i,
    scene:
      "on the scenic high observation terrace at the Eiffel Tower in Paris, with the iconic wrought-iron lattice tower structure of the Eiffel Tower rising directly behind and the sweeping panoramic Paris Haussmann cityscape and Seine River stretching far below in crisp daylight",
  },
  {
    match: /에펠탑|파리|eiffel/i,
    scene:
      "on the wide stone esplanade of Place du Trocadero in Paris, with the entire iconic wrought-iron Eiffel Tower rising majestically into the blue sky directly behind and the Paris cityscape in crisp deep focus",
  },
  {
    match: /산토리니|이아\s*마을|그리스/i,
    scene:
      "on a whitewashed cliffside terrace in Oia Santorini Greece, with the iconic blue-domed churches, white Cycladic houses, and the deep blue Aegean Sea caldera stretching behind",
  },
  {
    match: /스위스|알프스|융프라우|마테호른/i,
    scene:
      "on a scenic alpine viewpoint terrace in the Swiss Alps, with towering snow-capped Matterhorn and Jungfrau mountain peaks, green alpine meadows, and a turquoise glacial valley behind",
  },
  {
    match: /오로라|아이슬란드/i,
    scene:
      "in the dramatic volcanic landscape of Iceland under vivid glowing emerald-green Northern Lights aurora borealis dancing across the night sky and reflected in a calm glacial lagoon",
  },
  {
    match: /뉴욕|타임스퀘어|맨해튼|브루클린/i,
    scene:
      "on a scenic viewpoint in New York City with the iconic Manhattan skyscrapers, Empire State Building, and vibrant urban avenue stretching behind in crisp focus",
  },
  {
    match: /런던|타워\s*브릿지|빅벤/i,
    scene:
      "along the stone embankment of the River Thames in London, with the iconic Victorian Gothic towers of Tower Bridge and the London skyline rising clearly behind",
  },
  {
    match: /로마|콜로세움|트레비/i,
    scene:
      "on the ancient sunlit travertine stone piazza in Rome Italy, with the monumental arches of the Roman Colosseum rising grandly in the background",
  },
  {
    match: /베네치아|베니스|곤돌라/i,
    scene:
      "on a historic stone bridge overlooking the Grand Canal in Venice Italy, with colorful Venetian Renaissance palaces, gondolas on emerald water, and the Rialto Bridge behind",
  },
  {
    match: /피라미드|이집트|스핑크스/i,
    scene:
      "at the Giza Plateau in Egypt, with the monumental ancient Great Pyramids of Giza and the Great Sphinx rising across the golden desert sands under a clear blue sky",
  },
  {
    match: /타지마할|인도/i,
    scene:
      "along the marble reflecting pool terrace in Agra India, with the entire white marble dome and minarets of the Taj Mahal rising symmetrically in the background",
  },
  {
    match: /마추픽추|페루/i,
    scene:
      "on the high Andean stone terrace overlooking the ancient Incan citadel of Machu Picchu in Peru, with dramatic green Huayna Picchu mountain peaks and cloud forest behind",
  },
  {
    match: /그랜드\s*캐년|그랜드\s*캐니언/i,
    scene:
      "at a dramatic sandstone cliff overlook at the Grand Canyon in Arizona, with vast layered red-rock canyon gorges and the Colorado River stretching to the horizon",
  },
  {
    match: /후지산|도쿄|일본|교토/i,
    scene:
      "at the scenic Chureito Pagoda viewpoint in Japan, with the snow-crowned cone of Mount Fuji rising clearly against the blue sky and cherry blossom trees in the midground",
  },
  {
    match: /두바이|부르즈\s*칼리파/i,
    scene:
      "on an open-air luxury waterfront terrace in Downtown Dubai, with the towering Burj Khalifa spire and glittering modern Dubai skyline rising behind",
  },
  {
    match: /몰디브|보라보라|하와이|휴양지|해변|바닷가/i,
    scene:
      "on a pristine white coral sand beach over a crystal-clear turquoise tropical lagoon with overwater bungalows and swaying palm trees under bright sunny skies",
  },
  {
    match: /시드니|오페라\s*하우스|호주/i,
    scene:
      "along the sunlit harbor promenade at Circular Quay in Sydney Australia, with the iconic white sail roofs of the Sydney Opera House and Sydney Harbour Bridge behind",
  },
  {
    match: /경복궁|한복|전통|한옥/i,
    scene:
      "in the grand courtyard of Gyeongbokgung Palace in Seoul Korea, with traditional colorful dancheong wooden palace roofs and Bukhansan mountain peaks rising behind",
  },
  {
    match: /제주|성산일출봉|한라산|유채꽃/i,
    scene:
      "along the scenic volcanic coastal trail of Jeju Island Korea, with Seongsan Ilchulbong tuff cone, yellow canola flower fields, and deep blue ocean waves behind",
  },
];

function cleanKoreanScenePhrase(rawText: string): string {
  return rawText
    .replace(/(위에서|앞에서|배경으로|에서)\s*(찍은|촬영한)?\s*(사진|화보|인생샷|샷|모습|이미지)/g, "$1")
    .replace(/(찍은|촬영한)\s*(사진|화보|인생샷|샷|모습|이미지)/g, "")
    .replace(/\b(사진|화보|인생샷|배경)\b/g, "")
    .trim();
}

function cleanEnglishScenePhrase(enText: string): string {
  return enText
    .replace(/^(a\s+)?(photo|picture|image|shot|portrait)\s+(taken\s+|captured\s+)?(at|in|on|from|near|by|of)\s+/i, "")
    .replace(/^(taken\s+|captured\s+)(at|in|on|from|near|by)\s+/i, "")
    .replace(/\s+(photo|picture|photograph|image)\.?$/i, "")
    .replace(/^["']|["']$/g, "")
    .trim();
}

/** Multi-tier Korean custom/fix prompt translator -> English FLUX prompt. */
export async function translatePromptWithOllama(koreanText: string): Promise<string | null> {
  if (!koreanText.trim()) return null;
  const raw = koreanText.trim();

  // 1. Check curated landmark enricher first
  for (const item of KOREAN_LANDMARK_ENRICHER) {
    if (item.match.test(raw)) {
      return item.scene;
    }
  }

  // Skip if already mostly ASCII English
  if (!/[ㄱ-ㅎ|ㅏ-ㅣ|가-힣]/.test(raw)) return cleanEnglishScenePhrase(raw);

  const cleanedKo = cleanKoreanScenePhrase(raw) || raw;

  // 2. Fast, zero-VRAM Google GTX Translate API (< 1s)
  try {
    const gtxUrl =
      "https://translate.googleapis.com/translate_a/single?client=gtx&sl=ko&tl=en&dt=t&q=" +
      encodeURIComponent(cleanedKo);
    const gtxRes = await fetch(gtxUrl, {
      signal: AbortSignal.timeout(3500),
    });
    if (gtxRes.ok) {
      const gtxData = await gtxRes.json();
      const translated = Array.isArray(gtxData?.[0])
        ? gtxData[0].map((seg: unknown[]) => (typeof seg?.[0] === "string" ? seg[0] : "")).join("")
        : "";
      if (translated.trim()) {
        const cleanedEn = cleanEnglishScenePhrase(translated.trim());
        if (/eiffel\s*tower/i.test(cleanedEn)) {
          return "on the scenic observation terrace at the Eiffel Tower in Paris, with the iconic wrought-iron lattice Eiffel Tower and panoramic Paris cityscape clearly visible behind";
        }
        return `at ${cleanedEn}`;
      }
    }
  } catch {
    // Fall through to lightweight Ollama model
  }

  // 3. Fallback: Lightweight Ollama model
  const ollamaCandidates = Array.from(new Set([OLLAMA_URL, TUNNEL_OLLAMA_URL]));
  for (const baseUrl of ollamaCandidates) {
    try {
      const tagsRes = await fetch(`${baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(2000),
      });
      if (!tagsRes.ok) continue;
      const tagsData = await tagsRes.json();
      const models: Array<{ name: string }> = tagsData?.models || [];
      const fastModel =
        models.find((m) => /0\.8B|1B|3B|connect/i.test(m.name))?.name || models[0]?.name;
      if (!fastModel) continue;

      const genRes = await fetch(`${baseUrl}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(5000),
        body: JSON.stringify({
          model: fastModel,
          stream: false,
          prompt: `Translate this Korean location/scene into a concise English location phrase (output ONLY the English phrase):\n"${cleanedKo}"`,
        }),
      });
      if (!genRes.ok) continue;
      const genData = await genRes.json();
      if (genData?.response?.trim()) {
        return `at ${cleanEnglishScenePhrase(genData.response.trim())}`;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

/** Upload base64 DataURL or raw base64 image to ComfyUI /upload/image and return stored filename. */
export async function uploadBase64ToComfyUI(
  comfyUrl: string,
  base64Input: string,
  prefix = "tripshot"
): Promise<string> {
  let mime = "image/jpeg";
  let raw = base64Input;
  const match = base64Input.match(/^data:(image\/[\w+.-]+);base64,(.+)$/);
  if (match) {
    mime = match[1];
    raw = match[2];
  } else if (base64Input.includes("base64,")) {
    raw = base64Input.split("base64,")[1];
  }

  const ext = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : "jpg";
  const filename = `${prefix}_${Date.now()}_${randomUUID().slice(0, 6)}.${ext}`;
  const buffer = Buffer.from(raw, "base64");

  const form = new FormData();
  form.append("image", new Blob([buffer], { type: mime }), filename);
  form.append("overwrite", "true");

  const res = await fetch(`${comfyUrl}/upload/image`, {
    method: "POST",
    body: form,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`ComfyUI 이미지 업로드 실패: ${res.status} ${errText}`);
  }

  const data = await res.json();
  return data.name || filename;
}

export interface ComfyCapabilities {
  hasFluxDev: boolean;
  hasKontext: boolean;
  hasPulid: boolean;
  hasTurboLora: boolean;
  hasRealismLora: boolean;
  hasReActor: boolean;
  hasColorTransfer: boolean;
  hasImageSharpen: boolean;
}

const capabilityCache = new Map<string, { data: ComfyCapabilities; expiresAt: number }>();

/** Detect installed ComfyUI nodes & models (cached 60s) to prevent missing-node/model 400 errors. */
export async function getComfyCapabilities(comfyUrl: string): Promise<ComfyCapabilities> {
  const cached = capabilityCache.get(comfyUrl);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const fallback: ComfyCapabilities = {
    hasFluxDev: true,
    hasKontext: false,
    hasPulid: true,
    hasTurboLora: false,
    hasRealismLora: false,
    hasReActor: false,
    hasColorTransfer: false,
    hasImageSharpen: true,
  };

  try {
    const res = await fetch(`${comfyUrl}/object_info`, {
      signal: AbortSignal.timeout(5000),
      cache: "no-store",
    });
    if (!res.ok) return fallback;
    const info = await res.json();

    const unetList: string[] = info?.UnetLoaderGGUF?.input?.required?.unet_name?.[0] || [];
    const pulidList: string[] = info?.PulidFluxModelLoader?.input?.required?.pulid_file?.[0] || [];
    const loraList: string[] = info?.LoraLoaderModelOnly?.input?.required?.lora_name?.[0] || [];

    const caps: ComfyCapabilities = {
      hasFluxDev: unetList.some((m) => m.includes("flux1-dev")),
      hasKontext: unetList.some((m) => m.includes("flux1-kontext-dev")),
      hasPulid: Boolean(info?.ApplyPulidFlux) && pulidList.some((m) => m.includes("pulid_flux")),
      hasTurboLora: loraList.some((m) => m.includes("flux_turbo_alpha")),
      hasRealismLora: loraList.some((m) => m.includes("flux_realism_lora")),
      hasReActor: Boolean(info?.ReActorFaceSwap),
      hasColorTransfer: Boolean(info?.ColorTransfer),
      hasImageSharpen: Boolean(info?.ImageSharpen),
    };

    capabilityCache.set(comfyUrl, { data: caps, expiresAt: Date.now() + 60_000 });
    return caps;
  } catch {
    return fallback;
  }
}

export interface FluxPulidWorkflowOptions {
  selfieFilename: string;
  positivePrompt: string;
  width: number;
  height: number;
  idWeight: number;
  mode: "fast" | "pro";
  useFaceSwap: boolean;
  wideScenic?: boolean;
  refImageFilename?: string;
  denoise?: number;
  seed?: number;
  capabilities?: ComfyCapabilities;
}

export interface ComfyWorkflowNode {
  class_type: string;
  inputs: Record<string, unknown>;
}

export type ComfyWorkflow = Record<string, ComfyWorkflowNode>;

/** Build a ComfyUI API workflow JSON for FLUX.1-dev + PuLID-Flux with capability-aware optional nodes. */
export function buildFluxPulidWorkflow(opts: FluxPulidWorkflowOptions): ComfyWorkflow {
  const seed = opts.seed ?? Math.floor(Math.random() * 2_000_000_000);
  const isFast = opts.mode === "fast";
  const caps = opts.capabilities;
  const canUseTurbo = caps ? caps.hasTurboLora : true;
  const canUseRealism = caps ? caps.hasRealismLora : false;
  const canUseReActor = opts.useFaceSwap && (caps ? caps.hasReActor : true);
  const canUseColorTransfer = caps ? caps.hasColorTransfer : false;
  const canUseSharpen = caps ? caps.hasImageSharpen : true;

  const workflow: ComfyWorkflow = {
    "1": {
      class_type: "UnetLoaderGGUF",
      inputs: { unet_name: "flux1-dev-Q8_0.gguf" },
    },
    "2": {
      class_type: "DualCLIPLoader",
      inputs: {
        clip_name1: "t5xxl_fp16.safetensors",
        clip_name2: "clip_l.safetensors",
        type: "flux",
      },
    },
    "3": {
      class_type: "VAELoader",
      inputs: { vae_name: "ae.safetensors" },
    },
    "4": {
      class_type: "PulidFluxModelLoader",
      inputs: { pulid_file: "pulid_flux_v0.9.1.safetensors" },
    },
    "5": {
      class_type: "PulidFluxInsightFaceLoader",
      inputs: { provider: "CPU" },
    },
    "6": {
      class_type: "PulidFluxEvaClipLoader",
      inputs: {},
    },
    "7": {
      class_type: "LoadImage",
      inputs: { image: opts.selfieFilename },
    },
  };

  // Model chain: Unet -> optional Turbo LoRA (gentler strength to preserve natural skin/photo detail) -> optional Realism LoRA -> ApplyPulidFlux
  let modelRef: [string, number] = ["1", 0];

  if (canUseTurbo) {
    workflow["8"] = {
      class_type: "LoraLoaderModelOnly",
      inputs: {
        model: modelRef,
        lora_name: "flux_turbo_alpha.safetensors",
        strength_model: isFast ? 0.60 : 0.30,
      },
    };
    modelRef = ["8", 0];
  }

  if (canUseRealism) {
    workflow["85"] = {
      class_type: "LoraLoaderModelOnly",
      inputs: {
        model: modelRef,
        lora_name: "flux_realism_lora.safetensors",
        strength_model: opts.wideScenic ? 0.45 : 0.65,
      },
    };
    modelRef = ["85", 0];
  }

  workflow["9"] = {
    class_type: "ApplyPulidFlux",
    inputs: {
      model: modelRef,
      pulid_flux: ["4", 0],
      eva_clip: ["6", 0],
      face_analysis: ["5", 0],
      image: ["7", 0],
      weight: opts.idWeight,
      start_at: opts.wideScenic ? 0.08 : 0.0,
      end_at: opts.wideScenic ? 0.80 : 0.92,
    },
  };

  workflow["10"] = {
    class_type: "CLIPTextEncode",
    inputs: {
      text: opts.positivePrompt,
      clip: ["2", 0],
    },
  };

  workflow["11"] = {
    class_type: "FluxGuidance",
    inputs: {
      conditioning: ["10", 0],
      guidance: 3.5,
    },
  };

  workflow["12"] = {
    class_type: "ConditioningZeroOut",
    inputs: {
      conditioning: ["10", 0],
    },
  };

  // Latent source: EmptySD3LatentImage (txt2img) or VAEEncode (img2img refinement / custom bg)
  let latentRef: [string, number];
  let denoise = 1.0;

  if (opts.refImageFilename) {
    workflow["13"] = {
      class_type: "LoadImage",
      inputs: { image: opts.refImageFilename },
    };
    workflow["14"] = {
      class_type: "ImageScale",
      inputs: {
        image: ["13", 0],
        upscale_method: "lanczos",
        width: opts.width,
        height: opts.height,
        crop: "center",
      },
    };
    workflow["15"] = {
      class_type: "VAEEncode",
      inputs: {
        pixels: ["14", 0],
        vae: ["3", 0],
      },
    };
    latentRef = ["15", 0];
    denoise = opts.denoise ?? 0.62;
  } else {
    workflow["13"] = {
      class_type: "EmptySD3LatentImage",
      inputs: {
        width: opts.width,
        height: opts.height,
        batch_size: 1,
      },
    };
    latentRef = ["13", 0];
  }

  workflow["16"] = {
    class_type: "KSampler",
    inputs: {
      model: ["9", 0],
      positive: ["11", 0],
      negative: ["12", 0],
      latent_image: latentRef,
      seed,
      steps: canUseTurbo ? (isFast ? 14 : 20) : (isFast ? 20 : 26),
      cfg: 1.0,
      sampler_name: "euler",
      scheduler: "beta",
      denoise,
    },
  };

  workflow["17"] = {
    class_type: "VAEDecode",
    inputs: {
      samples: ["16", 0],
      vae: ["3", 0],
    },
  };

  let finalImageRef: [string, number] = ["17", 0];

  if (canUseReActor) {
    // 2nd Pass: ReActor (inswapper_128) + CodeFormer blended gently (0.56~0.64) to keep PuLID's natural lighting & pores
    workflow["18"] = {
      class_type: "ReActorFaceSwap",
      inputs: {
        enabled: true,
        input_image: ["17", 0],
        source_image: ["7", 0],
        swap_model: "inswapper_128.onnx",
        facedetection: "retinaface_resnet50",
        face_restore_model: "codeformer.pth",
        face_restore_visibility: 0.85,
        codeformer_weight: 0.60,
        detect_gender_input: "no",
        detect_gender_source: "no",
        input_faces_index: "0",
        source_faces_index: "0",
        console_log_level: 1,
      },
    };

    let swapResultRef: [string, number] = ["18", 0];
    if (canUseColorTransfer) {
      workflow["185"] = {
        class_type: "ColorTransfer",
        inputs: {
          image_target: ["18", 0],
          image_ref: ["17", 0],
          method: "mkl_lab",
          source_stats: "per_frame",
          strength: 0.65,
        },
      };
      swapResultRef = ["185", 0];
    }

    workflow["19"] = {
      class_type: "ImageBlend",
      inputs: {
        image1: ["17", 0],
        image2: swapResultRef,
        blend_factor: opts.wideScenic ? 0.56 : 0.64,
        blend_mode: "normal",
      },
    };
    finalImageRef = ["19", 0];

    if (canUseSharpen) {
      workflow["195"] = {
        class_type: "ImageSharpen",
        inputs: {
          image: ["19", 0],
          sharpen_radius: 1,
          sigma: 0.55,
          alpha: 0.16,
        },
      };
      finalImageRef = ["195", 0];
    }
  }

  workflow["20"] = {
    class_type: "SaveImage",
    inputs: {
      filename_prefix: "TripShot_LocalAI",
      images: finalImageRef,
    },
  };

  return workflow;
}

export interface FluxKontextWorkflowOptions {
  selfieFilename: string;
  editPrompt: string;
  width: number;
  height: number;
  mode: "fast" | "pro";
  guidance?: number;
  refImageFilename?: string;
  zoomOutSelfie?: boolean;
  seed?: number;
  capabilities?: ComfyCapabilities;
}

/** Check if FLUX.1-Kontext-dev Q8_0 is loaded & ready in ComfyUI. */
export async function isKontextReady(comfyUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${comfyUrl}/object_info/UnetLoaderGGUF`, {
      signal: AbortSignal.timeout(2500),
      cache: "no-store",
    });
    if (!res.ok) return false;
    const data = await res.json();
    const list: string[] = data?.UnetLoaderGGUF?.input?.required?.unet_name?.[0] || [];
    return list.some((m) => m.includes("flux1-kontext-dev"));
  } catch {
    return false;
  }
}

/**
 * Build a ComfyUI workflow for FLUX.1-Kontext-dev (Instruction-based Image Editing).
 * Directly encodes the user's selfie into ReferenceLatent conditioning—just like Gemini Image Editing—
 * preserving 100% of the subject's real face, hairline, glasses, and proportions.
 */
export function buildFluxKontextWorkflow(opts: FluxKontextWorkflowOptions): ComfyWorkflow {
  const seed = opts.seed ?? Math.floor(Math.random() * 2_000_000_000);
  const isFast = opts.mode === "fast";
  const totalSteps = isFast ? 14 : 20;

  const shouldZoomOut = Boolean(opts.zoomOutSelfie && !opts.refImageFilename);

  const workflow: ComfyWorkflow = {
    "1": {
      class_type: "UnetLoaderGGUF",
      inputs: { unet_name: "flux1-kontext-dev-Q8_0.gguf" },
    },
    "2": {
      class_type: "DualCLIPLoader",
      inputs: {
        clip_name1: "t5xxl_fp16.safetensors",
        clip_name2: "clip_l.safetensors",
        type: "flux",
      },
    },
    "3": {
      class_type: "VAELoader",
      inputs: { vae_name: "ae.safetensors" },
    },
    "4": {
      class_type: "LoadImage",
      inputs: { image: opts.selfieFilename },
    },
    "5": shouldZoomOut
      ? {
          class_type: "ImageScale",
          inputs: {
            image: ["4", 0],
            upscale_method: "lanczos",
            width: 640,
            height: 640,
            crop: "center",
          },
        }
      : {
          class_type: "FluxKontextImageScale",
          inputs: { image: ["4", 0] },
        },
    "6": {
      class_type: "VAEEncode",
      inputs: {
        pixels: ["5", 0],
        vae: ["3", 0],
      },
    },
    "7": {
      class_type: "CLIPTextEncode",
      inputs: {
        text: opts.editPrompt,
        clip: ["2", 0],
      },
    },
    "75": {
      class_type: "FluxGuidance",
      inputs: {
        conditioning: ["7", 0],
        guidance: 3.0,
      },
    },
    "8": {
      class_type: "ReferenceLatent",
      inputs: {
        conditioning: ["7", 0],
        latent: ["6", 0],
      },
    },
  };

  let condRef: [string, number] = ["8", 0];

  // Optional 2nd reference image (custom background or previous image for multi-turn refinement)
  if (opts.refImageFilename) {
    workflow["14"] = {
      class_type: "LoadImage",
      inputs: { image: opts.refImageFilename },
    };
    workflow["15"] = {
      class_type: "FluxKontextImageScale",
      inputs: { image: ["14", 0] },
    };
    workflow["16"] = {
      class_type: "VAEEncode",
      inputs: {
        pixels: ["15", 0],
        vae: ["3", 0],
      },
    };
    workflow["17"] = {
      class_type: "ReferenceLatent",
      inputs: {
        conditioning: condRef,
        latent: ["16", 0],
      },
    };
    condRef = ["17", 0];
  }

  workflow["9"] = {
    class_type: "FluxGuidance",
    inputs: {
      conditioning: condRef,
      guidance: opts.guidance ?? 2.5,
    },
  };

  workflow["10"] = {
    class_type: "ConditioningZeroOut",
    inputs: {
      conditioning: ["7", 0],
    },
  };

  workflow["11"] = {
    class_type: "EmptySD3LatentImage",
    inputs: {
      width: opts.width,
      height: opts.height,
      batch_size: 1,
    },
  };

  const caps = opts.capabilities;
  const canUseTurbo = caps ? caps.hasTurboLora : false;
  const canUseRealism = caps ? caps.hasRealismLora : false;

  // Optional Optical Realism LoRA stack (only loaded if installed on ComfyUI)
  let kontextModelRef: [string, number] = ["1", 0];

  if (canUseTurbo) {
    workflow["118"] = {
      class_type: "LoraLoaderModelOnly",
      inputs: {
        model: kontextModelRef,
        lora_name: "flux_turbo_alpha.safetensors",
        strength_model: isFast ? 0.50 : 0.30,
      },
    };
    kontextModelRef = ["118", 0];
  }

  if (canUseRealism) {
    workflow["119"] = {
      class_type: "LoraLoaderModelOnly",
      inputs: {
        model: kontextModelRef,
        lora_name: "flux_realism_lora.safetensors",
        strength_model: isFast ? 0.55 : 0.65,
      },
    };
    kontextModelRef = ["119", 0];
  }

  if (shouldZoomOut) {
    // 2-Stage Master Photographer Sampling:
    // Step 0 -> 1 establishes natural camera distance, f/8 landscape depth, and asymmetric candid posture free from close-up passport symmetry.
    // Step 1 -> totalSteps locks 100% of the subject's front-facing facial identity, eyes, hair, and accessories via ReferenceLatent.
    workflow["12"] = {
      class_type: "KSamplerAdvanced",
      inputs: {
        model: kontextModelRef,
        add_noise: "enable",
        noise_seed: seed,
        steps: totalSteps,
        cfg: 1.0,
        sampler_name: "euler",
        scheduler: "beta",
        positive: ["75", 0],
        negative: ["10", 0],
        latent_image: ["11", 0],
        start_at_step: 0,
        end_at_step: 1,
        return_with_leftover_noise: "enable",
      },
    };
    workflow["125"] = {
      class_type: "KSamplerAdvanced",
      inputs: {
        model: kontextModelRef,
        add_noise: "disable",
        noise_seed: seed,
        steps: totalSteps,
        cfg: 1.0,
        sampler_name: "euler",
        scheduler: "beta",
        positive: ["9", 0],
        negative: ["10", 0],
        latent_image: ["12", 0],
        start_at_step: 1,
        end_at_step: totalSteps,
        return_with_leftover_noise: "disable",
      },
    };
    workflow["13"] = {
      class_type: "VAEDecode",
      inputs: {
        samples: ["125", 0],
        vae: ["3", 0],
      },
    };
  } else {
    workflow["12"] = {
      class_type: "KSampler",
      inputs: {
        model: kontextModelRef,
        positive: ["9", 0],
        negative: ["10", 0],
        latent_image: ["11", 0],
        seed,
        steps: totalSteps,
        cfg: 1.0,
        sampler_name: "euler",
        scheduler: "beta",
        denoise: 1.0,
      },
    };
    workflow["13"] = {
      class_type: "VAEDecode",
      inputs: {
        samples: ["12", 0],
        vae: ["3", 0],
      },
    };
  }

  workflow["20"] = {
    class_type: "SaveImage",
    inputs: {
      filename_prefix: "TripShot_Kontext",
      images: ["13", 0],
    },
  };

  return workflow;
}

/** Queue a ComfyUI workflow, poll until completion, and return Base64 PNG Data URL. */
export async function executeComfyWorkflow(
  comfyUrl: string,
  workflow: ComfyWorkflow,
  timeoutMs = 240_000
): Promise<{ imageUrl: string; timeSec: string }> {
  const startTime = Date.now();
  const clientId = randomUUID();

  const queueRes = await fetch(`${comfyUrl}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: workflow, client_id: clientId }),
  });

  if (!queueRes.ok) {
    const errText = await queueRes.text();
    throw new Error(`ComfyUI 워크플로우 실행 요청 실패: ${queueRes.status} ${errText}`);
  }

  const queueData = await queueRes.json();
  const promptId: string = queueData.prompt_id;

  // Poll /history/{prompt_id}
  while (Date.now() - startTime < timeoutMs) {
    await new Promise((r) => setTimeout(r, 1000));

    const histRes = await fetch(`${comfyUrl}/history/${promptId}`, { cache: "no-store" });
    if (!histRes.ok) continue;

    const histData = await histRes.json();
    const entry = histData?.[promptId];
    if (!entry) continue;

    if (entry.status?.status_str === "error") {
      const messages = JSON.stringify(entry.status?.messages || "Unknown ComfyUI error");
      throw new Error(`로컬 AI 생성 오류: ${messages}`);
    }

    const outputs = (entry.outputs || {}) as Record<
      string,
      { images?: Array<{ filename?: string; subfolder?: string; type?: string }> }
    >;
    const saveNode = outputs["20"] || Object.values(outputs).find((o) => (o?.images?.length ?? 0) > 0);
    const imgInfo = saveNode?.images?.[0];

    if (imgInfo?.filename) {
      const viewUrl = `${comfyUrl}/view?filename=${encodeURIComponent(
        imgInfo.filename
      )}&subfolder=${encodeURIComponent(imgInfo.subfolder || "")}&type=${encodeURIComponent(
        imgInfo.type || "output"
      )}`;
      const imgRes = await fetch(viewUrl, { cache: "no-store" });
      if (!imgRes.ok) {
        throw new Error(`생성된 이미지 다운로드 실패: ${imgRes.status}`);
      }
      const arrayBuf = await imgRes.arrayBuffer();
      const base64 = Buffer.from(arrayBuf).toString("base64");
      const timeSec = ((Date.now() - startTime) / 1000).toFixed(1);
      return {
        imageUrl: `data:image/png;base64,${base64}`,
        timeSec,
      };
    }
  }

  throw new Error("로컬 AI 이미지 생성 시간이 초과되었습니다 (240초).");
}
