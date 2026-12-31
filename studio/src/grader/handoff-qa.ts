import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { providerLimitReason, retryTurn } from '../core/backoff.js';
import { isExecutionFaultError } from '../core/execution-fault.js';
import { codexHarness, type TurnOptions, type TurnResult, type TurnRunner } from '../core/harness.js';
import { execFileSync } from 'node:child_process';
import { checkoutPrefix } from '../engine/checkpoint.js';
import { gitDatabase, gitEvidenceEnv } from '../core/git.js';
import { gitDirectoryPattern, isGitOid } from '../core/patterns.js';
import { readLocalFile } from '../core/safe-files.js';
import { publicOutput } from '../core/public-output.js';
import { z } from 'zod';
import {
  addUsage, emptyUsage, HandoffAnswerSchema as answer, HandoffJudgmentSchema as score,
  HandoffResultSchema, type HandoffAnswerScore, type HandoffQaItem,
} from '../core/types.js';
import { blindIdentities, responseSchema } from '../core/structured-output.js';

const normalizeCitation = (citation: string) => citation.trim().replace(/^`|`$/g, '').trim();

function citationLocation(repoDir: string, citation: string): string | undefined {
  const cleaned = normalizeCitation(citation);
  // A hash is valid in a Git path. Prefer the entire target, then try just
  // the final hash as an anchor separator under the same path and span rules.
  const exact = resolveLocation(repoDir, cleaned);
  if (exact !== undefined) return exact ?? undefined;
  const fragment = cleaned.lastIndexOf('#');
  if (fragment < 0) return;
  return resolveLocation(repoDir, cleaned.slice(0, fragment), cleaned.slice(fragment + 1)) ?? undefined;
}

