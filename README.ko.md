# Agent Harness Kit: 결정론적 에이전트 검증 훅 & 인터랙티브 MCP 의사결정 앱

[English](README.md) | [한국어](README.ko.md)

[![CI](https://github.com/ironchan-dev/agent-harness-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/ironchan-dev/agent-harness-kit/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ironchan-dev/agent-harness-kit)](https://github.com/ironchan-dev/agent-harness-kit/releases)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-GitHub%20Pages-0284c7)](https://ironchan-dev.github.io/agent-harness-kit/)

## 왜 만들었는가

멀티 에이전트 워크플로우를 실제 환경에 적용하면 세 가지 장애가 반복됩니다. 테스트가 통과하지 않았는데 턴을 조기 종료하는 문제, 여러 프로세스가 동시에 JSON 상태 파일을 덮어써서 갱신이 유실되는 문제, 그리고 사람 승인이 필요한 의사결정이 긴 채팅 로그에 묻히는 문제입니다.

1. 해결 대상: 에이전트 조기 종료, 멀티프로세스 상태 경합, Human-in-the-loop 승인 병목.
2. 핵심 구조: 외부 의존성 없는 Python 라이프사이클 하네스(`fcntl.flock` + `fsync` + `os.replace` 원자적 상태 I/O, 락 외부에서 실행되는 `verify_cmd` Stop 훅 게이트, SSOT 규칙 격리)와 인터랙티브 MCP Decision Hub 앱을 결합했습니다.
3. 검증 수치: 8스레드 + 4프로세스 동시 쓰기 300/300건 무손실, Python 외부 패키지 0개(표준 라이브러리 전용), `vm.Script`로 검증된 336 KiB 단일 HTML MCP UI, `/tmp` 경로에서 실행한 stdio E2E 디스크 정합성 100% 통과.

## 아키텍처

```mermaid
flowchart TD
    Agent["Agent Turn / Subagent"] -->|"Stop Lifecycle"| Hook["goal_loop_hook.py (verify_cmd Exit-0 Gate)"]
    Hook -->|"flock + fsync + os.replace"| State["state_io.py (Atomic JSON State)"]
    Hook -->|"Active Rules Query"| Rules["rubric_ledger.py (SSOT + local_only Isolation)"]
    MCP["mcp-decision-app (MCP Server + Inline HTML UI)"] -->|"CLI JSON Contract"| Backend["mock_decision_hub.py (Synthetic or Custom Backend)"]
    MCP -->|"tools/call & ui:// Resource"| Host["MCP Host (Claude / Cursor / Antigravity)"]
```

## 핵심 구성 요소

| 구성 요소 | 경로 | 검증된 동작 |
|---|---|---|
| 원자적 상태 I/O | [`src/office/state_io.py`](src/office/state_io.py) | 프로세스 내 스레드(`threading.Lock`)와 다중 프로세스(`fcntl.flock` + `fsync` + `os.replace`) 동시 쓰기를 직렬화합니다. 300/300건 무손실 스트레스 테스트 통과. |
| 결정론적 Stop 훅 | [`src/apps/goal_loop_hook.py`](src/apps/goal_loop_hook.py) | 파일 락을 잡지 않은 상태에서 누적 타임아웃 예산 내 `verify_cmd`를 실행하고, `owner_conversation_id` 스코핑으로 타 세션 간섭 없이 통과 전 종료를 차단합니다. |
| SSOT 규칙 엔진 | [`src/apps/rubric_ledger.py`](src/apps/rubric_ledger.py) | `normal`과 `local_only` 보안 등급을 분리하고 도메인/태그별 슬라이싱 및 마크다운 투영 드리프트를 탐지합니다. |
| 인터랙티브 MCP 앱 | [`mcp-decision-app/`](mcp-decision-app/) | stdio MCP 서버(`src/server.mjs`), 단일 파일 UI(`dist/app.html`), 합성 백엔드(`mock_decision_hub.py`), E2E 통합 테스트(`test_mcp.mjs`)를 포함합니다. |

## 문서 및 데모 시드

| 리소스 | 경로 | 설명 |
|---|---|---|
| 라이브 웹 데모 | [GitHub Pages](https://ironchan-dev.github.io/agent-harness-kit/) | 설치 없이 브라우저에서 Decision Hub UI와 실시간 `tools/call` JSON-RPC 트레이스를 시연합니다. |
| 아키텍처 상세 | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | 공개 키트 범위와 참조용 전체 시스템 패턴, 동시성 모델, 설계 트레이드오프를 설명합니다. |
| 데모 및 검증 가이드 | [`docs/DEMO_PLAN.md`](docs/DEMO_PLAN.md) | 재현 가능한 로컬 검증 절차와 합성 시드 구성을 안내합니다. |
| 합성 더미 시드 | [`demo_seed/`](demo_seed/) | 개인정보와 사내 정보가 전혀 없는 100% 합성 스냅샷(`tasks_demo.json`, `metrics_demo.json`, `resume_atoms_demo.json`). |

## 빠른 실행 및 검증

### 1. MCP 클라이언트 연동 (Claude Desktop / Claude Code / Cursor / Antigravity)

클라이언트의 `mcpServers` 설정에 아래 stdio 서버를 추가합니다.

```json
{
  "mcpServers": {
    "decision-hub": {
      "command": "node",
      "args": ["/path/to/agent-harness-kit/mcp-decision-app/src/server.mjs"]
    }
  }
}
```

기본값으로 `src/server.mjs`는 100% 합성 상태를 사용하는 `mcp-decision-app/mock_decision_hub.py`로 자동 폴백됩니다. 동일한 CLI JSON 계약을 구현한 커스텀 백엔드를 연결하려면 `GEMSOON_DECISION_HUB_SCRIPT` 환경변수를 지정하면 됩니다.

### 2. 전체 검증 스위트 실행

Python 3.9+ 및 Node.js 20+ 환경에서 실행합니다.

```bash
cd mcp-decision-app
npm ci
npm run build
cd ..
./scripts/verify_all.sh
```

`./scripts/verify_all.sh`가 검증하는 5단계:
1. `state_io.py --self-test`: 스레드 200회 + 프로세스 100회 동시 카운터 증가(최종 300/300).
2. `goal_loop_hook.py --self-test`: `verify_cmd` exit 0 게이팅, 세션 스코핑, 중복 훅 재실행 캐시.
3. `rubric_ledger.py --self-test`: `local_only` 격리, 도메인/태그 슬라이싱, 드리프트 감지.
4. `mock_decision_hub.py --self-test`: scan, resolve, dismiss, reopen 및 오류 응답 계약.
5. `node test_mcp.mjs`: `dist/app.html` CSP/`vm.Script` 검사, MCP `initialize`, `resources/read`, `tools/list`, `/tmp` 기준 E2E `tools/call` 디스크 정합성 검증.

## 라이선스

[MIT](LICENSE)
