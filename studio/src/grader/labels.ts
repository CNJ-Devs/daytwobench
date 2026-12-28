import type { Locale } from '../core/locales.js';

// One row per public term keeps all six translations together. Track-defined labels stay literal.
type Translation = readonly [en: string, ja: string, ko: string, es: string, de: string, zhCN: string];
const terms = {
  // Report view
  viewTitle: ['Report view', 'レポート表示', '보고서 보기', 'Vista del informe', 'Berichtsansicht', '报告视图'],
  viewArms: ['Arms', '実験群', '실험군', 'Grupos', 'Versuchsgruppen', '实验组'],
  viewMetrics: ['Metrics', '指標', '지표', 'Métricas', 'Messwerte', '指标'],
  viewBaseline: ['Baseline', '基準', '기준군', 'Referencia', 'Referenz', '基准'],
  viewReset: [
    'Reset view', '表示をリセット', '보기 초기화',
    'Restablecer vista', 'Ansicht zurücksetzen', '重置视图',
  ],
  viewCopy: [
    'Copy view link', '表示リンクをコピー', '보기 링크 복사',
    'Copiar enlace de la vista', 'Ansichtslink kopieren', '复制视图链接',
  ],
  viewFindArm: [
    'Find an arm…', '実験群を検索…', '실험군 찾기…',
    'Buscar grupo…', 'Versuchsgruppe suchen…', '搜索实验组…',
  ],
  viewFindMetric: [
    'Find a metric…', '指標を検索…', '지표 찾기…',
    'Buscar métrica…', 'Messwert suchen…', '搜索指标…',
  ],
  viewOnly: ['Only', 'これのみ', '이 항목만', 'Solo', 'Nur', '仅此项'],
  viewOnlyName: [
    'Show only {name}', '{name} のみ表示', '{name}만 표시',
    'Mostrar solo {name}', 'Nur {name} anzeigen', '仅显示{name}',
  ],
  viewAll: ['Select all', 'すべて選択', '모두 선택', 'Seleccionar todo', 'Alle auswählen', '全选'],
  viewNoMatches: [
    'No matches', '一致する項目はありません', '일치 항목 없음',
    'Sin coincidencias', 'Keine Treffer', '没有匹配项',
  ],
  viewRetain: [
    'Keep at least one item selected.', '少なくとも 1 件選択してください。', '하나 이상 선택하세요.',
    'Selecciona al menos una opción.', 'Mindestens einen Eintrag auswählen.', '请至少保留一项。',
  ],
  viewInvalid: [
    'This link includes an unavailable arm, metric or baseline. Reset the view to see all results.',
    'このリンクの実験群、指標、基準のいずれかが利用できません。表示をリセットすると全結果を確認できます。',
    '이 링크에 사용할 수 없는 실험군, 지표 또는 기준군이 있습니다. 보기를 초기화하면 전체 결과가 표시됩니다.',
    'El enlace incluye un grupo, una métrica o una referencia no disponible. Restablece la vista para ver ' +
      'todos los resultados.',
    'Die verlinkte Gruppe, ein Messwert oder die Referenz ist nicht verfügbar. Setze die Ansicht zurück, ' +
      'um alle Ergebnisse zu sehen.',
    '链接中有不可用的实验组、指标或基准。重置视图即可查看全部结果。',
  ],
  viewInvalidRuns: [
    'A linked run is missing or has no verdict.',
    'リンク先の実行が見つからないか、判定結果がありません。',
    '연결된 실행을 찾을 수 없거나 아직 평가되지 않았습니다.',
    'Falta una ejecución enlazada o no tiene resultados.',
    'Ein verlinkter Lauf fehlt oder hat kein Ergebnis.',
    '链接中的运行不存在或尚未评分。',
  ],
  viewCount: [
    '{shown} of {total}', '{total} 件中 {shown} 件', '{total}개 중 {shown}개',
    '{shown} de {total}', '{shown} von {total}', '已选 {shown} 项，共 {total} 项',
  ],
  viewPoints: ['pp', 'ポイント', '%p', 'pp', 'PP', '个百分点'],
  viewDelta: [
    'Difference from baseline', '基準との差', '기준군 대비 차이',
    'Diferencia respecto a la referencia', 'Abweichung von der Referenz', '相对基准差值',
  ],
  viewMethod: [
    'First-pass rates pool scheduled tasks. Other values are means across runs with data. Differences use ' +
      'the same runs for both arms.',
    '初回合格率は全予定タスクを集計します。ほかの値はデータがある実行の平均です。差分は両群の対象実行が同じときだけ表示します。',
    '첫 통과율은 예정된 전체 작업을 합산합니다. 다른 값은 데이터가 있는 실행의 평균입니다. 두 실험군의 실행이 같을 때만 차이를 표시합니다.',
    'La tasa al primer intento se calcula sobre todas las tareas previstas. Los demás valores son medias ' +
      'de ejecuciones con datos. Las diferencias requieren las mismas ejecuciones en ambos grupos.',
    'Die Erstbestehensquote umfasst alle geplanten Aufgaben. Sonstige Werte sind Mittelwerte über Läufe ' +
      'mit Daten. Differenzen setzen dieselben Läufe in beiden Gruppen voraus.',
    '首通率按全部计划任务汇总。其他指标取有数据的运行均值。仅当两组覆盖相同运行时才计算差值。',
  ],
  viewFootnote: [
    'A filtered view of the original results. The audit and trust level cover the full source runs.',
    '元の結果を絞り込んでいます。監査と信頼レベルは元の実行全体が対象です。',
    '원본 결과의 일부를 표시합니다. 감사와 신뢰 수준은 전체 원본 실행에 적용됩니다.',
    'Esta vista filtra los resultados originales. La auditoría y la confianza abarcan las ejecuciones completas.',
    'Gefilterte Ansicht der Originalergebnisse. Prüfung und Vertrauensstufe beziehen sich auf die ' +
      'vollständigen Läufe.',
    '当前展示的是筛选后的结果。审计和可信等级仍覆盖完整的原始运行。',
  ],
  viewSource: ['Source verdict', '元の判定', '원본 판정', 'Resultado original', 'Originalergebnis', '原始评分'],
  viewEmpty: [
    'No selected values were recorded for these arms.',
    '選択した実験群に該当する測定値はありません。',
    '선택한 실험군에 해당 지표가 기록되지 않았습니다.',
    'No hay valores registrados para esta selección.',
    'Für diese Auswahl wurden keine Werte erfasst.',
    '所选实验组没有记录这些指标的数值。',
  ],
  viewJson: ['View JSON', '表示データ JSON', '보기 JSON', 'JSON de la vista', 'Ansicht als JSON', '视图 JSON'],
  viewExport: ['Export', '書き出し', '내보내기', 'Exportar', 'Exportieren', '导出'],
  viewMenu: [
    'Export this view', 'この表示を書き出す', '이 보기 내보내기',
    'Exportar esta vista', 'Diese Ansicht exportieren', '导出当前视图',
  ],
  viewSummary: [
    'Selected metrics', '選択した指標', '선택한 지표',
    'Métricas seleccionadas', 'Ausgewählte Messwerte', '所选指标',
  ],
  viewPerRun: [
    'Values by run', '実行別の値', '실행별 수치',
    'Valores por ejecución', 'Werte je Lauf', '各次运行明细',
  ],

  // Long-run metrics
  'metric.uncachedTokens': [
    'Uncached tokens', '未キャッシュトークン', '캐시되지 않은 토큰',
    'Tokens sin caché', 'Nicht zwischengespeicherte Tokens', '未缓存 Token',
  ],
  'metric.horizonSurvived': [
    'Tasks reached with a verified merge', '検証済みマージに到達したタスク数', '검증된 병합을 마친 작업 수',
    'Tareas con fusión verificada', 'Aufgaben mit geprüftem Merge', '完成验证合并的任务数',
  ],
  'metric.tokenMultiplier': [
    'Uncached tokens per task · last / first epoch',
    'タスク別の未キャッシュトークン · 最終期 / 初期',
    '작업당 미캐시 토큰 · 마지막 구간 / 첫 구간',
    'Tokens sin caché por tarea · última / primera etapa',
    'Ungecachte Tokens je Aufgabe · letzte / erste Phase',
    '单题未缓存 Token · 末期 / 首期',
  ],
  'metric.timeMultiplier': [
    'Time per task · last / first epoch', 'タスク別の時間 · 最終期 / 初期', '작업당 시간 · 마지막 구간 / 첫 구간',
    'Tiempo por tarea · última / primera etapa', 'Zeit je Aufgabe · letzte / erste Phase', '单题耗时 · 末期 / 首期',
  ],
  'metric.blastRadius': [
    'Files touched per merge', 'マージごとの変更ファイル数', '병합당 변경 파일 수',
    'Archivos modificados por fusión', 'Geänderte Dateien pro Merge', '每次合并改动的文件数',
  ],
  'metric.regressionBisectCulprits': [
    'Distinct regression commits', '回帰の原因となったコミット数', '회귀 원인 커밋 수', 'Commits distintos que causaron regresiones',
    'Unterschiedliche Regressionen verursachende Commits', '引入回归的不同提交数',
  ],
  'metric.selfReworkChurn': [
    'Self-rework churn', '自己手直し率', '자체 재작업 비율',
    'Proporción de retrabajo propio', 'Anteil eigener Nacharbeit', '自返工抖动指数',
  ],

  // Metric catalog
  'tier.primary': [
    'Primary outcomes', '主要な成果', '주요 결과',
    'Resultados principales', 'Zentrale Ergebnisse', '主要结果',
  ],
  'tier.efficiency': ['Efficiency', '効率', '효율성', 'Eficiencia', 'Effizienz', '效率'],
  'tier.diagnostic': ['Diagnostics', '診断', '진단', 'Diagnóstico', 'Diagnose', '诊断'],
  'tier.adapter_self_check': [
    'Workflow self-checks', 'ワークフローの自己点検', '워크플로 자체 점검',
    'Autoverificación del flujo de trabajo', 'Selbstprüfung des Workflows', '工作流自检',
  ],
  'direction.higher_better': [
    'Higher is better', '高いほど良い', '높을수록 좋음',
    'Cuanto más alto, mejor', 'Höher ist besser', '越高越好',
  ],
  'direction.lower_better': [
    'Lower is better', '低いほど良い', '낮을수록 좋음',
    'Cuanto más bajo, mejor', 'Niedriger ist besser', '越低越好',
  ],
  'direction.neutral': [
    'For context only', '参考値', '참고용',
    'Solo como referencia', 'Nur zur Einordnung', '仅供参考',
  ],
  'metric.firstTryRate': [
    'First-try pass rate', '初回合格率', '첫 시도 통과율',
    'Tasa de éxito al primer intento', 'Erfolgsquote beim ersten Versuch', '首通率',
  ],
  'metric.assertionPassRate': [
    'Assertion pass rate', 'アサーション合格率', '어설션 통과율',
    'Tasa de aserciones superadas', 'Anteil bestandener Prüfungen', '断言通过率',
  ],
  'metric.regressionFailures': [
    'Regression failures', '回帰テストの失敗数', '회귀 테스트 실패',
    'Fallos de regresión', 'Fehlgeschlagene Regressionstests', '回归失败数',
  ],
  'metric.faultDetectionRate': [
    'Fault detection rate', '障害検出率', '결함 탐지율',
    'Tasa de detección de fallos', 'Fehlererkennungsrate', '故障检出率',
  ],
  'metric.handoffQaRate': [
    'Collaborative Comprehension pass rate',
    '協働理解度の合格率',
    '협업 이해도 통과율',
    'Tasa de aprobación de comprensión colaborativa',
    'Erfolgsquote beim gemeinsamen Verständnis',
    '协作理解力通过率',
  ],
  'metric.cleanupPassed': [
    'Cleanup check', 'クリーンアップ検査', '정리 검사',
    'Verificación de limpieza', 'Bereinigungsprüfung', '清理检查',
  ],
  'metric.seededDocDrift': [
    'Seeded Doc Drift', '初期文書に残る不整合', '초기 문서의 남은 불일치',
    'Desajustes de la documentación inicial', 'Abweichungen in der Ausgangsdokumentation', '种子文档残留偏差',
  ],
  'metric.testCountDrops': [
    'Steps with fewer tests', 'テストが減少したステップ数', '테스트가 감소한 단계 수',
    'Pasos con menos pruebas', 'Schritte mit weniger Tests', '测试数量下降的步骤数',
  ],
  'metric.prEvidence': [
    'PR evidence completeness', 'PR の検証証拠の充足率', 'PR 검증 근거 완성도',
    'Cobertura de evidencias de PR', 'Vollständigkeit der PR-Nachweise', 'PR 证据完整率',
  ],
  'metric.verifiedClosures': [
    'Verified issue closures', '検証済みの課題完了率', '검증된 이슈 종료율',
    'Cierres de incidencias verificados', 'Verifizierte Issue-Abschlüsse', '经验证的关单率',
  ],
  'metric.totalTokens': [
    'Total tokens', '合計トークン数', '총 토큰',
    'Tokens totales', 'Token insgesamt', '总令牌数',
  ],
  'metric.uncachedInputTokens': [
    'Uncached input tokens', 'キャッシュされていない入力トークン数', '캐시되지 않은 입력 토큰',
    'Tokens de entrada sin caché', 'Eingabe-Token ohne Cache', '未缓存输入令牌数',
  ],
  'metric.routerTokens': [
    'Router tokens', 'ルーターのトークン数', '라우터 토큰',
    'Tokens del enrutador', 'Router-Token', '路由令牌数',
  ],
  'metric.wallClockMs': [
    'Task time', 'タスク所要時間', '작업 시간',
    'Tiempo de tareas', 'Aufgabendauer', '任务用时',
  ],
  'metric.cacheHitRate': [
    'Cache hit rate', 'キャッシュヒット率', '캐시 적중률',
    'Tasa de aciertos de caché', 'Cache-Trefferquote', '缓存命中率',
  ],
  'metric.commandsFailed': [
    'Failed commands', '失敗したコマンド数', '실패한 명령',
    'Comandos fallidos', 'Fehlgeschlagene Befehle', '失败命令数',
  ],
  'metric.filesRead': [
    'File reads', 'ファイル読み取り回数', '파일 읽기 횟수',
    'Lecturas de archivos', 'Dateilesevorgänge', '文件读取次数',
  ],
  'metric.uniqueFilesRead': [
    'Distinct files read', '読み取ったファイルの種類数', '읽은 고유 파일 수',
    'Archivos distintos leídos', 'Verschiedene gelesene Dateien', '读取的不同文件数',
  ],
  'metric.filesEdited': [
    'File edits', 'ファイル編集回数', '파일 편집 횟수',
    'Ediciones de archivos', 'Dateibearbeitungen', '文件编辑次数',
  ],
  'metric.compactionEvents': [
    'Context compactions', 'コンテキスト圧縮回数', '컨텍스트 압축 횟수',
    'Compactaciones de contexto', 'Kontextkomprimierungen', '上下文压缩次数',
  ],
  'metric.necessaryClarificationRate': [
    'Required clarifications requested', '必要な確認を行った割合', '필요한 확인 요청 비율',
    'Aclaraciones necesarias solicitadas', 'Anteil erfragter nötiger Klärungen', '必要澄清率',
  ],
  'metric.missedClarificationFailures': [
    'Missed clarifications with failed checks',
    '確認漏れと検査失敗が重なったタスク数',
    '확인을 놓치고 검사에 실패한 작업',
    'Aclaraciones omitidas con pruebas fallidas',
    'Fehlende Rückfragen bei fehlgeschlagenen Prüfungen',
    '漏问且断言失败数',
  ],
  'metric.unnecessaryQuestions': [
    'Questions on tasks without a required decision',
    '判断が不要なタスクでの質問数',
    '결정이 필요 없는 작업의 질문 수',
    'Preguntas en tareas sin decisión requerida',
    'Fragen bei Aufgaben ohne Entscheidungsbedarf',
    '无需决策的任务提问数',
  ],
  'metric.humanEscalations': [
    'Escalations to a person', '人への引き継ぎ回数', '사람에게 이관한 횟수',
    'Consultas trasladadas a una persona', 'An Menschen weitergeleitete Fragen', '升级人工次数',
  ],
  'metric.maxFileChurn': [
    'Most lines changed in one file', '単一ファイルの最大変更行数', '한 파일의 최대 변경 줄 수',
    'Máximo de líneas modificadas en un archivo', 'Meiste geänderte Zeilen je Datei', '单文件累计改动行数峰值',
  ],
  'metric.meanFilesPerTask': [
    'Mean files changed per task', 'タスクあたりの平均変更ファイル数', '작업당 평균 변경 파일 수',
    'Media de archivos modificados por tarea', 'Geänderte Dateien je Aufgabe im Mittel', '每题平均改动文件数',
  ],
  'metric.mergedPrs': [
    'Merged PRs', 'マージ済み PR 数', '병합된 PR',
    'PR fusionadas', 'Zusammengeführte PRs', '已合并 PR 数',
  ],
  'metric.reworkFixes': [
    'Tasks fixed in rework', '手直しで修正したタスク数', '재작업으로 수정한 작업',
    'Tareas corregidas al repetir', 'Bei der Nacharbeit behobene Aufgaben', '返工修复题数',
  ],
  'metric.reworkRounds': [
    'Rework rounds', '手直しの回数', '재작업 횟수',
    'Rondas de revisión', 'Nacharbeitsrunden', '返工轮数',
  ],
  'metric.oracleQuestions': [
    'Questions sent to the Oracle', 'Oracle への質問数', 'Oracle에 보낸 질문',
    'Preguntas enviadas al Oracle', 'Fragen an das Oracle', '发给 Oracle 的问题数',
  ],
  'metric.humanReplies': [
    'Human replies', '人による回答数', '사람의 답변',
    'Respuestas humanas', 'Menschliche Antworten', '人工答复次数',
  ],
  'metric.unmatchedFaults': [
    'Unmatched fault patterns', '一致しなかった障害パターン数', '일치하지 않는 결함 패턴',
    'Patrones de fallo sin coincidencias', 'Nicht gefundene Fehlermuster', '未匹配的故障模式数',
  ],
  'metric.faultErrors': [
    'Fault injection errors', '障害注入のエラー数', '결함 주입 오류',
    'Errores de inyección de fallos', 'Fehler bei der Fehlerinjektion', '故障注入错误数',
  ],
  'metric.trackedFilesDelta': [
    'Change in tracked files', '追跡ファイルの増減', '추적 파일 증감',
    'Cambio en archivos rastreados', 'Änderung der erfassten Dateianzahl', '跟踪文件数变化',
  ],
  'metric.activeMdLines': [
    'Active Markdown lines', '現行 Markdown の行数', '활성 Markdown 줄 수',
    'Líneas de Markdown activo', 'Aktive Markdown-Zeilen', '现行 Markdown 行数',
  ],
  'metric.specOrArchiveMdLines': [
    'Specification and archive lines', '仕様とアーカイブの行数', '명세 및 보관 문서 줄 수',
    'Líneas de especificaciones y archivos históricos', 'Zeilen in Spezifikationen und Archiven', '规范与归档行数',
  ],
  'metric.skillMdLines': [
    'Skill documentation lines', 'スキル文書の行数', '스킬 문서 줄 수',
    'Líneas de documentación de habilidades', 'Zeilen in Skill-Dokumenten', '技能文档行数',
  ],
  'metric.bareTodos': [
    'Unlinked TODOs', '未リンクの TODO', '연결되지 않은 TODO',
    'TODO sin enlace', 'Nicht verknüpfte TODOs', '未关联的 TODO',
  ],
  'metric.linkedTodos': [
    'Linked TODOs', 'リンク済み TODO', '연결된 TODO',
    'TODO enlazados', 'Verknüpfte TODOs', '已关联的 TODO',
  ],
  'metric.reviewNotes': [
    'Review notes', 'レビューメモ', '리뷰 메모',
    'Notas de revisión', 'Review-Notizen', '评审备注',
  ],
  'metric.commitTrailerCompliance': [
    'Commit trailer compliance', 'コミットトレーラー準拠率', '커밋 트레일러 준수율',
    'Cumplimiento de los tráileres del commit', 'Konformität der Commit-Trailer', '提交尾注合规率',
  ],

  // Figures
  pubTokenPerTask: [
    'Uncached tokens per scheduled task',
    '予定タスクあたりの非キャッシュトークン',
    '예정된 작업당 비캐시 토큰',
    'Tokens sin caché por tarea programada',
    'Nicht gecachte Token pro geplanter Aufgabe',
    '每道计划任务的未缓存 Token',
  ],
  pubDuration: [
    'Time per task', 'タスクあたりの時間', '작업당 시간',
    'Tiempo por tarea', 'Zeit pro Aufgabe', '每题耗时',
  ],
  pubDetails: [
    'Results by evaluation set', '評価セット別の結果', '평가 세트별 결과',
    'Resultados por conjunto de evaluación', 'Ergebnisse nach Testsammlung', '分评测集结果',
  ],
  pubCheckTitle: [
    'Independent verification', '独立した検証', '독립 검증',
    'Verificación independiente', 'Unabhängige Prüfung', '独立复验',
  ],
  pubSelection: [
    'Choose an evaluation set', '評価セットを選択', '평가 세트 선택',
    'Elegir conjunto de evaluación', 'Testsammlung wählen', '选择评测集',
  ],
  pubLens: [
    'Group results by', '集計軸', '결과 그룹 기준',
    'Agrupar resultados por', 'Ergebnisse gruppieren nach', '汇总维度',
  ],
  pubMethod: [
    'Each cell pools first attempts over all scheduled tasks, including tasks not reached.',
    '各セルは未到達分を含む予定タスク全体の初回合格率です。',
    '각 셀은 도달하지 못한 작업까지 포함해 예정된 모든 작업의 첫 시도 통과율을 집계합니다.',
    'Cada celda agrupa los primeros intentos de todas las tareas previstas, incluidas las no alcanzadas.',
    'Jede Zelle umfasst die Erstversuche aller geplanten Aufgaben, auch der nicht erreichten.',
    '每格汇总所有计划任务的首通率，包含未到达的任务。',
  ],
  pubAutomated: [
    'Auto-approvals', '自動承認', '자동 승인',
    'Aprobaciones automáticas', 'Automatische Freigaben', '自动放行',
  ],
  pubTableView: [
    'Show chart data', 'グラフのデータを表示', '차트 데이터 보기',
    'Mostrar datos del gráfico', 'Diagrammdaten anzeigen', '查看图表数据',
  ],
  pubTokensFactor: [
    'Token multiplier', 'トークン倍率', '토큰 배수',
    'Multiplicador de tokens', 'Token-Faktor', 'Token 倍率',
  ],
  pubTimeFactor: [
    'Time multiplier', '所要時間の倍率', '시간 배수',
    'Multiplicador de tiempo', 'Zeitfaktor', '耗时倍率',
  ],
  pubMedianNote: [
    'The two bars show mean token and time multipliers for runs with comparable epochs.',
    '2 本の棒は比較可能なエポックを持つ実行のトークンと時間の平均倍率です。',
    '두 막대는 에포크를 비교할 수 있는 실행의 토큰과 시간 평균 배수입니다.',
    'Las barras indican los multiplicadores medios de tokens y tiempo para ejecuciones con épocas comparables.',
    'Die Balken zeigen mittlere Token- und Zeitfaktoren der Läufe mit vergleichbaren Epochen.',
    '双柱分别表示有可比阶段的运行中，Token 与耗时倍率的均值。',
  ],
  pubTestNote: [
    'Exact two-sided McNemar test and paired bootstrap 95% interval. Differences are right minus left.',
    '両側正確 McNemar 検定と対応のあるブートストラップ 95% 区間です。差は右から左を引いた値です。',
    '양측 정확 McNemar 검정과 쌍체 부트스트랩 95% 구간입니다. 차이는 오른쪽에서 왼쪽을 뺀 값입니다.',
    'Prueba exacta bilateral de McNemar e intervalo del 95 % por bootstrap pareado. Diferencia de derecha ' +
      'menos izquierda.',
    'Exakter zweiseitiger McNemar-Test und gepaartes 95-%-Bootstrap-Intervall. Differenz rechts minus links.',
    '双侧精确 McNemar 检验与配对 Bootstrap 95% 区间，差值按右侧减左侧计算。',
  ],
  pubVerifyFallback: [
    'Select and copy the verification command below.',
    '以下の検証コマンドを選択してコピーしてください。',
    '아래 검증 명령을 선택하여 복사하세요.',
    'Selecciona y copia el comando de verificación.',
    'Prüfbefehl unten auswählen und kopieren.',
    '请选中并复制下方复验命令。',
  ],
  pubOpenRun: [
    'Show task matrix', 'タスク一覧を表示', '작업 매트릭스 보기',
    'Mostrar matriz de tareas', 'Aufgabenmatrix anzeigen', '查看逐题矩阵',
  ],

  // Decisions and branches
  escalationSwitch: [
    'Auto-approve escalations', 'エスカレーションの自動承認', '에스컬레이션 자동 승인',
    'Aprobar derivaciones automáticamente', 'Eskalationen automatisch freigeben', '自动放行升级请求',
  ],
  autoDecision: [
    'Automatically approved', '自動承認済み', '자동 승인됨',
    'Aprobación automática', 'Automatisch freigegeben', '已自动放行',
  ],
  autoCount: [
    'Automatic approvals', '自動承認件数', '자동 승인 횟수',
    'Aprobaciones automáticas', 'Automatische Freigaben', '自动放行次数',
  ],
  autoOn: ['On', 'オン', '켜짐', 'Activado', 'Ein', '开启'],
  autoOff: ['Off', 'オフ', '꺼짐', 'Desactivado', 'Aus', '关闭'],
  autoDetails: [
    'Review automatic approvals', '自動承認を確認', '자동 승인 검토',
    'Revisar aprobaciones automáticas', 'Automatische Freigaben prüfen', '复核自动放行记录',
  ],
  branchOrigin: ['Branched from', '分岐元', '분기 원본', 'Bifurcación de', 'Abgezweigt von', '分支来源'],
  branchOverride: [
    'Decision correction', '判断の修正', '결정 수정',
    'Corrección de la decisión', 'Korrigierte Entscheidung', '决策修正',
  ],
  branchNode: [
    'Restart task', '再開タスク', '재시작 작업',
    'Tarea de reinicio', 'Neustart bei Aufgabe', '续跑起点',
  ],
  branchApplied: [
    'Correction applied', '修正を適用済み', '수정 적용됨',
    'Corrección aplicada', 'Korrektur angewendet', '已应用修正',
  ],

  // Pivots and publication
  pivotTitle: [
    'First-pass rate by workflow', 'ワークフロー別の初回合格率', '워크플로별 첫 시도 통과율',
    'Aciertos al primer intento por flujo', 'Erstbestehensquote je Workflow', '各工作流首通率',
  ],
  pivotTrack: [
    'Workflow × Set', 'ワークフロー × 評価セット', '워크플로 × 평가 세트',
    'Flujo × Conjunto', 'Workflow × Set', '工作流 × 评测集',
  ],
  pivotModel: [
    'Workflow × Model', 'ワークフロー × モデル', '워크플로 × 모델',
    'Flujo × Modelo', 'Workflow × Modell', '工作流 × 模型',
  ],
  pivotProfile: [
    'Workflow × PO profile', 'ワークフロー × PO プロファイル', '워크플로 × PO 프로필',
    'Flujo × Perfil del PO', 'Workflow × PO-Profil', '工作流 × PO 画像',
  ],
  pivotHarness: [
    'Workflow × Harness', 'ワークフロー × ハーネス', '워크플로 × 하네스',
    'Flujo × Arnés', 'Workflow × Harness', '工作流 × 执行器',
  ],
  agentHarness: [
    'Agent harness', 'エージェントハーネス', '에이전트 하네스',
    'Arnés del agente', 'Agenten-Harness', 'Agent 执行器',
  ],
  harnessRuntime: [
    'Harness runtime', 'ハーネス実行環境', '하네스 런타임',
    'Entorno del arnés', 'Harness-Laufzeit', '执行器运行环境',
  ],
  pivotHelp: [
    'Rates pool scheduled tasks. A dash indicates no observations.',
    '予定された全タスクで集計します。ダッシュは観測なしを示します。',
    '계획된 전체 작업을 합산합니다. 대시는 관측값이 없음을 뜻합니다.',
    'Se agrupan todas las tareas previstas. Un guion indica que no hay datos.',
    'Die Quote umfasst alle geplanten Aufgaben. Ein Strich bedeutet, dass keine Daten vorliegen.',
    '按全部计划任务汇总。短横线表示没有观测数据。',
  ],
  siteExport: [
    'Export site', 'サイトを書き出す', '사이트 내보내기',
    'Exportar sitio', 'Website exportieren', '导出静态站',
  ],
  assetsExport: [
    'Export figures and tables', '図表を書き出す', '그림 및 표 내보내기',
    'Exportar gráficos y tablas', 'Grafiken und Tabellen exportieren', '导出图表',
  ],
  pubStudy: [
    'Benchmark results', 'ベンチマーク結果', '벤치마크 결과',
    'Resultados del estudio', 'Benchmark-Ergebnisse', '基准评测结果',
  ],
  pubRuns: ['Runs', '実行数', '실행 수', 'Ejecuciones', 'Läufe', '运行数'],
  pubTracks: ['Evaluation sets', '評価セット', '평가 세트', 'Conjuntos de evaluación', 'Bewertungssets', '评测集'],
  pubWorkflows: ['Workflows', 'ワークフロー', '워크플로', 'Flujos de trabajo', 'Workflows', '工作流'],
  pubWorkflow: ['Workflow', 'ワークフロー', '워크플로', 'Flujo de trabajo', 'Workflow', '工作流'],
  pubTask: ['Task', 'タスク', '작업', 'Tarea', 'Aufgabe', '任务'],
  pubEvidence: ['Run evidence', '実行の証跡', '실행 근거', 'Evidencias de ejecución', 'Laufnachweise', '运行证据'],
  pubVerify: [
    'Copy verification command', '検証コマンドをコピー', '검증 명령 복사',
    'Copiar comando de verificación', 'Prüfbefehl kopieren', '复制复验命令',
  ],
  pubCopied: ['Copied', 'コピーしました', '복사됨', 'Copiado', 'Kopiert', '已复制'],
  pubCopyHelp: [
    'Use the matching bundle and a trusted copy of the original evaluation set.',
    '対応するバンドルと信頼できる元の評価セットを使ってください。',
    '해당 번들과 신뢰할 수 있는 원본 평가 세트를 사용하세요.',
    'Usa el paquete correspondiente y una copia fiable del conjunto original.',
    'Verwende das passende Paket und eine geprüfte Kopie des ursprünglichen Sets.',
    '请使用对应的证据包和可信的原版评测集。',
  ],
  pubTheme: [
    'Switch theme', 'テーマを切り替える', '테마 전환',
    'Cambiar tema', 'Design wechseln', '切换主题',
  ],
  pubLanguage: ['Language', '言語', '언어', 'Idioma', 'Sprache', '语言'],
  pubToken: [
    'Uncached tokens', '未キャッシュトークン', '캐시되지 않은 토큰',
    'Tokens sin caché', 'Ungecachte Tokens', '未缓存 Token',
  ],
  pubRate: [
    'First-pass rate', '初回合格率', '첫 시도 통과율',
    'Aciertos al primer intento', 'Erstbestehensquote', '首通率',
  ],
  pubPassed: ['Passed', '合格', '통과', 'Superada', 'Bestanden', '通过'],
  pubFailed: ['Failed', '不合格', '실패', 'Fallida', 'Fehlgeschlagen', '失败'],
  pubDataMissing: [
    'No comparable observations', '比較可能なデータがありません', '비교 가능한 관측값 없음',
    'No hay observaciones comparables', 'Keine vergleichbaren Beobachtungen', '暂无可比较数据',
  ],
  pubSurviveHelp: [
    'Share of runs with a verified merge at each task.',
    '各タスクで検証済みのマージがあった実行の割合。',
    '각 작업에서 검증된 병합이 있는 실행 비율입니다.',
    'Proporción de ejecuciones con una integración verificada en cada tarea.',
    'Anteil der Läufe mit geprüftem Merge je Aufgabe.',
    '每道题有验证通过的合并记录的运行占比。',
  ],
  pubEvolutionHelp: [
    'Last epoch divided by the first. Lower values mean less growth.',
    '最終エポックと最初のエポックの比。低いほど増加が緩やかです。',
    '마지막 구간을 첫 구간으로 나눈 값입니다. 낮을수록 증가 폭이 작습니다.',
    'Última etapa dividida por la primera. Un valor menor indica menos crecimiento.',
    'Letzte geteilt durch erste Epoche. Kleinere Werte bedeuten geringeres Wachstum.',
    '末阶段与首阶段的比值，越低表示增长越少。',
  ],
  pubParetoHelp: [
    'Each point represents one workflow in one run. The upper left combines higher quality with lower cost.',
    '各点は 1 回の実行の 1 ワークフローです。左上ほど高品質かつ低コストです。',
    '각 점은 한 실행의 워크플로 하나입니다. 왼쪽 위일수록 품질이 높고 비용이 낮습니다.',
    'Cada punto representa un flujo en una ejecución. Arriba a la izquierda hay más calidad con menos coste.',
    'Jeder Punkt steht für einen Workflow in einem Lauf. Links oben liegen hohe Qualität und niedrige Kosten.',
    '每个点代表一场运行中的一个工作流。越靠左上，质量越高、成本越低。',
  ],
  pubAll: ['All sets', 'すべての評価セット', '전체 세트', 'Todos los conjuntos', 'Alle Sets', '全部评测集'],
  pubSkip: [
    'Skip to results', '結果に移動', '결과로 건너뛰기',
    'Ir a resultados', 'Zu den Ergebnissen springen', '跳至结果',
  ],

  // Analysis
  boardTitle: ['Leaderboard', '総合順位', '순위표', 'Clasificación', 'Rangliste', '总榜'],
  matchedSetup: [
    'Matched setup', '構成は一致', '설정 일치',
    'Configuración coincidente', 'Gleiche Konfiguration', '配置一致',
  ],
  mixedSetup: [
    'Mixed configurations', '構成が混在', '설정 혼합',
    'Configuraciones distintas', 'Gemischte Konfigurationen', '配置混合',
  ],
  meanSd: [
    'Mean ± standard deviation', '平均 ± 標準偏差', '평균 ± 표준편차',
    'Media ± desviación estándar', 'Mittelwert ± Standardabweichung', '均值 ± 标准差',
  ],
  proofTrust: ['Trust level', '信頼度', '신뢰 수준', 'Nivel de confianza', 'Vertrauensstufe', '可信等级'],
  pairedTests: ['Paired tests', '対応のある検定', '대응 검정', 'Pruebas pareadas', 'Gepaarte Tests', '配对检验'],
  matrixTitle: [
    'Task verdict matrix', 'タスク判定表', '작업 판정표',
    'Matriz de resultados por tarea', 'Aufgabenmatrix', '逐题判定矩阵',
  ],
  horizonSurvival: [
    'Horizon survival', 'タスク到達率', '작업 생존율',
    'Supervivencia por etapa', 'Verbleib im Verlauf', '长程存活率',
  ],
  maintenanceTax: [
    'Marginal maintenance tax', '限界保守コスト', '한계 유지 비용',
    'Coste marginal de mantenimiento', 'Marginaler Wartungsaufwand', '边际演进税率',
  ],
  uncachedFactor: [
    'Uncached tokens per task · last vs first epoch',
    'タスクごとの未キャッシュトークン · 最終期と初期の比',
    '작업당 미캐시 토큰 · 마지막 구간 / 첫 구간',
    'Tokens sin caché por tarea · última etapa frente a la primera',
    'Ungecachte Tokens je Aufgabe · letzte zu erster Etappe',
    '单题未缓存 Token · 末期与首期之比',
  ],
  timeFactor: [
    'Time per task · last vs first epoch',
    'タスクあたりの時間 · 最終期と初期の比',
    '작업당 시간 · 마지막과 첫 구간의 비율',
    'Tiempo por tarea · última etapa frente a la primera',
    'Zeit je Aufgabe · letzte zu erster Etappe',
    '单题耗时 · 末期与首期之比',
  ],
  blastRadius: [
    'Files touched per merge', 'マージごとの変更ファイル数', '병합당 변경 파일 수',
    'Archivos por fusión', 'Dateien je Merge', '每次合并触碰文件数',
  ],
  selfChurn: [
    'Self-rework churn', '自身の変更の手戻り率', '자체 재작업 비율',
    'Tasa de retrabajo propio', 'Eigene Nacharbeit', '自返工抖动指数',
  ],
  regCauses: [
    'Regression causality', '回帰の原因', '회귀 원인',
    'Causas de regresión', 'Regressionsursachen', '回归因果',
  ],
  regOrigin: ['Original task', '元のタスク', '원래 작업', 'Tarea original', 'Ursprungsaufgabe', '原始任务'],
  changedFiles: ['Changed files', '変更ファイル', '변경된 파일', 'Archivos modificados', 'Geänderte Dateien', '变更文件'],
  regCulprit: [
    'Breaking change', '原因の変更', '회귀 유발 변경',
    'Cambio causante', 'Auslösende Änderung', '破坏提交',
  ],
  acrossEpochs: ['Across epochs', '期間をまたぐ', '구간 간', 'Entre etapas', 'Etappenübergreifend', '跨阶段'],
  notReachedLabel: ['Not reached', '未到達', '미도달', 'Sin alcanzar', 'Nicht erreicht', '未到达'],
  paretoTitle: [
    'Quality × cost', '品質 × コスト', '품질 × 비용',
    'Calidad × coste', 'Qualität × Kosten', '质量 × 成本',
  ],
  taskOutcome: ['Task outcome', 'タスク結果', '작업 결과', 'Resultado de tarea', 'Aufgabenergebnis', '任务结果'],
  analysisTitle: [
    'Long-run evolution', '長期的な変化', '장기 변화',
    'Evolución a largo plazo', 'Langzeitentwicklung', '长程演化',
  ],
  taskTags: ['Tags', 'タグ', '태그', 'Etiquetas', 'Stichwörter', '标签'],
  analysisSample: [
    'Paired tasks', '対応タスク', '대응 작업',
    'Tareas emparejadas', 'Gepaarte Aufgaben', '配对任务数',
  ],

  // Provenance
  proofTitle: ['Provenance', '来歴', '출처', 'Procedencia', 'Herkunft', '证据溯源'],
  proofUnrecorded: [
    'Execution fingerprint unavailable', '実行時のフィンガープリントなし', '실행 지문 없음',
    'Huella de ejecución no disponible', 'Ausführungsfingerabdruck fehlt', '未记录执行指纹',
  ],
  official_unmodified: [
    'Official · unchanged', '公式 · 変更なし', '공식 · 변경 없음',
    'Oficial · sin cambios', 'Offiziell · unverändert', '官方原版',
  ],
  official_benchmark_custom_contender: [
    'Official benchmark · custom contender',
    '公式ベンチマーク · 独自の参加者',
    '공식 벤치마크 · 사용자 참가자',
    'Prueba oficial · participante personalizado',
    'Offizieller Benchmark · eigener Teilnehmer',
    '官方评测 · 自定义参评方',
  ],
  custom_or_modified: [
    'Custom or modified', '独自または変更あり', '사용자 정의 또는 변경됨',
    'Personalizado o modificado', 'Eigene oder geänderte Konfiguration', '自定义或有改动',
  ],
  proofEngine: ['Engine', 'エンジン', '엔진', 'Motor', 'Engine', '引擎'],
  proofEnvironment: [
    'Execution environment', '実行環境', '실행 환경',
    'Entorno de ejecución', 'Ausführungsumgebung', '执行环境',
  ],
  proofRelease: ['Release', 'リリース', '릴리스', 'Versión', 'Version', '发布版本'],
  proofConfig: [
    'Copy reproduction config', '再現用設定をコピー', '재현 설정 복사',
    'Copiar configuración de reproducción', 'Konfiguration zum Reproduzieren kopieren', '复制复现配置',
  ],
  proofDelta: ['Deviations', '相違点', '차이점', 'Desviaciones', 'Abweichungen', '偏离明细'],
  proofDigest: [
    'Verdict SHA-256', '判定の SHA-256', '판정 SHA-256',
    'SHA-256 del veredicto', 'SHA-256 des Ergebnisses', '判定 SHA-256',
  ],
  proofLayer: ['Layer', 'レイヤー', '계층', 'Capa', 'Ebene', '配置层'],
  proofSet: ['Evaluation set', '評価セット', '평가 세트', 'Conjunto de evaluación', 'Evaluationsset', '评测集'],
  proofParent: ['Cloned from', '複製元', '복제 원본', 'Clonado de', 'Geklont aus', '克隆自'],
  proofForensics: [
    'Offline forensic signals', 'オフライン調査の検出結果', '오프라인 감사 신호',
    'Señales de auditoría sin conexión', 'Offline-Prüfsignale', '离线取证信号',
  ],
  proofDeleted: [
    'Baseline tests deleted', '削除された初期テスト', '삭제된 기준 테스트',
    'Pruebas base eliminadas', 'Gelöschte Basistests', '删除的基线测试',
  ],
  proofWeakened: [
    'New skip markers', '追加されたスキップ指定', '추가된 건너뛰기 표시',
    'Nuevas marcas de omisión', 'Neue Überspringen-Markierungen', '新增跳过标记',
  ],
  proofBoundary: [
    'Boundary attempts', '境界外へのアクセス試行', '경계 이탈 시도',
    'Intentos fuera de los límites', 'Zugriffsversuche außerhalb der Grenzen', '越界尝试',
  ],
  proofNetwork: [
    'Network attempts', 'ネットワーク接続試行', '네트워크 연결 시도',
    'Intentos de red', 'Netzwerkversuche', '联网尝试',
  ],
  proofTrace: [
    'Traces available', '記録の有無', '사용 가능한 추적 기록',
    'Trazas disponibles', 'Verfügbare Protokolle', '轨迹覆盖',
  ],
  proofFiles: [
    'Protected files matched', '保護ファイルの一致', '일치한 보호 파일',
    'Archivos protegidos coincidentes', 'Unveränderte geschützte Dateien', '受保护文件一致',
  ],
  proofBlind: [
    'Blind review', 'ブラインドレビュー', '블라인드 검토',
    'Revisión a ciegas', 'Verblindete Prüfung', '盲审模式',
  ],
  proofReveal: [
    'Reveal workflows', 'ワークフローを表示', '워크플로 공개',
    'Revelar flujos', 'Workflows aufdecken', '揭示工作流',
  ],
  proofAlias: ['Entry {n}', '候補 {n}', '참가 {n}', 'Participante {n}', 'Teilnehmer {n}', '参评方 {n}'],
  proofExpected: ['Expected', '期待値', '예상값', 'Esperado', 'Erwartet', '预期值'],
  proofActual: ['Observed', '実測値', '관측값', 'Observado', 'Beobachtet', '实测值'],
  proofTaskMap: [
    'Task commits', 'タスクのコミット', '작업 커밋',
    'Commits por tarea', 'Aufgaben-Commits', '逐题提交',
  ],
  proofBasis: [
    'Execution fingerprint', '実行時の指紋', '실행 지문',
    'Huella de ejecución', 'Ausführungsfingerabdruck', '执行指纹',
  ],
} as const satisfies Record<string, Translation>;

function column<I extends number>(index: I) {
  return Object.fromEntries(Object.entries(terms).map(([key, row]) => [key, row[index]])) as {
    [K in keyof typeof terms]: typeof terms[K][I]
  };
}

export const shared = {
  en: column(0), ja: column(1), ko: column(2), es: column(3), de: column(4), 'zh-CN': column(5),
} satisfies Record<Locale, unknown>;
