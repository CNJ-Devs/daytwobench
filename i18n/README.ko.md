<p align="center">
  <img src="../assets/daytwobench-banner.png" alt="DayTwoBench — Evaluating AI Coding Workflows Beyond Day One" width="100%" />
</p>

<h1 align="center">DayTwoBench</h1>

<p align="center">
  <strong>Measuring how coding workflows hold up over time.</strong><br />
  장기 소프트웨어 유지보수(반복적인 변경, 변화하는 요구사항, 커지는 복잡성, 콜드 스타트 협업)를 평가하기 위한 워크플로우 독립적 벤치마크 명세입니다.
</p>

<p align="center">
  <a href="../.github/workflows/verify.yml"><img src="https://img.shields.io/github/actions/workflow/status/CNJ-Devs/daytwobench/verify.yml?style=plastic&label=Verify&labelColor=444D56" alt="Verify" /></a>
  <a href="../schemas/"><img src="https://img.shields.io/badge/Schemas-6_contracts-9A6700?style=plastic&labelColor=444D56" alt="Schemas: 6 contracts" /></a>
  <a href="../schemas/metrics.catalog.json"><img src="https://img.shields.io/badge/Metrics-53_defined-6E7781?style=plastic&labelColor=444D56" alt="Metrics: 53 defined" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/github/license/CNJ-Devs/daytwobench?style=plastic&label=License&labelColor=444D56&color=0969DA" alt="License: MIT" /></a>
</p>

<p align="center">
  <a href="../README.md">English</a> · <a href="README.ja.md">日本語</a> · 한국어 · <a href="README.es.md">Español</a> · <a href="README.de.md">Deutsch</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

> 이 문서는 영문 원본 [README](../README.md)의 번역본입니다. 세부 명세는 [`docs/`](../docs/)를 기준으로 합니다.

---

## 측정 항목

4개 핵심 평가 차원은 [`schemas/metrics.catalog.json`](../schemas/metrics.catalog.json)에 정의된 53개 자기 서술형 지표(순위 외 진단 항목 포함)로 뒷받침됩니다:

| 평가 차원 | 초점 |
| :--- | :--- |
| **진화 안정성(Evolution Stability)** | 연속적인 변경이 누적되는 과정에서의 전달 신뢰성, 회귀 유지력 및 결함 복원력 |
| **코드베이스 일관성(Codebase Coherence)** | 요구사항 전환과 기존 연동 제거 과정에서 코드, 테스트, 운영 설정 및 저장소 기록 전반의 내부 정합성 |
| **협업 이해도(Collaborative Comprehension)** | 사전 맥락이 없는 콜드 스타트 인간 또는 AI 에이전트 협업자가 불변 조건과 설계 근거를 파악할 수 있는 명료성 |
| **토큰 및 시간 경제성(Token &amp; Time Economy)** | 전반적인 토큰·실시간 효율성과 코드베이스 성장에 따른 유지보수 오버헤드 확장성 |

## 저장소 구성

| 경로 | 범위 |
| :--- | :--- |
| [`docs/methodology.md`](../docs/methodology.md) | 실험 설계, 4개 핵심 차원, 무결성 원칙 및 방법론적 경계 |
| [`docs/track-contract.md`](../docs/track-contract.md) | 워크플로우 독립적 트랙 구조, 중립성 규칙, `protectedPaths`, 채점기 계약 및 정규 다이제스트 |
| [`schemas/`](../schemas/) | 6개 표준 계약: [`exam.schema.json`](../schemas/exam.schema.json), [`handoff-qa.schema.json`](../schemas/handoff-qa.schema.json), [`grader-results.schema.json`](../schemas/grader-results.schema.json), [`graders.d.ts`](../schemas/graders.d.ts), [`metrics.schema.json`](../schemas/metrics.schema.json), [`metrics.catalog.json`](../schemas/metrics.catalog.json) |
| [`scripts/verify-tracks.mjs`](../scripts/verify-tracks.mjs) | 스키마, 위생, 중립성, 채점기 계약, `trackVersion` 단조 증가 및 정규 SHA-256 다이제스트를 검사하는 오프라인 검증기 |
| [`skills/daytwobench-track/`](../skills/daytwobench-track/SKILL.md) | 트랙 작성, 채점 설계 및 블라인드 보정 스킬(`npx skills add CNJ-Devs/daytwobench --skill daytwobench-track`) |
| [`studio/`](../studio/README.ko.md) | DayTwoBench Studio — 로컬 평가 워크벤치, CLI, 샌드박스 러너 및 재현 가능한 리포트 |

## 오프라인 검증

**Node.js >= 22.18.0** 및 **pnpm**(`packageManager: pnpm@9.0.0`)이 필요합니다.

```sh
pnpm install --frozen-lockfile

# Verify schemas and any tracks under ./tracks
node scripts/verify-tracks.mjs
# or: pnpm run verify:tracks

# Verify an external track directory or a single track package
node scripts/verify-tracks.mjs --tracks-dir <path-to-tracks>
node scripts/verify-tracks.mjs --tracks-dir <path-to-tracks> --track <track-id>
```

## 로컬 워크벤치 (Studio)

DayTwoBench Studio로 로컬에서 평가를 실행하고 Git 기반 Forge를 확인하며 재현 가능한 비교 결과를 게시할 수 있습니다. 설치와 UI 사용법은 [`studio/README.ko.md`](../studio/README.ko.md), 에이전트 기반 CLI 실행 절차는 [`studio/docs/agent-cli.md`](../studio/docs/agent-cli.md)를 참조하세요.

## 무결성 원칙

전체 규칙은 [`docs/methodology.md`](../docs/methodology.md#4-evaluation-integrity-principles)에서 확인할 수 있습니다:

- **엄격한 분모 적용** — 조기 종료된 실행도 최종 결과로 유지합니다. 통과율은 전체 트랙 또는 에폭 크기로 나누며, 비용·시간 평균은 실제 시도한 태스크만으로 계산합니다.
- **블라인드 평가 및 어뷰징 방지** — 잠긴 `protectedPaths`, 오프라인 샌드박싱, 결정론적 diff/로그 스캔으로 테스트 약화 및 워크플로우 정보 유출을 차단합니다.
- **입력 동일성 및 버전 관리되는 트랙 스냅샷** — `trackVersion`과 정규 SHA-256 다이제스트로 입력 동일성과 신뢰 등급을 확립하며, 공개 트랙을 수정할 때는 반드시 `trackVersion`을 엄격히 증가시켜 버전 간 결과 혼재 없이 독립 재현성을 유지합니다.
- **통계적 정직성** — 다중 시행에서는 분산, `pass^k` 신뢰도 및 대응 유의성 구간을 보고하고, 통계적으로 유의하지 않은 차이는 `n.s.`로 표시합니다.

## 인용

```bibtex
@misc{daytwobench2026,
  title  = {DayTwoBench: Evaluating AI Coding Workflows Beyond Day One},
  author = {DayTwoBench Contributors},
  year   = {2026},
  url    = {https://github.com/CNJ-Devs/daytwobench}
}
```

## 라이선스

[MIT](../LICENSE)
