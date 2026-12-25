# CdpBridge 아키텍처 & 실행 흐름

[English](ARCHITECTURE.md) | [한국어](ARCHITECTURE.ko.md)

> 기준 버전: **Extension `v0.4.0`** / **Rust Bridge `v0.4.0`** (Rust Edition 2024 · Linux / macOS / Windows)

`cdpbridge`는 외부 Node.js 서버나 이중 WebSocket 릴레이 없이 **Rust 단일 바이너리 브리지**와 **Chrome MV3 확장**을 1-Hop으로 직접 연결하는 하이브리드 브라우저 제어 시스템입니다. 탭 생성·제어 시점에 **즉시 CDP + `Emulation.setFocusEmulationEnabled(true)` + `autoDiscardable: false`**를 적용해 접힌 백그라운드 탭을 동결 없이 가동하면서, 읽기·탐색·일반 폼은 사전 주입 **`dom-engine`**으로, 입력·업로드·스크린샷·진단(`network_body`)·에뮬레이션(`cdpbridge_emulate`)은 **Thin-CDP**로, 다중 스텝 조작은 **영속 샌드박스 REPL**로 실행합니다.

---

## 1. 전체 프로세스 & 모듈 구조

```mermaid
flowchart TB
  CLIENT["MCP Client (AI Agent / CLI)"]

  subgraph RUST["Rust 단일 바이너리 (cdpbridge, Edition 2024 · Linux/macOS/Windows)"]
    MCP["mcp_server.rs\n(JSON-RPC stdio · 2.5s 호스트 캐시 · 파일 경로 선검증)"]
    REG["registry.rs + ipc.rs\n(Unix Socket / Windows Named Pipe 병렬 스캔 · browserId 라우팅)"]
    NH1["native_host.rs #1\n(Chrome 인스턴스 A)"]
    NH2["native_host.rs #2\n(Brave / 타 프로필 B)"]
    MCP --> REG
    REG -->|"Local IPC #1"| NH1
    REG -.->|"Local IPC #2 (병렬)"| NH2
  end

  subgraph SW["Chrome MV3 Service Worker (extension/background/)"]
    NC["NativeClient\n(청크 재조립 · 요청별 AbortController)"]
    TOOLS["tools.js (19개 핸들러)\n+ domain-guard.js (민감 도메인 차단) + OperationRunner"]
    DOMB["DomBridge + FuzzyFind\n(사전주입 DOM RPC · 다이얼로그/동결 즉시 감지)"]
    CDP["CdpManager + cdp/*\n(즉시 라이브 부착 · 포커스/비폐기 · 에뮬레이션 · 180s 유휴 분리)"]
    WAIT["WaitEngine\n(250ms 네비 판별 · MutationObserver · 해시 SPA)"]
    UX["TabGroupManager / OverlayClient / ForeignFrameGuard\n(작업 그룹 · 무-PING 오버레이 · 타 확장 iframe 차단)"]
    KB["KernelBridge\n(Offscreen 포트 · execController · kernel:abort)"]

    NC --> TOOLS
    TOOLS --> DOMB
    TOOLS --> CDP
    TOOLS --> WAIT
    TOOLS --> UX
    TOOLS --> KB
  end

  subgraph KERNEL["Offscreen & MV3 Sandbox"]
    OFF["offscreen.js\n(세션 풀 · deadlineAt 큐 · OffscreenCanvas 압축)"]
    WK["sandbox-worker.js\n(영속 Blob Worker · state · tab/browser SDK)"]
    OFF <-->|"MessageChannel"| WK
  end

  subgraph PAGE["타깃 웹페이지 (Tab / Frames)"]
    CS_DOM["dom-engine / a11y / selectors / shared\n(document_start · WeakRef ref_N · Shadow DOM)"]
    CS_UX["visual-overlay + extension-frame-blocker\n(제어 탭 온디맨드 주입 · 폐쇄 Shadow DOM)"]
    BLINK["Blink / V8 Engine\n(CDP 1.3 Target)"]
  end

  CLIENT <-->|"MCP JSON-RPC 2.0 (stdio)"| MCP
  NH1 <-->|"Native Messaging\n(4B LE · >700KB 자동 청킹)"| NC
  KB <-->|"chrome.runtime.Port"| OFF
  WK -.->|"내부 도구 RPC"| KB
  DOMB <-->|"executeScript (Zero-CDP)"| CS_DOM
  UX <-->|"sendMessage(frameId:0) / executeScript"| CS_UX
  CDP <-->|"chrome.debugger (CDP 1.3)"| BLINK
```

