const functions = require("firebase-functions");
const admin = require("firebase-admin");
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const { GoogleGenAI } = require("@google/genai");

if (!admin.apps.length) {
  admin.initializeApp();
}

const app = express();

// Allow CORS for tripshot.world and local testing
app.use(cors({ origin: true }));
app.use(express.json({ limit: "30mb" }));

// Server-authoritative plan catalog (client NEVER decides price or credit amount)
const PLAN_CATALOG = Object.freeze({
  starter: { id: "starter", name: "Starter Plan", amount: "9.00", currency: "USD", credits: 20 },
  pro: { id: "pro", name: "Pro Plan", amount: "19.00", currency: "USD", credits: 60 },
  ultimate: { id: "ultimate", name: "Ultimate Plan", amount: "39.00", currency: "USD", credits: 150 },
});

// Default to PayPal Sandbox (test mode); switching to live is an explicit operator env step
function getPayPalApiBase() {
  return process.env.PAYPAL_ENV === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";
}

async function getPayPalAccessToken() {
  const clientId = process.env.PAYPAL_CLIENT_ID;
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
  return data.access_token;
}

const processedOrderIdsMemory = new Set();

const COMFYUI_TUNNEL_URL = (
  process.env.COMFYUI_TUNNEL_URL || ""
).replace(/\/$/, "");
const OLLAMA_TUNNEL_URL = (
  process.env.OLLAMA_TUNNEL_URL || ""
).replace(/\/$/, "");

const capabilityCache = new Map();

async function getComfyCapabilities(comfyUrl) {
  const cached = capabilityCache.get(comfyUrl);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  const fallback = {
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
    });
    if (!res.ok) return fallback;
    const info = await res.json();

    const unetList = info?.UnetLoaderGGUF?.input?.required?.unet_name?.[0] || [];
    const pulidList = info?.PulidFluxModelLoader?.input?.required?.pulid_file?.[0] || [];
    const loraList = info?.LoraLoaderModelOnly?.input?.required?.lora_name?.[0] || [];

    const caps = {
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

function parseBase64DataUrl(input) {
  const match = input.match(/^data:(image\/[\w+.-]+);base64,(.+)$/);
  if (match) return { mimeType: match[1], data: match[2] };
  return {
    mimeType: "image/jpeg",
    data: input.includes("base64,") ? input.split("base64,")[1] : input,
  };
}

async function generateWithGeminiFallback({ userPhoto, customBgBase64, prompt }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY가 설정되어 있지 않습니다.");
  }

  const startTime = Date.now();
  const ai = new GoogleGenAI({ apiKey });
  const selfie = parseBase64DataUrl(userPhoto);
  const parts = [
    {
      text: `Keep the exact same person from the reference selfie with 100% facial biometric fidelity (exact eyes, nose, mouth, face shape, hairstyle, skin tone). ${prompt}`,
    },
    { inlineData: { mimeType: selfie.mimeType, data: selfie.data } },
  ];

  if (customBgBase64) {
    const bg = parseBase64DataUrl(customBgBase64);
    parts.push({ inlineData: { mimeType: bg.mimeType, data: bg.data } });
  }

  const candidateModels = [
    process.env.GEMINI_IMAGE_MODEL || "gemini-3.1-flash-image-preview",
    "gemini-2.5-flash-image",
  ];

  let lastErr = null;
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
            imageUrl: `data:${mime};base64,${part.inlineData.data}`,
            timeSec,
            model,
          };
        }
      }
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr || new Error("Gemini 폴백 이미지 생성에 실패했습니다.");
}

