![DayTwoBench](web/public/daytwobench-banner.png)

# DayTwoBench Studio

[English](README.md) · [日本語](README.ja.md) · 한국어 · [Español](README.es.md) · [Deutsch](README.de.md) · [简体中文](README.zh-CN.md)

*Evaluating AI Coding Workflows Beyond Day One*

DayTwoBench Studio는 연속된 변경 요청을 처리하면서 AI 코딩 워크플로가 저장소를 어떻게 유지보수하는지 비교합니다. `mini-oracle-ts`에 포함된 티켓 세 개로 각 워크플로가 무엇을 구현하고 어떤 회귀를 일으키거나 해결하는지 확인하세요.

**트랙**은 초기 파일, 티켓, 채점기를 제공합니다. **실험군**은 각각 독립된 저장소에서 워크플로 하나를 실행합니다. **가상 제품 책임자**는 티켓과 제품 지식을 바탕으로 질문에 답합니다. 변경 사항 검증과 Git 이력 관리는 호스트가 담당합니다.

## 코딩 에이전트에 요청하기

코딩 에이전트에서 저장소를 열고 [CLI 가이드](docs/agent-cli.md)를 따르도록 요청하세요.

> Studio를 준비하고 `mini-oracle-ts`에서 먼저 계획을 작성하는 워크플로와 Agent Default를 비교해 줘. 실험 계획을 먼저 보여 주고 내 승인을 기다려. 시작하자마자 실시간 링크를 보내고, 결정할 일이 생기면 이 채팅에서 물어봐. 끝나면 감사 결과를 요약해 줘.

## 로컬에서 시작하기

Node.js, pnpm, Git을 준비하세요. [실행 요건](docs/agent-cli.md#prepare-the-checkout)을 확인한 뒤 `studio/` 또는 압축을 푼 소스의 루트에서 아래 명령을 실행하세요. 빌드가 준비됐다면 `setup`은 건너뛰어도 됩니다.

```sh
./daytwobench doctor
./daytwobench setup
./daytwobench up --tracks-dir ./tracks
```

`up`이 반환한 루프백 URL을 여세요. 포트를 바꾸려면 매번 같은 `--port` 값을 사용하세요. CLI가 관리하는 서버는 `down`으로 중지합니다.

## 네 가지 작업 공간

| 작업 공간 | 주요 기능 |
| --- | --- |
| Launcher | 트랙, 워크플로, 실행 환경을 선택하고 시작 전에 호환성과 예산을 확인합니다. |
| Live Mission | 진행 상황을 추적하고 질문에 답하며 개별 실험군을 중지하거나 재개합니다. |
| Forge Board | 이슈, 풀 리퀘스트, 검증 기록, 변경 내역과 병합을 확인합니다. |
| Evidence Lab | 작업별 결과를 비교하고 회귀를 추적하며 선택한 결과를 내보냅니다. |

화면과 보고서 언어는 따로 선택할 수 있습니다. 테마는 시스템 설정을 따르거나 밝게 또는 어둡게 고정할 수 있습니다. 티켓, 코드와 대화 기록은 원문 그대로 표시됩니다.

## 비교 실험 실행하기

기본 제공 대조군은 `agent-default` 하나입니다. [선언형 패키지](workflows/README.md)를 가져오거나 마운트해 비교 대상을 추가하세요. 먼저 내장 트랙을 오프라인에서 검사하세요.

```sh
./daytwobench gate mini-oracle-ts --tracks-dir ./tracks --skip-llm-gate
```

모든 실험군에 동일한 트랙 리비전, 모델, 프로필을 사용하세요. 시작 전에 [실험 계획](docs/agent-cli.md#prepare-and-launch)을 검토하고 비용과 격리 설정을 확인하세요.

JSON CLI 사용법은 `./daytwobench help`에서, 포그라운드 실행 옵션은 `pnpm bench --help`에서 확인하세요.

## 증거 검토 및 검증하기

Evidence Lab에서 실험군, 지표와 비교 기준을 선택하세요. 필터를 적용해도 원본 판정은 유지됩니다. 전체 증거를 내보내려면 `RUN_ID`에 채점이 끝난 실행 ID를 지정하세요.

```sh
./daytwobench view "$RUN_ID" --list
./daytwobench export-bundle "$RUN_ID" result.tar.gz
./daytwobench verify-bundle result.tar.gz
```

정적 검증은 증거 묶음의 내부 무결성을 확인합니다. 지문 대조에는 독립적이고 신뢰할 수 있는 레지스트리가 필요합니다. 어느 검사로도 서명 없는 아카이브의 작성자를 증명할 수 없습니다.

[독립 재평가](docs/agent-cli.md#portable-evidence-and-independent-verification)를 하려면 내용이 정확히 일치하는 신뢰할 수 있는 트랙을 준비하고 `--regrade`를 사용하세요. 오프라인 샌드박스에서 모델 호출 없이 채점기를 실행합니다.

## 격리, 개인정보 보호 및 비용

- 실행 전에 트랙 코드를 검토하세요. Seatbelt 또는 Docker를 명시적으로 선택하고 샌드박스 문제를 해결한 뒤 진행하세요.
- 인증 정보는 호스트에 보관하고 실행 디렉터리는 비공개로 유지하세요. 증거를 공유하기 전에 코드와 대화를 검토하세요.
- 실제 실행, 재시도 및 선택적 채점에는 모델 사용료가 발생할 수 있습니다. 사용량이 보고되기 전에 요청 하나로도 예산을 초과할 수 있습니다.

## 가이드

- [CLI, 의사 결정 및 장시간 실행](docs/agent-cli.md)
- [트랙, 가져오기 및 채점](docs/tracks.md)
- [워크플로 패키지와 도구](workflows/README.md)
- [모델과 요금](models/README.md)
- [에이전트 하네스](harnesses/README.md)
- [Forge와 호스트 검증 기록](docs/forge.md)
- [Docker 격리](docs/docker.md)

## 유지관리자 안내

로컬 릴리스 검사와 CI 범위는 [기여 가이드](AGENTS.md#content-and-verification)를 참고하세요.

```sh
pnpm test:release
pnpm provenance:verify
pnpm package:source
```

소스 아카이브와 SHA-256 체크섬은 `release/`에 생성됩니다. 로컬 실행 기록, 인증 정보 및 설치된 의존성은 포함되지 않습니다.