### 계층별 역할 요약

| 계층 | 주요 모듈 | 통신 채널 | 핵심 책임 |
| --- | --- | --- | --- |
| **① MCP 클라이언트** | AI 에이전트 / CLI | Line-delimited JSON-RPC 2.0 (`stdio`) | 19개 도구 호출, `browser` 병렬 라우팅, `notifications/cancelled` 요청 취소 |
| **② Rust 단일 브리지** | `mcp_server.rs`, `registry.rs`, `ipc.rs`, `native_host.rs`, `protocol.rs`, `tools.rs`, `install.rs` | `stdio` ↔ Unix Socket (Linux/macOS) / Owner-ACL Named Pipe (Windows) ↔ Native Messaging (`4B LE`) | 크로스 플랫폼 IPC·부모 브라우저 감지(`/proc` / `libproc` / `Toolhelp32`)·설치기(JSON + Windows HKCU Registry), 호스트 탐색(2.5s TTL 캐시), >700KB 자동 청킹, 로컬 파일 선검증, 클라이언트 끊김·타임아웃 시 `cancel` 전파 |
| **③ MV3 Service Worker** | `service-worker.js`, `native-client.js`, `tools.js`, `shared/domain-guard.js`, `operation-runner.js`, `dom-bridge.js`, `cdp-manager.js`, `wait-engine.js`, `tab-group-manager.js`, `overlay-client.js`, `foreign-frame-guard.js`, `kernel-bridge.js` | Chrome Extension APIs, `chrome.debugger` (CDP 1.3), `chrome.runtime.Port` | 19개 도구 라우팅, 사용자 정의 민감 도메인 차단(리다이렉트 즉시 detach), 요청별 `AbortController` 취소 전파, 접힌 그룹 즉시 라이브 부착(`ensureTabLive` + `autoDiscardable: false`), 상시 콘솔/네트워크/다이얼로그 모니터링, `cdpbridge_emulate` 및 180초 유휴 자동 분리 |
| **④ Offscreen & Sandbox** | `offscreen.js`, `sandbox-host.js`, `sandbox-worker.js`, `popup.js` | `chrome.runtime.Port` ↔ `MessageChannel` ↔ Blob Web Worker | `scopeId`별 영속 REPL 실행(`state` 유지), `deadlineAt` 만료 큐 폐기, `OffscreenCanvas` 적응형 스크린샷 리사이즈 |
| **⑤ 타깃 웹페이지** | `dom-{shared,a11y,selectors,engine}.js`, `visual-overlay.js`, `extension-frame-blocker.js` | `document_start` (`all_frames`) / 제어 탭 온디맨드 주입 | Zero-CDP AX/DOM 트리·`diff`·React/Vue 폼·파일 입력 준비, 폐쇄 Shadow DOM 오버레이, 타 확장 iframe 선제 차단 |

---

## 2. 도구 유형별 실행 흐름

도구 성격에 따라 **고속 DOM**, **Thin-CDP**, **로컬 파일 업로드** 3개 경로로 분기해 불필요한 `chrome.debugger` 작업과 왕복 지연을 최소화합니다.