// 30-Year Master Documentary & Landscape Photographer Wide-Angle Scenic Descriptions (Gender-Neutral)
const MASTER_STYLE_PROMPT_MAP = {
  // Extreme Destinations
  trolltunga:
    "at the iconic cliff overlook of Trolltunga in Norway. The vast panoramic Ringedalsvatnet fjord, sheer 700m granite cliffs, and distant snow-dusted mountain peaks occupy 70% of the composition in crisp deep focus. Positioned naturally off-center on the granite rock ledge is a solo traveler wearing a stylish alpine outdoor windbreaker jacket, hiking pants, and trekking shoes in a full-body shot (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",
  devils_pool:
    "at Victoria Falls Devil's Pool in Zambia. The colossal 108m curtain of cascading waterfall, rising canyon mist, basalt cliff gorge, and emerald river pool occupy 70% of the composition in crisp deep focus. Positioned naturally in the emerald rock pool near the ledge is a solo traveler in stylish resort swimwear, seen from the knees up at 6 meters distance (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",
  kjeragbolten:
    "at Kjeragbolten in Norway. The dramatic deep Lysefjord canyon abyss and towering granite cliff walls occupy 70% of the composition in crisp deep focus. Standing naturally on the wedged boulder is a solo traveler wearing a stylish mountain windbreaker jacket, trekking pants, and hiking boots in a full-body head-to-toe shot from 7 meters away (occupying 30% to 34% of the frame height with natural 1:8 head-to-body proportions)",
  huashan_plank:
    "at the cliffside plank walk of Mount Huashan in China. The sheer vertical granite mountain face, misty peaks, and vast valley below occupy 70% of the composition in crisp deep focus. Standing naturally along the narrow wooden cliffside walkway is a solo traveler wearing a stylish outdoor jacket, trekking pants, and hiking shoes in a full-body shot from 7 meters away (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",
  pedra_telegrafo:
    "at Pedra do Telegrafo cliff overlook in Brazil. Everything in the foreground and background—the granite cliff rock, the curved white sand beach far below, the breaking white ocean waves, and the forested coastal mountains—is 100% sharp in deep optical focus, occupying 70% of the composition. Positioned naturally off-center on the granite cliff rock is a solo traveler wearing a stylish navy outdoor windbreaker jacket over a white crew-neck t-shirt, khaki hiking pants, and hiking shoes in a full-body head-to-toe shot from 8 meters away (occupying 30% to 34% of the frame height with natural 1:8 head-to-body proportions)",
  death_road:
    "along the dramatic cliffside Yungas Road in Bolivia. The towering misty Andean rainforest canyon cliffs and winding mountain road occupy 70% of the composition in crisp deep focus. Standing naturally with a mountain bike on the gravel overlook is a solo traveler in stylish adventure cycling attire in a full-body shot from 7 meters away (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",
  yasur_volcano:
    "at the crater rim of Mount Yasur volcano in Vanuatu. The vast volcanic caldera, glowing red lava bursts, and dark ash slopes occupy 70% of the composition in crisp twilight focus. Standing safely on the rocky observation ridge is a solo traveler wearing a stylish outdoor travel jacket and trekking pants in a full-body shot from 7 meters away (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",
  trift_bridge:
    "on the Trift suspension bridge in the Swiss Alps. The sweeping turquoise glacial lake, rugged snow-capped alpine peaks, and long suspension cables occupy 70% of the composition in crisp deep focus. Standing naturally on the wooden bridge deck is a solo traveler wearing a stylish alpine jacket and trekking pants in a full-body shot from 7 meters away (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",
  rooftopping:
    "at an open-air luxury rooftop terrace in Dubai. The glittering panoramic city skyline and the towering Burj Khalifa occupy 70% of the composition in crisp twilight focus. Standing naturally near the glass terrace railing is a solo traveler in chic smart-casual evening travel attire in a full-body/knee-up shot from 6 meters away (occupying 32% to 36% of the frame height with natural 1:8 head-to-body proportions)",
  jacobs_well:
    "at Jacob's Well artesian spring in Texas. The crystal-clear turquoise spring water, submerged limestone cavern opening, and sunlit ripples occupy 70% of the composition in crisp focus. Resting naturally in the clear spring water is a solo traveler in stylish swimwear from 6 meters away (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",

  // Indonesia & World Destinations
  kelingking:
    "at the scenic cliff viewpoint overlooking Kelingking Beach in Nusa Penida Bali. The iconic T-Rex limestone headland, turquoise ocean waves, and white sand cove far below occupy 70% of the composition in crisp deep focus. Standing naturally on the viewpoint ridge is a solo traveler in stylish tropical resort wear in a full-body shot from 7 meters away (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",
  devils_tears:
    "on the rugged coastal limestone cliffs of Devil's Tears in Nusa Lembongan. Massive crashing turquoise ocean waves and rising sea spray occupy 70% of the composition in crisp deep focus. Standing safely on the dry coastal rock ledge is a solo traveler in stylish ocean vacation attire in a full-body shot from 7 meters away (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",
  bromo:
    "at the volcanic viewpoint overlooking Mount Bromo in East Java Indonesia. The smoking Bromo crater, vast Tengger sand sea, and misty volcanic peaks at sunrise occupy 70% of the composition in crisp deep focus. Standing naturally on the viewpoint terrace is a solo traveler wearing a stylish warm outdoor jacket and travel pants in a full-body shot from 7 meters away (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",
  ijen:
    "near the turquoise crater lake of Kawah Ijen volcano in East Java. The wide emerald-turquoise volcanic lake and pale yellow sulfur rock cliffs occupy 70% of the composition in crisp deep focus. Standing naturally on the rocky trail overlook is a solo traveler in stylish trekking attire in a full-body shot from 7 meters away (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",
  tumpak_sewu:
    "at the canyon floor viewpoint of Tumpak Sewu Waterfall in East Java. The grand semi-circular 120m curtain of cascading waterfalls and lush jungle cliffs occupy 70% of the composition in crisp deep focus. Standing naturally on a flat canyon rock in the midground is a solo traveler in stylish adventure travel clothes in a full-body shot from 8 meters away (occupying 28% to 33% of the frame height with natural 1:8 head-to-body proportions)",
  jomblang:
    "inside the vast cavern of Jomblang Cave in Yogyakarta Indonesia. Dramatic natural sunbeams piercing down from the giant sinkhole roof and ancient cave vegetation occupy 70% of the composition. Standing naturally on the rocky cave trail is a solo traveler in explorer travel attire in a full-body shot from 7 meters away (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",
  timang:
    "overlooking the wooden coastal gondola and rocky island at Timang Beach in Yogyakarta. Crashing turquoise Indian Ocean waves and rugged coral cliffs occupy 70% of the composition in crisp deep focus. Standing naturally on the coastal rock overlook is a solo traveler in stylish vacation clothes in a full-body shot from 7 meters away (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",
  rinjani:
    "along the crater rim ridge of Mount Rinjani in Lombok Indonesia. The vast deep-blue Segara Anak crater lake and volcanic cone occupy 70% of the composition in crisp deep focus. Standing naturally on the volcanic ridge trail is a solo traveler in stylish trekking gear in a full-body shot from 7 meters away (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",
  sipiso_piso:
    "at the scenic overlook of Sipiso-piso Waterfall in North Sumatra. The towering 120m plunge waterfall, lush green canyon walls, and Lake Toba highlands occupy 70% of the composition in crisp deep focus. Standing naturally on the viewpoint terrace is a solo traveler in stylish travel attire in a full-body shot from 7 meters away (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",
  wanagiri:
    "at the scenic lookout overlooking Lake Buyan at Wanagiri Hidden Hills in Bali. The calm mountain lake and lush green highland hills occupy 70% of the composition in crisp deep focus. Sitting naturally on the woven bamboo lookout platform is a solo traveler in chic vacation attire from 6 meters away (occupying 30% to 35% of the frame height with natural 1:8 head-to-body proportions)",
  bali_swing:
    "on the famous high jungle swing in Ubud Bali. The expansive tropical palm canyon and emerald rice terraces below occupy 70% of the composition in crisp daylight focus. Sitting naturally on the jungle swing seat is a solo traveler in stylish resort vacation attire from 7 meters away (occupying 30% to 34% of the frame height with natural 1:8 head-to-body proportions)",
  borobudur:
    "along the carved volcanic stone terrace of Borobudur Temple in Java Indonesia. The ancient perforated stone stupas, temple architecture, and misty Menoreh hills occupy 70% of the composition in crisp morning focus. Standing naturally along the stone walkway is a solo traveler in neat modest travel attire in a full-body shot from 6 meters away (occupying 32% to 36% of the frame height with natural 1:8 head-to-body proportions)",
  paris:
    "on the wide stone esplanade of Place du Trocadero in Paris. The entire iconic Eiffel Tower rising majestically into the blue sky and the Champ de Mars trees occupy 70% of the composition in crisp deep focus. Standing naturally off-center on the stone terrace is a solo traveler wearing a chic tailored trench coat over smart casual attire in a full-body shot from 7 meters away (occupying 32% to 36% of the frame height with natural 1:8 head-to-body proportions)",
  santorini:
    "on a whitewashed cliffside terrace in Oia Santorini Greece. The iconic blue-domed churches, white Cycladic village houses, and the deep blue Aegean Sea caldera occupy 70% of the composition in crisp daylight focus. Standing naturally by the terrace wall is a solo traveler in chic Mediterranean linen resort wear in a full-body shot from 6 meters away (occupying 32% to 36% of the frame height with natural 1:8 head-to-body proportions)",

  // Studio & ID Photo Concepts
  corporate:
    "Editorial executive portrait of a confident professional with a gentle warm approachable smile, wearing a tailored dark navy business suit jacket and crisp white dress shirt, standing in a bright modern glass-and-wood architectural executive office with soft natural daylight and refined bokeh depth, shot on an 85mm f/2.8 lens, balanced waist-up framing with generous headroom",
  business_suit:
    "Editorial executive portrait of a confident professional with a gentle warm approachable smile, wearing a tailored dark navy business suit jacket and crisp white dress shirt, standing in a bright modern glass-and-wood architectural executive office with soft natural daylight and refined bokeh depth, shot on an 85mm f/2.8 lens, balanced waist-up framing with generous headroom",
  business:
    "Editorial executive portrait of a confident professional with a gentle warm approachable smile, wearing a tailored dark navy business suit jacket and crisp white dress shirt, standing in a bright modern glass-and-wood architectural executive office with soft natural daylight and refined bokeh depth, shot on an 85mm f/2.8 lens, balanced waist-up framing with generous headroom",
  studio:
    "High-end modern photography studio portrait of a charismatic person with a gentle warm relaxed smile and approachable friendly eyes, wearing a tailored charcoal-navy blazer over a crisp white crew-neck shirt, seated or standing naturally in a stylish architectural daylight loft studio with soft warm textured plaster walls, subtle modern interior depth, and flattering soft diffused studio key light with gentle rim light, shot on an 85mm f/2.8 medium-format lens, balanced chest-up to waist-up framing with generous headroom",
  astronaut:
    "Cinematic editorial portrait of an astronaut wearing an authentic detailed NASA EVA spacesuit (helmet off) inside a spacecraft module, natural knee-up proportions",
  van_gogh:
    "Expressive post-impressionist oil painting portrait in the thick impasto brushwork style of Vincent van Gogh's Starry Night",
  yearbook:
    "Authentic 1990s American high school yearbook studio portrait wearing a retro preppy blazer against a classic mottled studio backdrop",
  sherlock:
    "Cinematic portrait wearing a classic Victorian tweed Inverness coat in a warm candlelit 221B Baker Street study lined with leather-bound books, knee-up framing",
  idol:
    "Contemporary K-pop editorial fashion portrait with refined studio lighting, stylish stage outfit, waist-up framing",
  kdrama:
    "Cinematic Korean drama still wearing a warm cashmere coat on a tree-lined Seoul street with soft natural daylight, waist-up framing",
  id_photo:
    "Official standard ID card portrait. Centered head-and-shoulders bust shot wearing a neat tailored dark business suit and crisp white shirt, symmetrical shoulders, 18% clear headroom above hair",
  passport:
    "Official ICAO international passport portrait. Centered front-facing bust shot wearing neat dark formal attire, visible collarbones and symmetrical shoulders, 18% clear headroom above hair",
  student:
    "Clean student ID & profile portrait. Upper-chest portrait wearing a crisp button-down oxford shirt with a warm natural smile, 18% clear headroom above hair",
};

