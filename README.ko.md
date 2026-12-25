# CdpBridge

[English](README.md) | [한국어](README.ko.md)

실제 Chromium 계열 브라우저를 stdio MCP로 제어하는 Chrome MV3 확장과 단일 Rust 바이너리 브리지(`cdpbridge`)입니다.

<img src="docs/popup.ko.png" alt="CdpBridge 확장 설정" width="348">

프로세스 구조와 실행 흐름은 [ARCHITECTURE.ko.md](ARCHITECTURE.ko.md)에 정리되어 있습니다.

## 개요

- Native Messaging, 로컬 IPC(Linux·macOS Unix 소켓 / Windows Named Pipe), stdio MCP 서버를 단일 Rust 바이너리 하나로 통합합니다.
- 로그인된 Chromium 계열 브라우저(Chrome, Helium, Brave, Edge, Vivaldi, Opera, Chromium, Arc)와 다중 프로필을 `browser` 파라미터로 제어합니다.
- 작업 탭을 접힌 백그라운드 탭 그룹으로 열고 포커스 에뮬레이션과 `autoDiscardable: false`를 적용해 기존 사용자 탭을 방해하지 않습니다.
- 사전 주입 DOM 엔진으로 스냅샷·diff·퍼지 탐색·폼 입력을 처리하고, 샌드박스 JS 워커(`cdpbridge_js_eval`)로 다중 스텝 작업을 실행합니다.
- 팝업에서 편집 가능한 민감 도메인 차단 목록, 제어 탭 전용 타 확장 iframe 차단, 즉시 중지 오버레이, 3분 유휴 자동 분리를 지원합니다.

## 설치

### Linux / macOS

```bash
curl -fsSL https://raw.githubusercontent.com/csjune/cdpbridge/main/scripts/install.sh | bash
```

설치 옵션은 `bash -s --`로 전달할 수 있습니다 (예: `--browser all`, `--mcp`, `--mcp-config ~/.cursor/mcp.json`).

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/csjune/cdpbridge/main/scripts/install.ps1 | iex
```

### 소스에서 빌드

```bash
git clone https://github.com/csjune/cdpbridge.git
cd cdpbridge/bridge
cargo build --release --locked
./target/release/cdpbridge install --browser auto
./target/release/cdpbridge status
```

### 브라우저에 확장 로드

1. `chrome://extensions`에서 **개발자 모드**를 켭니다.
2. **압축해제된 확장 프로그램을 로드합니다**를 눌러 `extension/` 폴더를 선택합니다 (Linux: `~/.local/share/cdpbridge/extension`, macOS: `~/Library/Application Support/CdpBridge/extension`, Windows: `%LOCALAPPDATA%\CdpBridge\extension`, 또는 `<repo>/extension`).
3. 확장 ID가 `liginbgdpecmjdockkkjlplmphllhkea`이고 배지가 `ON`으로 표시되면 준비 완료입니다.

### MCP 클라이언트 설정

```json
{
  "mcpServers": {
    "cdpbridge": {
      "command": "cdpbridge",
      "args": ["mcp"]
    }
  }
}
```

클라이언트가 셸 `PATH`를 상속하지 않으면 절대 경로(`~/.local/bin/cdpbridge` 또는 `%LOCALAPPDATA%\CdpBridge\bin\cdpbridge.exe`)를 지정하세요.

## 도구 (19개)

모든 도구는 멀티 브라우저 환경에서 선택적 `browser` 파라미터(`browserId`, 브라우저 슬러그, 프로필 별칭 또는 `<browser>:<profile>`)를 지원합니다.

| 도구 | 설명 |
| --- | --- |
| `cdpbridge_tabs` | 브라우저·탭 조회, 백그라운드 작업 그룹 생성, 닫기, 활성화, 그룹 지정·해제 |
| `cdpbridge_read_page` | AX/DOM 스냅샷 (`interactive` / `viewport` / `all`, `diff`, 자식 iframe, 열린 JS 다이얼로그) |
| `cdpbridge_find` | 로컬 퍼지 요소 탐색 (상위 20개 `ref_N`) |
| `cdpbridge_click` | `ref_N`, 셀렉터(`CSS`, `text=`, `role=`, `label=`, `placeholder=`, `xpath=`), `(x, y)` 클릭 |
| `cdpbridge_form_input` | `input`, `textarea`, `select`, `checkbox`, `radio` 입력 (`contenteditable`은 CDP 폴백) |
| `cdpbridge_file_upload` | 로컬 파일 검증 후 `<input type="file">` 첨부 (숨김 입력, Shadow DOM, 동일 출처 iframe) |
| `cdpbridge_type` | CDP `Input.insertText` 텍스트 입력 (`target`, `clear`, `submit`) |
| `cdpbridge_key` | 키보드 키 및 단축키 전송 |
| `cdpbridge_scroll` | 요소·좌표 휠 스크롤 또는 `toTop`/`toBottom` 이동 |
| `cdpbridge_hover` | 요소 또는 좌표 호버 |
| `cdpbridge_navigate` | URL 이동, `back`, `forward`, `reload` |
| `cdpbridge_screenshot` | JPEG/PNG/WebP 캡처 (리사이즈, `screencast` 옵션) |
| `cdpbridge_get_text` | 페이지 또는 셀렉터의 가시 텍스트 추출 |
| `cdpbridge_wait` | `text`, `textGone`, `selector`, `url`, DOM `quiet`, `ms` 대기 |
| `cdpbridge_js_eval` | 영속 Sandbox Worker REPL에서 다중 스텝 async JS 실행 |
| `cdpbridge_page_eval` | CDP로 페이지 `ISOLATED` 또는 `MAIN` 컨텍스트 JS 실행 |
| `cdpbridge_diagnostics` | 콘솔 로그, 네트워크 로그, `network_body`, JS 다이얼로그 조회·처리 |
| `cdpbridge_emulate` | 뷰포트/모바일, 다크모드, 모션 감소, 위치, 타임존, 로케일, UA, 네트워크 쓰로틀링, URL 차단, 추가 헤더 설정 |
| `cdpbridge_cdp` | Raw CDP 명령 실행 (`Target.exposeDevToolsProtocol` 차단) |

## 개발 및 테스트

```bash
cd bridge && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test --locked
cd .. && node --test tests/*.test.mjs
node --test tests/e2e/regression.mjs
```

`extension/`을 수정할 때는 `extension/manifest.json` (`version`), `extension/background/service-worker.js` (`CODE_VERSION`), `bridge/Cargo.toml` (`version`)을 함께 맞추세요.

제거하려면 `cdpbridge uninstall` (특정 브라우저만 제거하려면 `cdpbridge uninstall --browser <이름>`)을 실행합니다.

## 라이선스

[MIT](LICENSE)