```mermaid
flowchart LR
  REQ["MCP 도구 호출"] --> PRE{"cdpbridge_file_upload?"}
  PRE -->|"예"| F1["mcp_server 로컬 선검증\n(~/ 정규화 · canonicalize · File::open)"] --> CACHE
  PRE -->|"아니오"| CACHE{"호스트 캐시\n(2.5s TTL · generation 가드)"}

  CACHE -->|"히트 (즉시 1회 연결)"| NH["native_host → SW"]
  CACHE -->|"미스 / stale connect 실패"| PROBE["__bridge_status\n병렬 프로브 후 갱신"] --> NH

  NH --> OR["OperationRunner\n(탭 그룹 busy ∥ 무-PING 오버레이 병렬)"]

  OR -->|"읽기·탐색·일반 폼\n(read_page / find / form_input / get_text / wait)"| Z1["ensureTabLive(동결 해동·DevTools 시 폴백)\n→ DomBridge → dom-engine (다이얼로그 즉시 감지)"]

  OR -->|"클릭·키·스크린샷·에뮬레이션\n(click / key / type / hover / screenshot / emulate)"| C1["ensureTabLive(웜 탭 0ms) → dom-selectors 좌표 해석"]
  C1 --> C2["CdpManager CDP 실행\n(포커스 에뮬·자동 음소거·비폐기·에뮬레이션)"]
  C2 --> C3["CDP 입력 / 캡처 / 진단 실행\n→ WaitEngine 250ms 판별"]

  OR -->|"로컬 파일 업로드\n(cdpbridge_file_upload / tab.uploadFiles)"| F2["미검증/샌드박스 REPL 경로면\nnative_host validate_upload_paths 선검증"]
  F2 --> F3["dom-engine prepareFileInput\n(숨김 input·자체 ShadowRoot·label 언래핑)"]
  F3 --> F4["CDP DOM.setFileInputFiles\n(동일 출처 iframe #hash 후보 순회)\n→ finally 마커·objectId 정리"]
```

### 경로별 최적화 포인트

1. **고속 DOM 경로 (`cdpbridge_read_page`, `cdpbridge_find`, `cdpbridge_form_input`, `cdpbridge_get_text`, `cdpbridge_wait`)**
   - 작업 진입 시 `ensureTabLiveBestEffort`로 `chrome.debugger` + `Emulation.setFocusEmulationEnabled(true)` + `autoDiscardable: false`를 확보해 접힌 그룹이나 이미 동결된 탭을 즉시 해동(`Visibility::VISIBLE`)한 뒤, `document_start`로 모든 프레임에 사전 주입된 `__cdpbridgeDomEngine`을 `chrome.scripting.executeScript`로 호출합니다. 웜 탭에서는 0ms 패스트패스로 넘어가며, DevTools가 이미 붙어 있거나 Chrome Web Store인 경우 자동으로 Zero-CDP로 폴백합니다.
   - `DomBridge`와 `WaitEngine`은 공용 `dialogGuard`로 열린 JS `alert`/`confirm`/`prompt` 다이얼로그를 실행 전·실행 중 즉시 감지해 20초 행 없이 차단하고, `cdpbridge_read_page`는 열린 다이얼로그 정보를 가상 요약으로 바로 반환합니다.
   - `interactive` 필터에서 비인터랙티브 노드의 `getBoundingClientRect`를 생략하고, `collectFindNodes`는 빈 비인터랙티브 레이아웃 요소의 강제 레이아웃(`checkVisibility`/`getBoundingClientRect`)과 숨김(`display: none`·`aria-hidden="true"`) 서브트리를 가지치기합니다. 숨김 리프 요소와 `<foreignObject>`가 없는 `<svg>`는 `queryAllDeep`을 O(1)로 건너뛰면서, 숨김 래퍼 안 `<input type="file">`(자체 ShadowRoot 포함)만 보존하고 `innerText`·패스별 `label[for]` 맵(`buildLabelForMap`)·컨테이너 문맥 `WeakMap`(`containerContext`)을 캐싱해 공유합니다.
   - 일반 CSS 셀렉터(`resolveTarget`·`extractText`·`queryWait`)는 공용 `matchSelectorPreferVisible` 헬퍼로 Light DOM 가시 매치 시 전수 Shadow DOM 스캔을 생략하고, `cdpbridge_read_page(diff=true)`는 자식 iframe에도 `diff: true`를 전파하고 변경 없는 `[No changes...]` 청크를 생략합니다.