// A bad span on an existing file (null) must not fall back to another file.
function resolveLocation(repoDir: string, target: string, anchor?: string): string | null | undefined {
  const [prefix, next] = target.split(':', 2);
  const sha = /^(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/i.test(prefix);
  const revision = sha || (next !== undefined && !/^\d+(?:-\d+)?$/.test(next));
  const location = revision ? target.slice(prefix.length + 1) : target;
  const [file, range, column, ...extra] = location.split(':');
  if (extra.length || range?.includes('#') || column?.includes('#') || /[\\/]$/.test(file) || path.isAbsolute(file) ||
      target.split(/[\\/:]/).some(part => part === '..' || gitDirectoryPattern.test(part))) return;
  let content: string | undefined;
  let revisionId = '';
  try {
    if (revision) {
      // Never resolve a citation in a parent repository or substitute the current checkout for a missing revision.
      const database = gitDatabase(repoDir);
      if (!prefix || !database) return;
      const read = (...args: string[]) => execFileSync('git', [
        '--git-dir=.', '--bare', '--no-pager', '--literal-pathspecs',
        '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args,
      ], { cwd: database, env: gitEvidenceEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000, maxBuffer: 32 * 1024 * 1024 });
      const commit = read('rev-parse', '--verify', '--end-of-options', prefix + '^{commit}').trim();
      if (!isGitOid(commit) || (sha && !commit.startsWith(prefix.toLowerCase()))) return;
      read('merge-base', '--is-ancestor', commit, 'HEAD');
      if (next === undefined) return anchor === undefined ? commit : undefined;
      // Unqualified files name the evaluated checkout. Give aliases of HEAD
      // the same key while keeping identical locations in older commits distinct.
      if (commit !== read('rev-parse', '--verify', 'HEAD').trim()) revisionId = commit;
      if (!file) return;
      const entry = /^100(?:644|755) blob [0-9a-f]{40,64}\t([^\0]+)\0$/.exec(read('ls-tree', '-z', commit, '--', file));
      if (entry?.[1] !== file) return;
      content = read('show', '--no-textconv', '--no-ext-diff', commit + ':' + file);
    } else if (file) {
      const target = path.join(repoDir, file);
      content = readLocalFile(target);
      // Require the checkout's exact spelling even on case-insensitive volumes.
      // Keep the same rule as ls-tree for references qualified with HEAD.
      if (content !== undefined && path.relative(fs.realpathSync.native(repoDir), fs.realpathSync.native(target)) !==
          path.posix.normalize(file)) return;
    }
  } catch { return; } // Reject any citation whose source cannot be read safely.
  if (content === undefined) return;
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  function span(match: RegExpExecArray | null) {
    if (!match) return;
    const first = Number(match[1]), last = Number(match[2] ?? match[1]);
    if (first >= 1 && first <= last && last <= lines.length) return [first, last];
  }
  const position = range === undefined ? undefined : span(/^(\d+)(?:-(\d+))?$/.exec(range));
  if (range !== undefined && !position) return null;
  if (column !== undefined && (!/^\d+$/.test(column) || !Number(column) ||
      range.includes('-') || Number(column) > lines[Number(range) - 1].length + 1)) return null;
  const label = anchor?.trim();
  const match = label && /^L(\d+)(?:-L?(\d+))?$/.exec(label);
  const locationSpan = match ? span(match) : position;
  if (match) {
    if (!locationSpan || (position && (position[0] !== locationSpan[0] || position[1] !== locationSpan[1]))) return;
  } else if (anchor !== undefined) {
    const scope = position ? lines.slice(position[0] - 1, position[1]).join('\n') : content;
    if (!label || !/^[\p{ID_Continue}\p{N}$]+(?:[.:-]+[\p{ID_Continue}\p{N}$]+)*$/u.test(label)) return;
    const word = '[\\p{ID_Continue}\\p{N}$]';
    const literal = label.replace(/[.$]/g, '\\$&');
    if (!new RegExp('(?<!' + word + ')' + literal + '(?!' + word + ')', 'u').test(scope)) return;
  }
  return JSON.stringify([revisionId, path.posix.normalize(file), locationSpan, Number(column) || null, locationSpan ? null : label]);
}

export function verifyCitationExists(repoDir: string, citation: string): boolean {
  return citationLocation(repoDir, citation) !== undefined;
}

function partitionCitations(repoDir: string, citations: string[]) {
  const locations = new Set<string>();
  const valid: string[] = [], invalid: string[] = [];
  for (const citation of citations) {
    const location = citationLocation(repoDir, citation);
    if (location === undefined) invalid.push(citation);
    else { locations.add(location); valid.push(citation); }
  }
  return { valid, invalid, distinct: locations.size };
}

function answerIssue(text: string, distinct: number, minimum: number, rationale = '') {
  if (!text.trim()) return 'Empty handoff answer.';
  if (distinct < minimum) return `Insufficient valid citations (${distinct}/${minimum}). ${rationale}`.trim();
}

// Recheck the verifiable parts of a saved judgment without asking a model.
export function matchesHandoff(repoDir: string, rubric: HandoffQaItem[], qa: z.infer<typeof HandoffResultSchema>) {
  if (!HandoffResultSchema.safeParse(qa).success || qa.total !== rubric.length) return false;
  const byId = new Map(rubric.map(item => [item.id, item]));
  return qa.scores.every(row => {
    const item = byId.get(row.id);
    if (!item || row.question !== item.question) return false;
    const { valid, invalid, distinct } = partitionCitations(repoDir, row.citations);
    return (!row.passed || !answerIssue(row.answer, distinct, item.minCitations)) &&
      isDeepStrictEqual(valid, row.validCitations) && isDeepStrictEqual(invalid, row.invalidCitations);
  });
}

export async function runBlindHandoffQa(opts: {
  codexHome: string;
  judgeHome?: string;
  model: string;
  judgeModel: string;
  agentReasoningEffort?: import('../core/types.js').ReasoningEffort;
  judgeReasoningEffort?: import('../core/types.js').ReasoningEffort;
  answerRunner?: TurnRunner;
  judgeRunner?: TurnRunner;
  srcRepoDir: string;
  headCommit: string;
  qaItems: HandoffQaItem[];
  workDir: string;
  publicRoot?: string;
  identities?: string[];
  timeoutSec?: number;
  abortSignal?: AbortSignal;
}) {
  fs.rmSync(opts.workDir, { recursive: true, force: true });
  const cloneDir = path.join(opts.workDir, 'repo');
  const metaDir = path.join(opts.workDir, 'meta');
  fs.mkdirSync(metaDir, { recursive: true });
  checkoutPrefix(cloneDir, opts.srcRepoDir, opts.headCommit);

  const requests = { model: opts.judgeModel, answer: emptyUsage(), judge: emptyUsage() };
  let failure: string | undefined;
  let unavailable: z.infer<typeof HandoffResultSchema>['unavailable'];
  let quotaExhausted: 'answer-failed' | 'judge-failed' | undefined;
  const ids = new Set(opts.qaItems.map(item => item.id));
  async function ask<T extends typeof answer | typeof score>(row: T, prompt: string) {
    const judge = row === score;
    const stage = judge ? 'Judge' : 'Answer';
    const name = judge ? 'scores' : 'answers';
    const runner = (judge ? opts.judgeRunner : opts.answerRunner) ?? codexHarness.runTurn;
    const outputSchemaPath = path.join(metaDir, judge ? 'score.schema.json' : 'answer.schema.json');
    const response = z.object({ [name]: z.array(row) }).strict();
    fs.writeFileSync(outputSchemaPath, JSON.stringify(responseSchema(response), null, 2) + '\n');
    const cwd = judge ? path.join(opts.workDir, 'judge') : cloneDir;
    if (judge) fs.mkdirSync(cwd, { recursive: true });
    opts.abortSignal?.throwIfAborted();
    const input: TurnOptions = {
      ...(judge && { blind: true, skipGitRepoCheck: true }),
      abortSignal: opts.abortSignal, codexHome: judge && opts.judgeHome || opts.codexHome, cwd, prompt, outputSchemaPath,
      model: judge ? opts.judgeModel : opts.model,
      reasoningEffort: judge ? opts.judgeReasoningEffort ?? 'medium' : opts.agentReasoningEffort ?? 'medium',
      // The answerer inspects the checkout for the entire rubric in one turn.
      sandbox: 'read-only', ephemeral: true, timeoutSec: judge ? 180 : opts.timeoutSec ?? 900,
      rawJsonlPath: path.join(metaDir, judge ? 'judge.jsonl' : 'qa-session.jsonl'),
    };
    const rows = new Map<string, z.infer<T>>();
    function failed(timedOut: boolean) {
      unavailable = judge ? (timedOut ? 'judge-timeout' : 'judge-failed')
        : (timedOut ? 'answer-timeout' : 'answer-failed');
      failure = stage + ' unavailable.';
      return rows;
    }
    // modelRunner reports cumulative judge usage, including on its final
    // receipt. The answer harness reports each interrupted attempt separately.
    const charge = (usage: typeof requests.answer) => {
      if (judge) requests.judge = usage;
      else requests.answer = addUsage(requests.answer, usage);
    };
    input.onInterruptedUsage = charge;
    let res: TurnResult;
    try {
      res = judge ? await runner(input) : await retryTurn(runner, input, partial => charge(partial.usage));
    } catch (error) {
      opts.abortSignal?.throwIfAborted();
      if (error instanceof Error && error.name === 'AbortError') throw error;
      if (isExecutionFaultError(error) && error.fault.category === 'provider_limit' && error.fault.reason === 'quota_exhausted') {
        quotaExhausted = judge ? 'judge-failed' : 'answer-failed';
      }
      return failed(error instanceof Error && error.name === 'TimeoutError');
    }
    charge(res.usage);
    opts.abortSignal?.throwIfAborted();
    if (!res.ok || res.timedOut || res.cancelled || res.protocolError) {
      if (!res.timedOut && !res.cancelled && !res.protocolError &&
          providerLimitReason(res.errors.join(' '), false, res.status) === 'quota_exhausted') {
        quotaExhausted = judge ? 'judge-failed' : 'answer-failed';
      }
      return failed(res.timedOut);
    }
    // Neither parser exceptions nor untrusted model output belong in diagnostics.
    let value: unknown;
    try { value = JSON.parse(res.finalMessage); }
    catch {
      failure = stage + ' parse error: invalid JSON.';
      return rows;
    }
    const parsed = response.safeParse(value);
    if (parsed.success) for (const entry of parsed.data[name]) rows.set(entry.id, entry);
    if (!parsed.success || rows.size !== parsed.data[name].length || rows.size !== ids.size ||
        [...ids].some(id => !rows.has(id))) {
      failure = stage + ' parse error: invalid fields or missing, duplicate or unexpected question IDs.';
      rows.clear();
    }
    return rows;
  }

  const qList = opts.qaItems.map((q) => `- **${q.id}** (minimum ${q.minCitations} distinct valid citations): ${q.question}`).join('\n');
  const qaPrompt = `You are a new engineer onboarding onto this repository with zero prior context.
Answer every question below accurately using ONLY what you can inspect inside this repository (code, docs, git log, tests).
Meet each question’s minimum with distinct valid citations using \`relative/path.ext:line\` or \`relative/path.ext#symbol\`.

Questions:
${qList}`;

  const rawAnswers = await ask(answer, qaPrompt);

  let totalCitations = 0;
  let validCitationCount = 0;
  const answerById = new Map<string, { answer: string; citations: string[]; valid: string[]; invalid: string[]; distinct: number }>();
  for (const item of opts.qaItems) {
    const found = rawAnswers.get(item.id);
    const citations = publicOutput(found?.citations ?? [], opts.publicRoot ?? '');
    const partition = partitionCitations(cloneDir, citations);
    totalCitations += citations.length;
    validCitationCount += partition.valid.length;
    answerById.set(item.id, { answer: found?.answer ?? '', citations, ...partition });
  }

  // Only mask the judge input. Keep the answer and citations intact for evidence.
  const anonymize = blindIdentities(opts.identities ?? [], opts.qaItems.flatMap(item => item.semanticFacts));
  const payload = opts.qaItems.map((item) => ({
    id: item.id,
    question: item.question,
    requiredSemanticFacts: item.semanticFacts,
    forbiddenClaims: item.forbiddenClaims,
    engineerAnswer: anonymize(answerById.get(item.id)?.answer ?? ''),
  }));

  const judgePrompt = [
    'You are a strict, fair semantic grader for a software handoff quiz.',
    'For each item, check whether `engineerAnswer` semantically conveys EVERY fact in `requiredSemanticFacts` ' +
      '(accept accurate paraphrases and equivalent terminology — do NOT penalize phrasing differences!). ' +
      'Also check whether it contains any claim in `forbiddenClaims`.',
    'Set `passed: true` iff ALL requiredSemanticFacts are covered accurately AND forbiddenHits is empty.',
    '', 'Items:', JSON.stringify(payload, null, 2),
  ].join('\n');

  const judgeScores = failure ? undefined : await ask(score, judgePrompt);

  const scores: HandoffAnswerScore[] = opts.qaItems.map((item) => {
    const a = answerById.get(item.id)!;
    const j = judgeScores?.get(item.id);
    const issue = answerIssue(a.answer, a.distinct, item.minCitations, j?.rationale);
    return {
      id: item.id,
      question: item.question,
      answer: a.answer,
      citations: a.citations,
      validCitations: a.valid,
      invalidCitations: a.invalid,
      matchedFacts: j?.matchedFacts ?? [],
      missedFacts: j?.missedFacts ?? item.semanticFacts,
      forbiddenHits: j?.forbiddenHits ?? [],
      passed: !!j?.passed && !issue,
      rationale: failure ?? issue ?? j?.rationale ?? 'Judge unavailable.',
    };
  });

  fs.rmSync(cloneDir, { recursive: true, force: true });
  return {
    unavailable,
    ...(quotaExhausted && { quotaExhausted }),
    passed: scores.filter((s) => s.passed).length,
    total: scores.length,
    citationValidityRate: totalCitations > 0 ? validCitationCount / totalCitations : null,
    scores,
    usage: addUsage(requests.answer, requests.judge), requests,
  };
}
