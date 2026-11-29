# ComfyUI Local AI Workflow & Model Checklist (Apple M5 Ultra 96GB)

## 1. 실행 환경
- **하드웨어**: Apple Mac Studio M5 Ultra (96GB Unified Memory)
- **백엔드**: PyTorch MPS (`ComfyUI v0.44.0`)
- **경로**: `/Volumes/JARVIS/ComfyUI/models/`

## 2. 필수 모델 체크리스트
| 구분 | 파일명 | 설치 경로 | 역할 |
|---|---|---|---|
| Base UNET | `flux1-dev-Q8_0.gguf` | `models/unet/` | 메인 실사 및 광각 여행 풍경 생성 |
| Edit UNET | `flux1-kontext-dev-Q8_0.gguf` | `models/unet/` | 2장 합성(커스텀 배경) 및 부분 수정 |
| Text Encoders | `t5xxl_fp16.safetensors`, `clip_l.safetensors` | `models/clip/` | 4단계 실사 프롬프트 인코딩 |
| VAE | `ae.safetensors` | `models/vae/` | 고해상도 색감 및 피부 톤 디코딩 |
| Identity Lock | `pulid_flux_v0.9.1.safetensors` | `models/pulid/` | 512차원 얼굴 정체성 고정 (`start_at: 0.08`, `end_at: 0.78`) |
| Face Analysis | `antelopev2` (5 ONNX models) | `models/insightface/models/antelopev2/` | 정면/준정면 얼굴 랜드마크 및 특징 추출 |
| 1:1 Face Restore | `inswapper_128.onnx` + `codeformer.pth` | `models/insightface/` & `models/facerestore_models/` | 원거리 전신 샷에서 1:1 이목구비 정밀 복원 |
| Speed LoRA | `flux_turbo_alpha.safetensors` | `models/loras/` | 12스텝 고속 샘플링 가속 |
| Realism LoRA | `flux_realism_lora.safetensors` | `models/loras/` | 클로즈업 스튜디오/컨셉 포트레이트 피부 질감 보강 |
| 4K Upscaler | `RealESRGAN_x4plus.pth` | `models/upscale_models/` | 인화용 초고해상도 업스케일 |

## 3. 핵심 튜닝 파라미터 (`tripshot_faceid_relight.json`)
- **`ApplyPulidFlux` (Node `9`)**:
  - `weight: 0.95`
  - `start_at: 0.08`: 첫 1스텝 동안 원본 셀카의 클로즈업 머리 크기나 흰 배경 증명사진 구도를 완전히 배제하고 `24mm f/16` 광각 8등신 전신 비율(화면의 30~35%)을 먼저 설계합니다.
  - `end_at: 0.78`: 마지막 22% 스텝에서 제약을 해제하여 여행지 배경의 태양광(Relighting)과 그림자가 얼굴에 자연스럽게 스며들게 합니다.
- **`ImageBlend` (Node `18`) + `ImageSharpen` (Node `19`)**:
  - `ReActorFaceSwap` 결과를 `0.76` 비율로 원본 리라이팅 조명과 합성한 뒤, `ImageSharpen(radius: 1, sigma: 0.65, alpha: 0.22)`으로 모공과 눈동자 선명도를 복원합니다.