2. **Thin-CDP·진단·에뮬레이션 경로 (`cdpbridge_tabs(create)`, `cdpbridge_click`, `cdpbridge_type`, `cdpbridge_key`, `cdpbridge_hover`, `cdpbridge_scroll`, `cdpbridge_navigate`, `cdpbridge_screenshot`, `cdpbridge_page_eval`, `cdpbridge_diagnostics`, `cdpbridge_emulate`, `cdpbridge_cdp`)**
   - `cdpbridge_tabs(action="create")`는 일반 웹 URL을 열 때 먼저 `about:blank`를 생성해 즉시 `ensureTabLive`(`Emulation.setFocusEmulationEnabled(true)` → 도메인 enable → `autoDiscardable: false` + 백그라운드 임시 음소거)를 적용한 뒤 대상 URL로 이동하고 그룹을 접습니다(`collapsed: true` 기본값). 이로써 첫 바이트부터 콘솔·네트워크·초기 JS 다이얼로그·타 확장 iframe 가드가 빠짐없이 동작하고 SPA 하이드레이션·rAF·`MutationObserver`가 전면 탭 속도로 실행됩니다.
   - `cdpbridge_diagnostics`는 `console`·`network`·`dialog_status` 호출 시 자동으로 CDP를 부착해 모니터링을 시작하고, `action="network_body"`(`Network.getResponseBody`)로 실제 XHR/fetch 응답 본문 조회를 지원합니다.
   - `cdpbridge_emulate`는 탭별 뷰포트/모바일(`Emulation.setDeviceMetricsOverride`), 다크/라이트·`reducedMotion`·미디어(`setEmulatedMedia`), 위치·타임존·로케일·User-Agent, 오프라인/네트워크 프리셋(`slow-3g`/`fast-3g`/`4g`), URL 차단(`setBlockedURLs`), 추가 HTTP 헤더(`setExtraHTTPHeaders`) 및 `reset: true` 일괄 초기화를 제공합니다.
   - 요소 좌표 해석은 사전 주입 `dom-selectors`로 끝낸 뒤 실제 입력·캡처만 CDP 1.3으로 전송합니다. 자식 iframe은 지정한 `frameId`에서 `window.frameElement`로 실제 위치를 구합니다. 다른 출처라서 접근할 수 없으면 대상의 최종 URL이 형제 프레임과 겹치지 않고 그 URL과 일치하는 `iframe.src`가 하나뿐일 때만 좌표를 변환하며, 중복되거나 일치하지 않으면 입력을 중단합니다.
   - `CdpManager.ensureTabLive`/`attach`는 이미 부착·초기화·에뮬레이션된 웜(warm) 탭에서 `chrome.debugger.getTargets()`와 중복 설정 호출을 생략하고(무음 분리 시 `#clearLocalAttachState`가 관련 상태를 일괄 정리), `ForeignFrameGuard.ensureForTab`은 `active: true`가 확정된 탭을 `guardedTabs`에 캐싱하며, `cdpbridge_screenshot`은 `deferOverlay: true`로 오버레이 표시→즉시 숨김 핑퐁을 제거합니다.
   - `OperationRunner.withTabVisuals`는 진입 시 기존 사용자 탭은 새 그룹으로 묶지 않고 관리 중인 그룹에만 `tabGroupManager.beginBusy`(탭/그룹 힌트 공유)를 적용하며, `overlayClient.setState`와 `Promise.all`로 병렬 실행하면서 셋업 단계도 `stopPromise`와 race해 취소 시 즉시 빠져나옵니다. `OverlayClient`는 공용 `#sendWithLazyInject`로 `CDPBRIDGE_OVERLAY_PING` 없이 본 메시지를 `frameId: 0`으로 직접 전송(미주입 시에만 주입)하고, 활성화 진행 중 취소·`hideAll()` 시에도 보상 `active: false`를 보내 고아 오버레이를 막습니다.
   - 클릭 시 `visual-overlay.js`의 `moveCursorTo`가 플로팅 필 회피(`dodgePillIfNeeded`)까지 한 메시지로 처리하고, `offscreen.js`의 `resizeImage`는 동일 해상도 캔버스 재사용과 `Blob.size` 사전 체크로 불필요한 Base64 인코딩을 건너뜁니다.