const KOREAN_LANDMARK_ENRICHER = [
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

function cleanKoreanScenePhrase(rawText) {
  return rawText
    .replace(/(위에서|앞에서|배경으로|에서)\s*(찍은|촬영한)?\s*(사진|화보|인생샷|샷|모습|이미지)/g, "$1")
    .replace(/(찍은|촬영한)\s*(사진|화보|인생샷|샷|모습|이미지)/g, "")
    .replace(/\b(사진|화보|인생샷|배경)\b/g, "")
    .trim();
}

function cleanEnglishScenePhrase(enText) {
  return enText
    .replace(/^(a\s+)?(photo|picture|image|shot|portrait)\s+(taken\s+|captured\s+)?(at|in|on|from|near|by|of)\s+/i, "")
    .replace(/^(taken\s+|captured\s+)(at|in|on|from|near|by)\s+/i, "")
    .replace(/\s+(photo|picture|photograph|image)\.?$/i, "")
    .replace(/^["']|["']$/g, "")
    .trim();
}

async function translatePromptWithOllama(koreanText) {
  if (!koreanText || !koreanText.trim()) return null;
  const raw = koreanText.trim();

  // 1. Check curated landmark enricher first for unmistakable architectural/scenic detail
  for (const item of KOREAN_LANDMARK_ENRICHER) {
    if (item.match.test(raw)) {
      return item.scene;
    }
  }

  // If already English ASCII, clean and return
  if (!/[ㄱ-ㅎ|ㅏ-ㅣ|가-힣]/.test(raw)) {
    return cleanEnglishScenePhrase(raw);
  }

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
        ? gtxData[0].map((seg) => seg?.[0] || "").join("")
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

  // 3. Fallback: Lightweight Ollama model (prefer 0.8B Connect model over 30B models that compete with ComfyUI VRAM)
  if (!OLLAMA_TUNNEL_URL) return null;
  try {
    const tagsRes = await fetch(`${OLLAMA_TUNNEL_URL}/api/tags`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!tagsRes.ok) return null;
    const tagsData = await tagsRes.json();
    const models = tagsData?.models || [];
    const fastModel =
      models.find((m) => /0\.8B|1B|3B|connect/i.test(m.name))?.name || models[0]?.name;
    if (!fastModel) return null;

    const genRes = await fetch(`${OLLAMA_TUNNEL_URL}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({
        model: fastModel,
        stream: false,
        prompt: `Translate this Korean location/scene into a concise English location phrase (output ONLY the English phrase):\n"${cleanedKo}"`,
      }),
    });
    if (!genRes.ok) return null;
    const genData = await genRes.json();
    const resp = genData?.response?.trim();
    return resp ? `at ${cleanEnglishScenePhrase(resp)}` : null;
  } catch {
    return null;
  }
}

async function uploadBase64ToComfyUI(comfyUrl, base64Input, prefix = "tripshot") {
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
  const filename = `${prefix}_${Date.now()}_${crypto.randomUUID().slice(0, 6)}.${ext}`;
  const buffer = Buffer.from(raw, "base64");

  const form = new FormData();
  form.append("image", new Blob([buffer], { type: mime }), filename);
  form.append("overwrite", "true");

  const res = await fetch(`${comfyUrl}/upload/image`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`ComfyUI 이미지 업로드 실패 (${res.status}): ${errText}`);
  }
  const data = await res.json();
  return data.name || filename;
}

async function uploadUrlToComfyUI(comfyUrl, imageUrl, prefix = "cardref") {
  try {
    const targetUrl = imageUrl.startsWith("/")
      ? `https://tripshot.world${imageUrl}`
      : imageUrl;
    if (!targetUrl.startsWith("http")) return undefined;
    const imgRes = await fetch(targetUrl, { signal: AbortSignal.timeout(12000) });
    if (!imgRes.ok) return undefined;
    const contentType = imgRes.headers.get("content-type") || "image/jpeg";
    const arrBuf = await imgRes.arrayBuffer();
    const ext = contentType.includes("png") ? "png" : contentType.includes("webp") ? "webp" : "jpg";
    const filename = `${prefix}_${Date.now()}_${crypto.randomUUID().slice(0, 6)}.${ext}`;
    const form = new FormData();
    form.append("image", new Blob([Buffer.from(arrBuf)], { type: contentType }), filename);
    form.append("overwrite", "true");
    const upRes = await fetch(`${comfyUrl}/upload/image`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(15000),
    });
    if (!upRes.ok) return undefined;
    const data = await upRes.json();
    return data.name || filename;
  } catch {
    return undefined;
  }
}

function buildMasterPrompt({ styleKey, gender, bgColor, customPrompt, fixPrompt }) {
  const isIdPhoto = ["id_photo", "passport", "student"].includes(styleKey);
  const subjectLabel = gender === "male" ? "a stylish Korean man" : "a stylish Korean woman";
  const isStudioStyle = [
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
  ].includes(styleKey);

  let sceneDesc = "";
  if ((styleKey === "custom" || styleKey === "custom_travel") && customPrompt) {
    const cleanCustom = customPrompt.trim();
    const locPhrase = /^(at|on|in|along|near|inside|overlooking|by|under)\b/i.test(cleanCustom)
      ? cleanCustom
      : `at ${cleanCustom}`;
    sceneDesc = `${locPhrase}, occupying 68% of the composition in crisp deep focus. Positioned naturally off-center facing the camera directly is ${subjectLabel} wearing stylish travel attire, looking straight into the camera lens with a clear front-facing view of the face (never turned away, never showing the back of the head), captured in a full-body / three-quarter shot from 6 meters away (occupying 32% to 35% of the frame height with natural 1:8 head-to-body proportions)`;
  } else if (MASTER_STYLE_PROMPT_MAP[styleKey]) {
    const baseDesc = MASTER_STYLE_PROMPT_MAP[styleKey]
      .replace(/a solo traveler/gi, subjectLabel)
      .replace(/a confident professional/gi, `${subjectLabel}, a confident professional`)
      .replace(/a charismatic person/gi, subjectLabel);
    sceneDesc = `${baseDesc}, with the subject facing the camera directly and looking straight into the camera lens with a clear front-facing view of the face`;
  } else {
    sceneDesc = `at ${styleKey.replace(/_/g, " ")}, wide-angle scenic travel photograph where the grand landmark occupies 68% of the frame and ${subjectLabel} in stylish outdoor attire stands facing the camera directly, looking straight into the camera lens with a clear front-facing view of the face in a full-body shot from 6 meters away (occupying 32% to 35% of the frame height with natural 1:8 head-to-body proportions)`;
  }

  if (bgColor && isIdPhoto) {
    const bgMap = {
      white: "Set against a clean solid pure white studio backdrop.",
      blue: "Set against a clean solid soft light blue passport studio backdrop.",
      gray: "Set against a clean solid light gray professional studio backdrop.",
    };
    sceneDesc += `. ${bgMap[bgColor] || bgMap.white}`;
  }

  if (fixPrompt) {
    sceneDesc += `. Additional refinement: ${fixPrompt}`;
  }

  if (isIdPhoto || isStudioStyle) {
    return {
      prompt: `${sceneDesc}. Front-facing portrait looking directly into the camera lens. Shot by a 30-year master portrait photographer, flattering soft diffused studio lighting with gentle warm skin tone, natural skin texture with real pores, crisp focus on eyes.`,
      width: isIdPhoto ? 768 : 896,
      height: isIdPhoto ? 1024 : 1152,
      isIdPhoto,
      isStudioStyle,
    };
  }

  return {
    prompt: `Wide-angle 24mm f/16 deep-focus landscape and travel photograph ${sceneDesc}. Shot by a 30-year veteran National Geographic landscape photographer on a Sony A7R V with a 24mm wide-angle lens at f/16, ISO 100, in crisp natural 5500K daylight. Everything from the foreground terrain to the distant landmark horizon is in 100% tack-sharp optical focus with zero background blur and zero bokeh, realistic outdoor sunlight and natural skin texture.`,
    width: 896,
    height: 1152,
    isIdPhoto: false,
    isStudioStyle: false,
  };
}

/**
 * Primary Travel & Studio Pipeline:
 * FLUX.1-dev + PuLID-Flux (start_at=0.08 for wide full-body travel shots so step 1 establishes wide-angle full-body scale and steps 2-12 lock the front-facing face)
 * + ReActorFaceSwap (inswapper_128 + CodeFormer) blended at 78% for 100% 1:1 facial likeness even on distant full-body shots.
 */
function buildMasterPulidReactorWorkflow({
  selfieFilename,
  prompt,
  width,
  height,
  isIdPhoto,
  isStudioStyle,
  useFaceSwap = true,
  steps = 18,
  seed,
  capabilities,
}) {
  const finalSeed = seed ?? Math.floor(Math.random() * 2_000_000_000);
  // Maximize 1:1 facial identity fidelity: engage PuLID early and keep it through 90% of sampling
  const startAt = isIdPhoto || isStudioStyle ? 0.0 : 0.04;
  const endAt = isIdPhoto || isStudioStyle ? 0.94 : 0.90;
  const pulidWeight = 1.0;
  // High blend factor (0.86~0.90) + low codeformer_weight (0.35) preserves exact eyes/nose/mouth instead of generic AI face
  const blendFactor = isIdPhoto || isStudioStyle ? 0.90 : 0.86;

  const canUseTurbo = capabilities ? capabilities.hasTurboLora : true;
  const canUseReActor = useFaceSwap && (capabilities ? capabilities.hasReActor : true);
  const canUseColorTransfer = capabilities ? capabilities.hasColorTransfer : false;
  const canUseSharpen = capabilities ? capabilities.hasImageSharpen : true;

  const workflow = {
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
      class_type: "PulidFluxEvaClipLoader",
      inputs: {},
    },
    "6": {
      class_type: "PulidFluxInsightFaceLoader",
      inputs: { provider: "CPU" },
    },
    "7": {
      class_type: "LoadImage",
      inputs: { image: selfieFilename },
    },
  };

  // Skip flux_realism_lora here because it pulls facial structure toward generic stock faces and logs GGUF key mismatches
  let modelRef = ["1", 0];
  if (canUseTurbo) {
    workflow["8"] = {
      class_type: "LoraLoaderModelOnly",
      inputs: {
        model: modelRef,
        lora_name: "flux_turbo_alpha.safetensors",
        strength_model: 0.45,
      },
    };
    modelRef = ["8", 0];
  }

  workflow["9"] = {
    class_type: "ApplyPulidFlux",
    inputs: {
      model: modelRef,
      pulid_flux: ["4", 0],
      eva_clip: ["5", 0],
      face_analysis: ["6", 0],
      image: ["7", 0],
      weight: pulidWeight,
      start_at: startAt,
      end_at: endAt,
    },
  };
  workflow["10"] = {
    class_type: "CLIPTextEncode",
    inputs: {
      text: prompt,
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
  workflow["13"] = {
    class_type: "EmptySD3LatentImage",
    inputs: {
      width,
      height,
      batch_size: 1,
    },
  };
  workflow["14"] = {
    class_type: "KSampler",
    inputs: {
      model: ["9", 0],
      positive: ["11", 0],
      negative: ["12", 0],
      latent_image: ["13", 0],
      seed: finalSeed,
      steps: canUseTurbo ? steps : Math.max(steps, 22),
      cfg: 1.0,
      sampler_name: "euler",
      scheduler: "beta",
      denoise: 1.0,
    },
  };
  workflow["15"] = {
    class_type: "VAEDecode",
    inputs: {
      samples: ["14", 0],
      vae: ["3", 0],
    },
  };

  let finalRef = ["15", 0];
  if (canUseReActor) {
    workflow["17"] = {
      class_type: "ReActorFaceSwap",
      inputs: {
        enabled: true,
        input_image: ["15", 0],
        source_image: ["7", 0],
        swap_model: "inswapper_128.onnx",
        facedetection: "retinaface_resnet50",
        face_restore_model: "codeformer.pth",
        face_restore_visibility: 0.85,
        codeformer_weight: 0.35,
        detect_gender_input: "no",
        detect_gender_source: "no",
        input_faces_index: "0",
        source_faces_index: "0",
        console_log_level: 1,
      },
    };
    let swapRef = ["17", 0];
    if (canUseColorTransfer) {
      workflow["175"] = {
        class_type: "ColorTransfer",
        inputs: {
          image_target: ["17", 0],
          image_ref: ["15", 0],
          method: "mkl_lab",
          source_stats: "per_frame",
          strength: 0.50,
        },
      };
      swapRef = ["175", 0];
    }
    workflow["18"] = {
      class_type: "ImageBlend",
      inputs: {
        image1: ["15", 0],
        image2: swapRef,
        blend_factor: blendFactor,
        blend_mode: "normal",
      },
    };
    finalRef = ["18", 0];
    if (canUseSharpen) {
      workflow["19"] = {
        class_type: "ImageSharpen",
        inputs: {
          image: ["18", 0],
          sharpen_radius: 1,
          sigma: 0.55,
          alpha: 0.16,
        },
      };
      finalRef = ["19", 0];
    }
  }

  workflow["20"] = {
    class_type: "SaveImage",
    inputs: {
      filename_prefix: "TripShot_Master_Wide",
      images: finalRef,
    },
  };

  return workflow;
}

/**
 * Multi-Image / Refinement Pipeline (when customBgBase64 or previousImageUrl is provided):
 * FLUX.1-Kontext-dev + optional ReActorFaceSwap (gentle blend)
 */
function buildKontextRefinementWorkflow({
  selfieFilename,
  refImageFilename,
  prompt,
  width,
  height,
  steps = 16,
  seed,
  capabilities,
}) {
  const finalSeed = seed ?? Math.floor(Math.random() * 2_000_000_000);
  const canUseTurbo = capabilities ? capabilities.hasTurboLora : false;
  const canUseReActor = capabilities ? capabilities.hasReActor : false;
  const canUseColorTransfer = capabilities ? capabilities.hasColorTransfer : false;
  const canUseSharpen = capabilities ? capabilities.hasImageSharpen : true;

  const workflow = {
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
      inputs: { image: selfieFilename },
    },
    "5": {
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
        text: prompt,
        clip: ["2", 0],
      },
    },
    "8": {
      class_type: "ReferenceLatent",
      inputs: {
        conditioning: ["7", 0],
        latent: ["6", 0],
      },
    },
    "14": {
      class_type: "LoadImage",
      inputs: { image: refImageFilename },
    },
    "15": {
      class_type: "FluxKontextImageScale",
      inputs: { image: ["14", 0] },
    },
    "16": {
      class_type: "VAEEncode",
      inputs: {
        pixels: ["15", 0],
        vae: ["3", 0],
      },
    },
    "17": {
      class_type: "ReferenceLatent",
      inputs: {
        conditioning: ["8", 0],
        latent: ["16", 0],
      },
    },
    "9": {
      class_type: "FluxGuidance",
      inputs: {
        conditioning: ["17", 0],
        guidance: 2.5,
      },
    },
    "10": {
      class_type: "ConditioningZeroOut",
      inputs: {
        conditioning: ["7", 0],
      },
    },
    "11": {
      class_type: "EmptySD3LatentImage",
      inputs: {
        width,
        height,
        batch_size: 1,
      },
    },
  };

  let modelRef = ["1", 0];
  if (canUseTurbo) {
    workflow["118"] = {
      class_type: "LoraLoaderModelOnly",
      inputs: {
        model: ["1", 0],
        lora_name: "flux_turbo_alpha.safetensors",
        strength_model: 0.45,
      },
    };
    modelRef = ["118", 0];
  }

  workflow["12"] = {
    class_type: "KSampler",
    inputs: {
      model: modelRef,
      positive: ["9", 0],
      negative: ["10", 0],
      latent_image: ["11", 0],
      seed: finalSeed,
      steps: canUseTurbo ? steps : Math.max(steps, 20),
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

  let finalRef = ["13", 0];
  if (canUseReActor) {
    workflow["18"] = {
      class_type: "ReActorFaceSwap",
      inputs: {
        enabled: true,
        input_image: ["13", 0],
        source_image: ["4", 0],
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
    let swapRef = ["18", 0];
    if (canUseColorTransfer) {
      workflow["185"] = {
        class_type: "ColorTransfer",
        inputs: {
          image_target: ["18", 0],
          image_ref: ["13", 0],
          method: "mkl_lab",
          source_stats: "per_frame",
          strength: 0.65,
        },
      };
      swapRef = ["185", 0];
    }
    workflow["19"] = {
      class_type: "ImageBlend",
      inputs: {
        image1: ["13", 0],
        image2: swapRef,
        blend_factor: 0.56,
        blend_mode: "normal",
      },
    };
    finalRef = ["19", 0];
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
      finalRef = ["195", 0];
    }
  }

  workflow["20"] = {
    class_type: "SaveImage",
    inputs: {
      filename_prefix: "TripShot_Kontext_Refine",
      images: finalRef,
    },
  };

  return workflow;
}

async function executeComfyWorkflow(comfyUrl, workflow, timeoutMs = 240000) {
  const startTime = Date.now();
  const clientId = crypto.randomUUID();

  const queueRes = await fetch(`${comfyUrl}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: workflow, client_id: clientId }),
    signal: AbortSignal.timeout(15000),
  });

  if (!queueRes.ok) {
    const errText = await queueRes.text().catch(() => "");
    throw new Error(`ComfyUI 작업 큐 등록 실패 (${queueRes.status}): ${errText}`);
  }

  const queueData = await queueRes.json();
  const promptId = queueData.prompt_id;
  if (!promptId) {
    throw new Error("ComfyUI prompt_id가 반환되지 않았습니다.");
  }

  while (Date.now() - startTime < timeoutMs) {
    await new Promise((r) => setTimeout(r, 1200));

    const histRes = await fetch(`${comfyUrl}/history/${promptId}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!histRes.ok) continue;

    const histData = await histRes.json();
    const entry = histData?.[promptId];
    if (!entry) continue;

    if (entry.status?.status_str === "error") {
      const msgs = JSON.stringify(entry.status?.messages || []);
      throw new Error(`ComfyUI 렌더링 오류: ${msgs}`);
    }

    const outputs = entry.outputs || {};
    const saveNode = outputs["20"] || Object.values(outputs)[0];
    const imgInfo = saveNode?.images?.[0];
    if (imgInfo?.filename) {
      const params = new URLSearchParams({
        filename: imgInfo.filename,
        subfolder: imgInfo.subfolder || "",
        type: imgInfo.type || "output",
      });
      const viewRes = await fetch(`${comfyUrl}/view?${params.toString()}`, {
        signal: AbortSignal.timeout(25000),
      });
      if (!viewRes.ok) {
        throw new Error(`생성된 이미지 다운로드 실패 (${viewRes.status})`);
      }
      const arrBuf = await viewRes.arrayBuffer();
      const b64 = Buffer.from(arrBuf).toString("base64");
      const timeSec = ((Date.now() - startTime) / 1000).toFixed(1);
      return {
        imageUrl: `data:image/png;base64,${b64}`,
        timeSec,
      };
    }
  }

  throw new Error("M5 Ultra 이미지 생성 시간이 초과되었습니다.");
}

// Health check endpoint
app.get(["/api/health", "/health"], async (req, res) => {
  const geminiFallbackReady =
    process.env.ENABLE_GEMINI_FALLBACK !== "false" && Boolean(process.env.GEMINI_API_KEY);
  if (!COMFYUI_TUNNEL_URL) {
    return res.json({
      connected: false,
      configured: false,
      geminiFallbackReady,
      message: "COMFYUI_TUNNEL_URL 환경변수가 설정되지 않았습니다. (고정 Cloudflare Tunnel 권장)",
    });
  }
  try {
    const statsRes = await fetch(`${COMFYUI_TUNNEL_URL}/system_stats`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!statsRes.ok) {
      return res.json({ connected: false, geminiFallbackReady });
    }
    const [stats, capabilities] = await Promise.all([
      statsRes.json(),
      getComfyCapabilities(COMFYUI_TUNNEL_URL),
    ]);
    return res.json({
      connected: true,
      deviceName: "Apple M5 Ultra 96GB (Cloudflare Tunnel)",
      comfyVersion: stats?.system?.comfyui_version,
      capabilities,
      geminiFallbackReady,
    });
  } catch (err) {
    return res.json({
      connected: false,
      geminiFallbackReady,
      error: err.message,
    });
  }
});

// Master Photographer Local AI Generation Endpoint via Cloudflare Tunnel -> M5 Ultra 96GB (with optional Gemini fallback)
app.post(["/api/generate", "/generate"], async (req, res) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate, max-age=0");
  try {
    const {
      imageBase64,
      imageUrl,
      gender,
      destination,
      styleId,
      stylePreviewUrl,
      customPrompt,
      customBgBase64,
      customFixPrompt,
      rawCustomFixPrompt,
      previousImageUrl,
      bgColor,
    } = req.body || {};

    const userPhoto = imageBase64 || imageUrl;
    if (!userPhoto) {
      return res.status(400).json({
        success: false,
        error: "실제 사진을 먼저 업로드해 주세요.",
      });
    }

    const normalizedGender = gender === "male" ? "male" : "female";
    const rawKey = (styleId || destination || "trolltunga")
      .toLowerCase()
      .trim()
      .replace(/[-\s]/g, "_");
    const effectiveFix = (customFixPrompt || rawCustomFixPrompt || "").trim();
    const isIdPhotoReq = ["id_photo", "passport", "student"].includes(rawKey);
    const isCustomReq = rawKey === "custom" || rawKey === "custom_travel";
    // Only use card preview as a 2nd Kontext reference if explicitly opted in (prevents copying thumbnail person's body/pose!)
    const useCardPreviewRef =
      process.env.USE_CARD_PREVIEW_REF === "true" &&
      !isIdPhotoReq &&
      !isCustomReq &&
      Boolean(stylePreviewUrl);
    const allowGeminiFallback =
      process.env.ENABLE_GEMINI_FALLBACK !== "false" && Boolean(process.env.GEMINI_API_KEY);

    const [translatedCustom, translatedFix] = await Promise.all([
      customPrompt ? translatePromptWithOllama(customPrompt) : Promise.resolve(null),
      effectiveFix ? translatePromptWithOllama(effectiveFix) : Promise.resolve(null),
    ]);

    const { prompt, width, height, isIdPhoto, isStudioStyle } = buildMasterPrompt({
      styleKey: rawKey,
      gender: normalizedGender,
      bgColor,
      customPrompt: translatedCustom || customPrompt,
      fixPrompt: translatedFix || effectiveFix,
    });

    const respondSuccess = (imageUrlResult, timeSec, engineLabel) => {
      const lanePayload = {
        success: true,
        imageUrl: imageUrlResult,
        timeSec,
        engine: engineLabel,
      };
      return res.json({
        success: true,
        imageUrl: imageUrlResult,
        engine: engineLabel,
        styleKey: rawKey,
        lite: lanePayload,
        flashLite: lanePayload,
        pro: lanePayload,
      });
    };

    // Attempt M5 Ultra Local AI (ComfyUI) first if configured
    if (COMFYUI_TUNNEL_URL) {
      try {
        const [capabilities, selfieFilename, refImageFilename] = await Promise.all([
          getComfyCapabilities(COMFYUI_TUNNEL_URL),
          uploadBase64ToComfyUI(COMFYUI_TUNNEL_URL, userPhoto, "selfie"),
          customBgBase64
            ? uploadBase64ToComfyUI(COMFYUI_TUNNEL_URL, customBgBase64, "custombg")
            : previousImageUrl && previousImageUrl.startsWith("data:image/")
              ? uploadBase64ToComfyUI(COMFYUI_TUNNEL_URL, previousImageUrl, "prev")
              : useCardPreviewRef
                ? uploadUrlToComfyUI(COMFYUI_TUNNEL_URL, stylePreviewUrl, "cardbg")
                : Promise.resolve(undefined),
        ]);

        const kontextPrompt = refImageFilename
          ? `Edit the second reference image by keeping its exact background scenery, architecture, interior/outdoor setting, lighting, and atmosphere from the second image 100% identical, while placing/replacing the foreground subject with a solo person matching the exact gender, facial structure, eyes, nose, lips, hairstyle, and identity of the person in the first image (${prompt}).`
          : prompt;

        const useKontextPipeline = Boolean(refImageFilename) && capabilities.hasKontext;
        const ARTISTIC_STYLES = new Set(["van_gogh", "cartoon", "webtoon", "oil_painting"]);

        const workflow = useKontextPipeline
          ? buildKontextRefinementWorkflow({
              selfieFilename,
              refImageFilename,
              prompt: kontextPrompt,
              width,
              height,
              steps: 16,
              capabilities,
            })
          : buildMasterPulidReactorWorkflow({
              selfieFilename,
              prompt,
              width,
              height,
              isIdPhoto,
              isStudioStyle,
              useFaceSwap: !ARTISTIC_STYLES.has(rawKey),
              steps: 18,
              capabilities,
            });

        const result = await executeComfyWorkflow(COMFYUI_TUNNEL_URL, workflow);
        const engineLabel = useKontextPipeline
          ? "M5 Ultra 96GB (FLUX.1-Kontext-dev)"
          : `M5 Ultra 96GB (FLUX.1-dev + PuLID${capabilities.hasReActor ? " + ReActor" : ""})`;

        return respondSuccess(result.imageUrl, result.timeSec, engineLabel);
      } catch (localErr) {
        console.warn("[M5 Ultra Local AI Failed, checking fallback]:", localErr.message || localErr);
        if (!allowGeminiFallback) {
          throw localErr;
        }
      }
    } else if (!allowGeminiFallback) {
      return res.status(503).json({
        success: false,
        error: "M5 Ultra 로컬 AI 터널 주소(COMFYUI_TUNNEL_URL)가 설정되지 않았습니다.",
      });
    }

    // Automatic Gemini Image API fallback for 24/7 zero-downtime service
    const fb = await generateWithGeminiFallback({
      userPhoto,
      customBgBase64,
      prompt,
    });
    return respondSuccess(
      fb.imageUrl,
      fb.timeSec,
      `Gemini ${fb.model} (M5 Ultra 오프라인 자동 폴백)`
    );
  } catch (err) {
    console.error("[M5 Ultra Cloud Function Error]:", err);
    return res.status(500).json({
      success: false,
      error: `이미지 생성 오류: ${err.message || String(err)}`,
    });
  }
});

// Server-side PayPal Order Creation (planId only -> server decides exact USD amount)
app.post(["/api/payments/paypal/create-order", "/payments/paypal/create-order"], async (req, res) => {
  try {
    const planId = String(req.body?.planId || "").toLowerCase().trim();
    const plan = PLAN_CATALOG[planId];
    if (!plan) {
      return res.status(400).json({ success: false, error: "유효하지 않은 플랜 ID입니다." });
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
      return res.status(502).json({
        success: false,
        error: "PayPal 주문 생성에 실패했습니다.",
      });
    }

    return res.json({ success: true, orderId: orderData.id, planId: plan.id });
  } catch (err) {
    console.error("[PayPal Create Order Error]:", err.message || err);
    return res.status(500).json({
      success: false,
      error: err.message || "PayPal 주문 생성 중 오류가 발생했습니다.",
    });
  }
});

// Server-side PayPal Capture & Amount/Currency/Idempotency Verification + Firestore Credit Ledger
app.post(["/api/payments/paypal/capture-order", "/payments/paypal/capture-order"], async (req, res) => {
  try {
    const orderId = String(req.body?.orderId || "").trim();
    const requestedPlanId = String(req.body?.planId || "").toLowerCase().trim();
    const userId = String(req.body?.userId || "").trim();

    if (!orderId || !/^[A-Za-z0-9_-]{8,64}$/.test(orderId)) {
      return res.status(400).json({ success: false, error: "유효하지 않은 주문 번호입니다." });
    }

    const plan = PLAN_CATALOG[requestedPlanId];
    if (!plan) {
      return res.status(400).json({ success: false, error: "유효하지 않은 플랜 ID입니다." });
    }

    if (processedOrderIdsMemory.has(orderId)) {
      return res.status(409).json({ success: false, error: "이미 처리 완료된 결제 주문입니다." });
    }

    const accessToken = await getPayPalAccessToken();
    const capRes = await fetch(`${getPayPalApiBase()}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(15000),
    });

    const capData = await capRes.json();
    if (!capRes.ok || capData?.status !== "COMPLETED") {
      return res.status(400).json({
        success: false,
        error: "PayPal 결제가 완료(COMPLETED) 상태가 아닙니다.",
      });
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
      return res.status(400).json({
        success: false,
        error: "결제 금액 또는 통화가 서버 플랜 정보와 일치하지 않습니다.",
      });
    }

    let totalCredits = plan.credits;
    try {
      const db = admin.firestore();
      const orderRef = db.collection("paypal_orders").doc(orderId);
      await db.runTransaction(async (tx) => {
        const existing = await tx.get(orderRef);
        if (existing.exists) {
          throw new Error("DUPLICATE_ORDER");
        }
        tx.set(orderRef, {
          orderId,
          planId: plan.id,
          amount: plan.amount,
          currency: plan.currency,
          credits: plan.credits,
          userId: userId || "guest",
          verifiedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        if (userId) {
          const userRef = db.collection("users").doc(userId);
          const userDoc = await tx.get(userRef);
          const prevCredits = Number(userDoc.data()?.credits || 0);
          totalCredits = prevCredits + plan.credits;
          tx.set(
            userRef,
            {
              plan: plan.id,
              credits: totalCredits,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }
      });
    } catch (dbErr) {
      if (dbErr && dbErr.message === "DUPLICATE_ORDER") {
        return res.status(409).json({ success: false, error: "이미 크레딧이 지급된 주문입니다." });
      }
      console.warn("[Firestore Ledger Warning]:", dbErr?.message || dbErr);
    }

    processedOrderIdsMemory.add(orderId);

    return res.json({
      success: true,
      orderId,
      planId: plan.id,
      addedCredits: plan.credits,
      totalCredits,
    });
  } catch (err) {
    console.error("[PayPal Capture Order Error]:", err.message || err);
    return res.status(500).json({
      success: false,
      error: err.message || "결제 검증 중 오류가 발생했습니다.",
    });
  }
});

// Cloud Functions Configuration: 540 Seconds Max Timeout & 1GB Memory
exports.api = functions.runWith({ timeoutSeconds: 540, memory: "1GB" }).https.onRequest(app);
