# AGENTS.md — TripShot.world & ProShot Local AI Architecture Guide

## 1. 프로젝트 개요 및 폴더 구조 (Monorepo & Hybrid Layout)

- **로컬 개발 앱 (`c:\Users\owner\Downloads\proshot\proshot`)**:
  - `app/api/generate/route.ts` & `app/api/health/route.ts`: Next.js (App Router) 서버 라우트 — 브라우저에서 ComfyUI를 직접 호출하지 않고 항상 서버 브릿지를 거칩니다.
  - `app/lib/comfyui.ts`: Apple M5 Ultra 96GB ComfyUI 연동, 한글 프롬프트 영문 변환 + 랜드마크 보강(`translatePromptWithOllama`), 워크플로우 빌더(`buildFluxPulidWorkflow`, `buildFluxKontextWorkflow`).
  - `app/lib/styles.ts`: 4단계 실사 프롬프트 공식(피사체 정면 응시 + 70% 배경 스케일 + 24mm f/16 광학 조명 + 피부 모공/필름 마감).
  - `workflows/`: 검증된 ComfyUI API 포맷 JSON 템플릿 (`tripshot_faceid_relight.json`) 및 노드 매핑 (`node_map.example.json`).
  - `scripts/check_local_stack.py`: M5 Ultra MPS 연결, 메모리 여유량, 노드 매핑 무결성 및 Dry-run 테스트 스크립트.
- **프로덕션 배포 앱 (`c:\Users\owner\tripshot` -> `https://tripshot.world/`)**:
  - `functions/index.js`: Firebase Cloud Functions (`Node.js 22`, `timeoutSeconds: 540`) — 상시 가동되는 Cloudflare Tunnel을 통해 M5 Ultra 96GB 로컬 ComfyUI 엔진으로 작업을 전달합니다.

---

## 2. 로컬 하드웨어 제약 사항 (Apple Silicon M5 Ultra 96GB Mac Studio)

- **ComfyUI 실행 환경**:
  - 내부 IP: `http://100.95.38.53:8188` (Tailscale) / `http://192.168.1.14:8188` (LAN)
  - 외부 Cloudflare Tunnel (LaunchAgent 상시 가동): `https://starter-tax-continent-ronald.trycloudflare.com`
  - 백엔드: PyTorch MPS (`comfyui` 0.44.0)
- **통합 메모리(Unified Memory) 예산 관리 규칙**:
  - macOS 기본 그래픽 메모리 할당 한도는 96GB 중 약 **77~83GB**입니다.
  - `FLUX.1-dev (Q8_0)` + `T5-XXL (FP16)` + `PuLID-Flux` + `ReActor (inswapper_128 + CodeFormer)` 파이프라인이 로드된 상태에서 **30B 이상 대형 로컬 LLM(`jarvis-custom`, `gemma4:31b`, `qwen3:30b`)을 동시에 메모리에 상주시키지 마십시오.**
  - 한글 커스텀 프롬프트 번역은 내장 랜드마크 사전 + 무부하 고속 번역 API(1초 미만, GPU 메모리 0MB 사용)를 1순위로 사용하고, Ollama 폴백 시에는 경량 모델(`0.8B~3B`)만 호출합니다.
  - 메모리 압박 발생 시 ComfyUI 실행 플래그: `--lowvram --cpu-vae --cache-none`

---

## 3. 얼굴 정체성 고정(Identity Lock) + 자연스러운 리라이팅(Relighting) 핵심 규칙

1. **광각 전신 비율 및 정면 응시 보장 (`start_at: 0.08`)**:
   - 흰 배경 증명사진이나 얼굴 클로즈업 셀카를 넣더라도 큰 얼굴 비율이나 원본 옷이 복사되지 않도록, 초기 8% 스텝(`start_at: 0.08`) 동안 `24mm f/16` 전신 구도(인물 30~35%, 배경 65~70%)를 먼저 잡습니다.
   - 인물이 뒤돌아서지 않도록 모든 여행·커스텀 프롬프트에 `facing the camera directly and looking straight into the camera lens with a clear front-facing view of the face (never turned away)`를 명시합니다.
2. **후반 스텝 리라이팅 구간 (`end_at: 0.78`)**:
   - `ApplyPulidFlux`의 `end_at`을 `1.0`이 아닌 **`0.78`**(증명/스튜디오는 `0.92`)로 설정합니다.
   - 후반 22% 스텝에서 어댑터 제약을 풀어주어야 여행지의 자연광(Golden Hour / 5500K 태양광), 림 라이트(Rim Light), 색온도가 얼굴 피부에 자연스럽게 스며들어 '오려 붙인 느낌'이 사라집니다.
3. **2차 정밀 얼굴 복원 및 피부 모공 마감 (`ReActor` + `CodeFormer` + `ImageBlend 0.76` + `ImageSharpen 0.22`)**:
   - 전신 사진에서 작아진 얼굴 이목구비를 `inswapper_128.onnx` + `codeformer.pth`로 1:1 복원한 뒤, `ImageBlend(0.76)`로 리라이팅된 야외 조명과 블렌딩하고, `ImageSharpen(radius: 1, sigma: 0.65, alpha: 0.22)`으로 실제 피부 모공과 속눈썹 디테일을 살립니다.

---

## 4. API 계약 및 보안 규칙

- 브라우저 클라이언트에서 ComfyUI 내부 IP나 스택 트레이스, 로컬 파일 경로, API 키가 노출되지 않도록 모든 에러 메시지는 친절한 **한국어**로 변환하여 반환합니다.