3. **로컬 파일 업로드 경로 (`cdpbridge_file_upload` / `tab.uploadFiles`)**
   - MCP 직통 `cdpbridge_file_upload`는 소켓 전송 전에 `mcp_server.rs`가, `cdpbridge_js_eval` 내 `tab.uploadFiles`/`browser.fileUpload`는 `native_host.rs`의 `validate_upload_paths` RPC가 모두 `tokio::task::spawn_blocking` 위에서 공용 `protocol::validate_local_upload_files`로 `~/` 확장(`~//...` 루트 탈출 방어) → `canonicalize` → 일반 파일 확인 → `File::open` 실제 읽기 권한 검증까지 동일하게 비블로킹 수행합니다.
   - `dom-engine.js`의 `prepareFileInput`이 가시성 제약 없이 숨김 `<input type="file">`, `<label>`, 단일 파일 입력 래퍼(자체 ShadowRoot 포함, enabled 우선)를 찾아 `multiple`을 검사하고 임시 마커(`data-cdpbridge-file-upload`)를 붙입니다.
   - `tools.js`가 메인 프레임 또는 동일 출처 자식 iframe(`f<frameId>_ref_N`, `url` + `urlFragment`·동일 URL 후보 순회)에서 `Runtime.evaluate`(닫힌 Shadow DOM은 `DOM.performSearch` 폴백) → `DOM.describeNode` → `DOM.setFileInputFiles`로 OS 파일 대화상자 없이 첨부하고, `finally`에서는 `attachedTabs.has(tabId)`일 때만 `sendOnce(1500ms)`와 `clearFileInputMarker(2000ms)`로 재부착 없이 안전하게 정리합니다.

---

## 3. 샌드박스 REPL 1턴 배치 실행 & 엔드-투-엔드 취소 전파

```mermaid
sequenceDiagram
  autonumber
  participant Agent as MCP Client
  participant Bridge as Rust Bridge (mcp_server + native_host)
  participant SW as Service Worker (NativeClient + KernelBridge)
  participant Kernel as Offscreen + Sandbox REPL Worker
  participant Tab as Target Tab (DOM / CDP)

  Note over Agent,Tab: A. cdpbridge_js_eval 1턴 다중 조작 배치
  Agent->>Bridge: cdpbridge_js_eval(scopeId, code, timeoutMs)
  Bridge->>SW: Native Messaging 요청 전달
  SW->>SW: KernelBridge 자식 execController 생성 & deadlineAt 계산
  SW->>Kernel: kernel:exec(reqId, code, deadlineAt)
  loop 1턴 안에서 N회 반복 (LLM 왕복 없음)
    Kernel->>SW: kernel:rpc(execReqId, tab.click / readPage / uploadFiles)
    SW->>Tab: 고속 DOM 또는 Thin-CDP 실행 (execController.signal 전달)
    Tab-->>SW: 실행 결과
    SW-->>Kernel: kernel:rpc-result
  end
  Kernel-->>SW: kernel:exec-done(result, logs, images)
  SW->>SW: execController.abort()로 미완료 floating 자식 RPC 일괄 정리
  SW-->>Bridge: 응답 (필요 시 >700KB 자동 청킹)
  Bridge-->>Agent: 텍스트 + 이미지 블록 1회 반환

  Note over Agent,Tab: B. 요청 취소 / 클라이언트 끊김 / 브라우저 중지 전파
  Agent-xBridge: notifications/cancelled (또는 소켓 EOF / 타임아웃)
  Bridge->>SW: { type: "cancel", id, reason }
  SW->>SW: NativeClient AbortController.abort() → 늦은 응답 억제
  SW->>Kernel: kernel:abort(reqId, scopeId)
  Note right of Kernel: 초기화 대기 중이면 즉시 reject\n큐 대기 중이면 세션 유지 채 드롭\n실행 중이면 워커 iframe 즉시 폐기
  SW->>Tab: 진행 중 WaitEngine / Screencast / 자식 RPC 즉시 중단
```

