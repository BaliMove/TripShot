# Project Specific Rules & Guidelines

## 1. Global Multi-Language Auto-Detection & Zero-Korean Architecture
- **Automatic Language & Device Detection**: Always detect the user's device (Mobile/Desktop) and system language (`navigator.language`) automatically (`ko`, `en`, `ja`, `zh`, `id`) with 100% natural English fallback for international users.
- **No Manual Language Selector**: Never display a manual language selector dropdown or button in the UI. All translations must switch seamlessly and automatically based on user environment.
- **Automated i18n Synchronization on All Future Updates**:
  - **No Hardcoded Korean in UI Components**: Every new UI component, modal, banner, button, toast, or text modification MUST use `t.<token>` from `app/lib/i18n.ts` or the `useI18n()` hook.
  - **Adding New Text Tokens**: When introducing new features or text, add the new token to all 5 language dictionaries (`ko`, `en`, `ja`, `zh`, `id`) in `app/lib/i18n.ts` under the strict `Translation` interface.
  - **Adding New Landmark Styles**: When adding new styles to `app/lib/styles.ts`, always add the corresponding localized title & description into `STYLE_TRANSLATIONS` in `app/lib/i18n.ts`.
  - **Safe Dynamic Fallback**: `getTranslatedStyleInfo` guarantees that even if a new style is added without explicit translation entries, international users will automatically see clean English Title Case labels rather than raw Korean strings.

## 2. Responsive UI/UX & Mobile Readability Rules
- **Automatic Continuous UI/UX Optimization on All Future Updates**:
  - **Zero Manual Overhead**: The project includes `AutoResponsiveGuardian.tsx` mounted in `app/layout.tsx`. It automatically monitors all dynamic DOM updates, components, and screen resize events to guarantee optimal layout, text wrapping, touch targets, and scrolling.
  - **Mobile-First Touch Architecture**:
    - Every interactive button, chip, and link MUST have an effective touch target area of minimum 40px–44px (`min-h-[40px]`).
    - Horizontal lists (category chips, style previews) MUST use `overflow-x-auto no-scrollbar touch-pan-x` so mobile users can swipe horizontally without ugly scrollbars.
    - All containers must respect mobile bottom floating bars with safe area padding (`pb-20 sm:pb-8`).
  - **Mobile Text Legibility & CJK Word Wrapping**:
    - Always apply `keep-all` and `break-keep` CSS styles for CJK and multi-language readability to avoid awkward word breaks.
    - Ensure clear line heights (`leading-relaxed`), optimal font sizes (minimum 12px for body, clear headings).
  - **Modal Windows & Lightbox**:
    - Modal windows must lock body scrolling (`document.body.style.overflow = "hidden"`) and stay centered in the mobile viewport (`max-h-[92vh] overflow-y-auto`) without dark empty gaps.

## 3. High-Speed & Token-Saving Optimization Rules (속도 2배 & 토큰 50% 절감)
- **Token-Efficient Answers**: Keep agent natural language responses highly concise, clear, and direct to the point. Avoid verbose re-summaries of code or documents to minimize token consumption.
- **Precision Code Edits**: Use targeted block edits instead of rewriting entire long files, keeping token payload small and execution ultra-fast.
- **Single-Pass Tool Execution**: Minimize redundant tool calls and batch required file checks, accelerating turn-around time by 2x.

## 4. Localhost-First Ultra-Fast Development & Explicit Deploy Rule
- **Instant Localhost Iteration (0.1s Hot Reload)**: All code modifications, bug fixes, UI styling, and prompt engine improvements MUST be applied directly to `localhost:3001` files (`app/`, `app/api/generate/route.ts`, etc.) first. Do NOT run `firebase deploy` during regular intermediate edits.
- **Explicit Deployment Trigger**: Only execute `npm run build` and `npx firebase-tools deploy` when the user explicitly requests deployment (e.g., "도메인에 반영해 줘", "배포해 줘", "실서버에 올려줘"). This saves enormous time and makes development lightning-fast.

## 5. Zero-Divergence Unified Architecture (관리자 모드 100% 실시간 자동 동기화 원칙)
- **Single Source of Truth (단일 마스터 뷰 원칙)**:
  - 관리자 모드(`isAdmin === true`)는 일반 사용자 화면과 절대 별도의 분기 뷰(Forked/Duplicated View)를 만들지 않는다.
  - 모든 최신 UI 컴포넌트(고화질 화보 뷰, 풀스크린 확대 뷰어, 1초 공유, 비포/애프터 비교 슬라이더, 반응형 레이아웃 등)는 항상 **단일 마스터 뷰**를 공유하므로, 향후 어떤 기능이 업데이트되어도 **관리자 화면에 0초 즉시 자동으로 100% 동기화**된다.
- **Non-Invasive Admin Toolbar (비침습적 관리자 툴바)**:
  - 관리자 전용 제어 기능(무제한 무료 생성 테스트 권한, Option A/B 엔진 스위치, 듀얼 벤치마크 비교 토글, AI 마법 수정 모델 선택 등)은 메인 뷰 상단에 부드럽게 얹어지는 **모듈형 툴바** 형태로만 동작해야 하며, 기존 소비자 UI를 가리거나 대체하지 않는다.
- **Mobile 5-Tap Secret Gesture Guarantee**:
  - 모바일 웹 및 인앱 브라우저에서 URL 파라미터 조작 없이도 언제든 관리자 모드로 전환할 수 있도록 상단 동기화 바의 5-Tap 시크릿 제스처(`handleSecretAdminTap`)와 토큰 인증을 항시 유지한다.