- **탈출 타이머 & 미완료 RPC 차단**: `sandbox-worker.js`는 실행(`reqId`)별 `setTimeout`/`setInterval`과 `sleep`을 추적해 `finally`에서 미정리 타이머와 미완료 floating `pendingRpc`를 일괄 해제·거절하고 `ownerReqId !== activeExecReqId` 콜백을 무시하며, `KernelBridge`도 활성 `execReqId`가 없는 RPC를 거부해 이전 스크립트가 남겨둔 타이머나 프라미스가 후속 실행을 오염·행시키지 못하게 막습니다.
- **부모 종료 및 클라이언트 크래시 취소 전파**: `mcp_server.rs`는 `AsyncFd`로 stdout 파이프 피어 종료까지 즉시 감지해 진행 중 태스크를 abort하고 `native_host.rs` → Chrome으로 `{ type: "cancel" }`을 전파합니다. `OperationRunner`는 브라우저 중지(`stoppedByBrowser`)와 외부 취소(`abortedBySignal`)를 분리하고 셋업 대기까지 `stopPromise`와 race해 작업이 끝나거나 외부 취소되면 오버레이를 `"CdpBridge 대기 중"`으로 남기지 않고 즉시 숨기며(중첩 작업은 이전 라벨 복귀), `cdpbridge_js_eval` 종료 시 `execController.abort()`로 미완료 자식 RPC를 일괄 정리합니다. `cdpbridge_js_eval`에서 `tabId`를 생략하면 기존 활성 탭에 오버레이·가드를 미리 띄우지 않고, 자식 도구가 `bindTab`으로 실제 대상 탭을 확정하는 즉시 스코프에 기록해 첫 RPC가 끝나기 전에도 해당 탭에서 전체 배치를 중지할 수 있습니다.
- **사용자 브라우저 중지(`CDPBRIDGE_USER_STOP` / `canceled_by_user`)**: 오버레이 '중지' 버튼이나 Chrome 디버거 배너 취소가 들어오면 `service-worker.js`가 `OperationRunner.beginStop`∼`endStop` 보호 창 안에서 `cdp.detach`(내부 가드 해제·오버레이 숨김 병렬)·`TabGroupManager.resetBusy`·`KernelBridge.resetForTab`(동기 `execController` abort 포함)을 `Promise.all`로 병렬 실행해 진행 중 작업과 비동기 리셋 중 디버거 재부착을 즉시 막습니다.

---

## 4. 멀티 브라우저 라우팅 & 2.5초 호스트 캐시

```mermaid
flowchart LR
  subgraph INSTANCES["실행 중인 브라우저 인스턴스"]
    B1["Google Chrome\nchrome-3756-4119.sock"]
    B2["Brave Browser\nbrave-8120-9b20.sock"]
    B3["Chrome 프로필 2\nchrome-9012-7c4a.sock"]
  end

  DIR["로컬 IPC 디렉터리\n(XDG_RUNTIME_DIR / /tmp/cdpbridge-<uid> / LOCALAPPDATA)"]
  B1 --- DIR
  B2 --- DIR
  B3 --- DIR

  DIR -->|"cdpbridge_tabs(browsers/list)\n또는 캐시 미스 시 JoinSet 병렬 프로브"| REG["registry.rs\n(peer UID / DACL 검증 · stale 정리 · dedup)"]
  REG -->|"started_at + generation 일치 시 저장"| HC["HOST_CACHE\n(DiscoveryTarget별 2.5s TTL)"]

  CALL["일반 도구 호출"] --> HC
  HC -->|"캐시 히트"| CONN{"connect_bridge_stream_once\n(1회 즉시 연결)"}
  CONN -->|"성공"| RPC["도구 RPC 전송\n(transport 실패 시 캐시 무효화)"]
  CONN -->|"실패 (종료/재시작)"| INV["invalidate_host_cache\n(generation++) → 1회 fresh 재탐색"] --> REG
```

- **인스턴스 격리**: 각 브라우저/프로필의 `native_host`가 독립 엔드포인트(Linux/macOS `<browser>-<pid>-<rand4>.sock`, Windows 소유자 전용 DACL + 160비트 랜덤 Named Pipe 및 JSON descriptor)를 바인딩해 소켓 덮어쓰기가 발생하지 않습니다.
- **빠른 failover & 레이스 방지**: 캐시된 non-legacy 엔드포인트가 종료됐으면 백오프 재시도를 타지 않고 `connect_bridge_stream_once`로 즉시 실패 처리해 <5ms 안에 fresh 재탐색으로 넘어가며, `generation` + `started_at` 가드로 느린 프로브가 최신 캐시를 stale 목록으로 덮어쓰지 못하게 막습니다.
- **토큰 절감**: 멀티 브라우저 `cdpbridge_tabs(action="list")`는 모든 브라우저를 병렬 집계하되 `browsers[i]`의 중복 `tabs`/`tabGroups` 배열을 생략하고 `tabCount`/`tabGroupCount`만 유지해 응답 크기를 약 50% 줄입니다.

---

## 5. 백그라운드 탭 우선 제어 & Chrome 실전 안전장치

`cdpbridge`는 사용자 화면을 방해하지 않기 위해 **백그라운드 탭(`active: false`) + 접힌 탭 그룹(`collapsed: true`)**을 기본값으로 동작하며, CDP `Emulation.setFocusEmulationEnabled(true)`와 `autoDiscardable: false`로 Chromium의 접힌 그룹 동결·메모리 폐기·백그라운드 스로틀링을 해결합니다.

| 영역 | 문제 / Chrome 제약 | 현재 구현 방식 |
| --- | --- | --- |
| **탭 그룹 동결** | 접힌 탭 그룹(`collapsed: true`) 내 비활성 탭은 Chromium `TabGroupsCollapseFreezing`이 렌더러를 동결시킴 | `cdpbridge_tabs(create)`·`group(collapsed=true)` 및 모든 제어 도구 진입 시 `ensureTabLive`로 `Emulation.setFocusEmulationEnabled(true)`를 먼저 켜 `WebContents` 가시성을 `Visibility::VISIBLE`(`CannotFreezeReason::kVisible`)로 유지하고 이미 동결된 탭도 즉시 해동; `autoDiscardable: false`로 메모리 폐기 방지(분리 시 자동 복구) |
| **백그라운드 rAF / 타이머 쓰로틀** | `document.hidden === true` 탭에서 rAF와 렌더러 `setTimeout`이 강하게 쓰로틀됨(≥1000ms) | `Emulation.setFocusEmulationEnabled(true)`로 백그라운드·접힌 탭도 `document.hidden === false`를 유지해 `MutationObserver` DOM quiet·rAF·SPA 하이드레이션이 정상 가동; DevTools 충돌 등으로 Zero-CDP 폴백 시에도 `document.hidden` 우회 경로 유지 |
| **JS 다이얼로그 / 동결 탭 장기 행** | 열린 `alert`/`confirm`/`prompt`나 응답 없는 탭에서 `executeScript`/CDP 호출이 20∼300초 멈출 수 있음 | 공용 `dialogGuard`로 `DomBridge`·`WaitEngine`이 다이얼로그를 0ms 즉시 차단하고 `cdpbridge_read_page`가 가상 다이얼로그 요약을 반환; 공용 2초 `frozen`/`discarded` 조기 실패(`nonRetryable`), `OverlayClient`/`ForeignFrameGuard` 1.2초 바운드, `cdpbridge_tabs(close)` 병렬 선검증·병렬 detach(`skipTabMessaging: true`) 적용 |
| **타 확장·DevTools 충돌** | 타 확장 iframe이 주입되면 디버거가 강제 분리되고, DevTools 열린 탭에서는 attach가 거부됨 | `ForeignFrameGuard`는 제어 탭에만 초기 로드부터 동적 활성화; 180초 유휴 시 자동 `debugger.detach`(음소거·`autoDiscardable` 자동 원복); DevTools/Chrome Web Store 충돌 시 읽기·탐색·폼 도구는 Zero-CDP로 자동 폴백 |
| **MV3 SW 재시작 복구** | SW가 잠들었다 깨어나면 메모리 캐시(`mainFrameIds`, `initializedTabs`, `controlledTabs`)가 초기화됨 | `chrome.debugger.getTargets()`와 `initializedTabs`로 CDP 도메인 자동 복구, `ForeignFrameGuard.controlledTabs`·`mutedByUsTabs`·`nonDiscardableByUsTabs`·`managedGroups`를 `chrome.storage.session`에 영속화 및 기동/워치독 고아 상태 복구 |
| **민감 도메인 보호** | 로그인된 실제 브라우저에서 은행·비밀번호 관리자·클라우드 콘솔 등 민감 사이트 오접근 위험 | `shared/domain-guard.js`가 사용자가 팝업에서 등록한 규칙(도메인/서브도메인/와일드카드/`=exact`/경로/포트)으로 탭 생성·이동·도구 실행·자식 iframe을 전방위 차단하며, 리다이렉트 또는 규칙 추가 시 이미 붙은 디버거를 즉시 `detach` |
| **다중 브라우저 부분 제거** | `uninstall --browser brave` 시 Chrome용 공유 설정까지 지워질 위험 | 다른 브라우저 매니페스트(또는 Windows 레지스트리 키)가 남아 있으면 공유 MCP 설정과 `SKILL.md`를 유지하고 마지막 항목 제거 시에만 삭제 |
