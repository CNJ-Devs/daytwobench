import { trackLabel } from '../../../src/core/track-identity';
import { useI18n } from '@/i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, ArrowLeft, Check, ChevronRight, CircleCheck, CircleDot, Clock3, FileDiff, GitBranch, GitCommitHorizontal,
  GitMerge, GitPullRequest, History, MessageSquare, X,
} from 'lucide-react';
import { ArmAvatar, HalfCapsuleReturn } from '@/components/AnchorPrimitives';
import {
  active, clearForgeBoard, clearNavSource, hasRunReturnSource, href, navigate, returnToSourceRun,
  runLink, runRevision, runUrl, useQuery, useResource,
} from '@/lib/client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Choice, Disclosure, ErrorNote, Loading, Markdown, Placeholder, RunPicker, Sha, Status } from '@/components/shared';
import { columnLabels } from '../../../src/grader/metric-model.js';
import type { ForgeComment, ForgeData, Issue, PullRequest, RunState } from '@/types';

const clearSource = { file: null, line: null, sha: null };
const resetBoard = clearForgeBoard;
const showPR = (n: number) => navigate({ ...clearSource, view: 'prs', issue: null, pr: n, diff: null });
const showIssue = (n: number) => navigate({ ...clearSource, view: 'issues', filter: null, issue: n, pr: null, diff: null });

export function Forge({ run, runs }: { run: RunState; runs: RunState[] }) {
  const { t, num } = useI18n();
  const query = useQuery();
  const arms = Object.values(run.arms);
  // Older board links can select an item on the first arm implicitly.
  const itemLink = ['pr', 'issue', 'diff', 'file', 'sha', 'view', 'filter'].some(key => query.has(key));
  if (!query.get('arm') && !itemLink) {
    const workspaces = [run, ...runs.filter(r => r.runId !== run.runId)].flatMap(r => {
      const entries = Object.values(r.arms);
      const names = columnLabels(entries);
      return entries.map(a => <Workspace key={r.runId + '/' + a.armId} run={r} id={a.armId} name={names.get(a.armId)!} />);
    });
    return <div className="page">
      <div className="page-heading"><div className="heading-cluster"><h1>{t('forge')}</h1>
        <span className="counter">{num(workspaces.length)}</span></div><RunPicker runs={runs} run={run} /></div>
      <div className="workspace-grid">{workspaces}</div>
    </div>;
  }
  const arm = query.has('arm') ? arms.find(a => a.armId === query.get('arm')) : arms[0];
  return <Board run={run} runs={runs} arm={arm} labels={columnLabels(arms)} />;
}

function Workspace({ run, id, name }: { run: RunState; id: string; name: string }) {
  const { t, num, statusLabel } = useI18n();
  const ref = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin: '300px' });
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  const board = useResource<ForgeData>(visible ? runUrl(run.runId) + '/forge/' + id : undefined,
    { revision: runRevision(run), interval: active(run) ? 6000 : 0 });
  const { data } = board;
  const arm = run.arms[id];
  const count = (items: { state: string }[], state: string) => num(items.filter(item => item.state === state).length);
  return <button ref={ref} className="panel workspace-card" type="button"
    onClick={() => {
      navigate({ ...resetBoard, ...clearNavSource, run: run.runId, arm: id });
      window.scrollTo({ top: 0, behavior: 'instant' });
    }}>
    <span className="row"><ArmAvatar id={id} name={name} /><strong>{name}</strong>
      <Status value={arm.status} pauseReason={arm.pauseReason} /></span>
    <strong>{trackLabel(run)}</strong><span>{run.meta?.name || run.runId}</span>
    <span className="workspace-counts">{data ? <>
      <span><GitPullRequest aria-hidden="true" />{t('prs')}</span>
      <span>{['open', 'merged', 'closed'].map(state => <span key={state}>{count(data.pullRequests, state)} {statusLabel(state)}</span>)}</span>
      <span><CircleDot aria-hidden="true" />{t('issues')}</span>
      <span>{['open', 'closed'].map(state => <span key={state}>{count(data.issues, state)} {statusLabel(state)}</span>)}</span>
    </> : board.error ? t('missing') : t('spinner')}</span>
  </button>;
}

function Board({ run, runs, arm, labels }: {
  run: RunState; runs: RunState[]; arm?: RunState['arms'][string]; labels: Map<string, string>;
}) {
  const { t, date, num, statusLabel } = useI18n();
  const query = useQuery();
  const name = run.meta?.name || run.runId;
  const url = arm && runUrl(run.runId) + '/forge/' + arm.armId;
  const board = useResource<ForgeData>(url, { revision: runRevision(run), interval: active(run) ? 6000 : 0 });
  const view = (query.get('view') === 'issues' || (!query.has('view') && query.has('issue'))) ? 'issues' : 'prs';
  const data = board.data;
  const prs = [...(data?.pullRequests ?? [])].reverse();
  const filter = ['open', 'closed'].find(status => query.get('filter') === status) ?? 'all';
  const issues = [...(data?.issues ?? [])].reverse().filter(i => filter === 'all' || filter === i.state);
  const pr = query.has('pr') ? prs.find(p => String(p.number) === query.get('pr')) : prs[0];
  const issue = query.has('issue') ? data?.issues.find(i => String(i.id) === query.get('issue')) : issues[0];
  return <div className="page">
    <header className="panel workspace-header">
      <div className="detail-top">
        <Button size="icon-sm" variant="ghost" aria-label={t('backToForge')} title={t('backToForge')}
          onClick={() => navigate({ ...resetBoard, ...clearNavSource, arm: null })}><ArrowLeft /></Button>
        <h1 title={trackLabel(run)}>{trackLabel(run)}</h1>
        {arm && <Status value={arm.status} pauseReason={arm.pauseReason} />}
        {hasRunReturnSource(query) && <HalfCapsuleReturn label={t('returnToRun', { name })} title={name}
          icon={<Activity size={16} />} onClick={() => returnToSourceRun(run.runId)} />}
      </div>
      <div className="repo-meta">
        {arm && <ArmAvatar id={arm.armId} name={labels.get(arm.armId)!} />}
        <strong>{arm && labels.get(arm.armId)}</strong><code>{name}</code>
        {pr && <code><GitBranch size={14} aria-hidden="true" /> {pr.baseBranch}</code>}
        <RunPicker runs={runs} run={run} onChange={id => {
          const target = runs.find(r => r.runId === id);
          if (!target) return;
          const nextArm = arm && Object.hasOwn(target.arms, arm.armId) ? arm.armId : Object.keys(target.arms)[0];
          navigate({ ...runLink(id), arm: nextArm ?? null });
        }} />
        <div className="arm-picker"><Choice label={t('forgeArm')} value={arm?.armId ?? ''} icon={GitBranch}
          options={Array.from(labels, ([value, label]) => ({ value, label }))}
          onChange={id => navigate({ ...resetBoard, arm: id })} /></div>
      </div>
    </header>
    {!arm && <ErrorNote message={t('error.armMissing')} />}
    {board.error && <ErrorNote message={board.error} retry={board.refresh} />}
    {board.loading && <Loading />}
    {data && arm && url && <section className="panel forge">
      <Tabs value={view} onValueChange={value => navigate({ ...resetBoard, view: value })}>
        <div className="forge-toolbar">
          <TabsList variant="line" aria-label={t('repository')}>
            <TabsTrigger value="prs"><GitPullRequest aria-hidden="true" />{t('prs')} <span className="counter">{num(prs.length)}</span></TabsTrigger>
            <TabsTrigger value="issues"><CircleDot aria-hidden="true" />{t('issues')} <span className="counter">{num(data.issues.length)}</span></TabsTrigger>
          </TabsList>
          <Sheet>
            <SheetTrigger asChild><Button variant="ghost" size="sm">
              <History aria-hidden="true" />
              {t(data.commits.length === 1 ? 'oneCommit' : 'commits', { count: num(data.commits.length) })}</Button></SheetTrigger>
            <SheetContent className="history-sheet"><SheetHeader><SheetTitle>{t('history')}</SheetTitle>
              <SheetDescription>{trackLabel(run)} · {labels.get(arm.armId)}</SheetDescription>
            </SheetHeader><ol className="timeline">{data.commits.map(c => {
              const linked = prs.find(p => p.mergeCommitSha === c.sha || p.headSha === c.sha);
              return <li key={c.sha}>{c.parents.length > 1 ? <GitMerge aria-hidden="true" /> : <GitCommitHorizontal aria-hidden="true" />}
                <div className="row"><Sha sha={c.sha} /><time>{date(c.createdAt)}</time></div>
                <strong>{c.subject}</strong>
                {c.body && <pre className="commit-body">{c.body}</pre>}
                {linked && <Badge variant="outline">{t('prNumber', { number: linked.number })}</Badge>}
              </li>;
            })}</ol></SheetContent>
          </Sheet>
        </div>
        <TabsContent value="prs">
          {!prs.length && !query.has('pr') ? <Placeholder title={t('noPRs')} icon={GitPullRequest}
            detail={t('noPRsHint')} /> :
            <div className="board-grid">
              <div className="board-index" aria-label={t('prList')}>
                {prs.map(p => <button key={p.number} type="button" className="board-entry"
                  aria-pressed={pr?.number === p.number} onClick={() => showPR(p.number)}>
                  <div className="row"><code>#{p.number} {p.taskId && '· ' + p.taskId}</code><Status value={p.state} /></div>
                  <strong>{p.title}</strong>
                  <div className="row sub"><CheckSummary pr={p} /><Diffstat pr={p} /></div>
                </button>)}
              </div>
              {pr ? <PRDetail key={url + pr.number} pr={pr} url={url} refresh={board.refresh} /> :
                <ErrorNote message={t('error.diffMissing')} />}
            </div>}
        </TabsContent>
        <TabsContent value="issues">
          <div className="board-grid">
            <div className="board-index">
              <div className="filter-bar">
                <ToggleGroup type="single" value={filter} size="sm" aria-label={t('issueState')} onValueChange={value => {
                  if (value) navigate({ filter: value === 'all' ? null : value, issue: null });
                }}>{['all', 'open', 'closed'].map(state =>
                  <ToggleGroupItem key={state} value={state}>{state === 'all' ? t('all') : statusLabel(state)}</ToggleGroupItem>)}</ToggleGroup>
              </div>
              {issues.map(i => <button type="button" key={i.id} className="board-entry" aria-pressed={issue?.id === i.id}
                onClick={() => navigate({ issue: i.id })}>
                <div className="row"><code>#{i.id}</code><Status value={i.state} /></div>
                <strong>{i.title}</strong><Labels issue={i} />
              </button>)}
            </div>
            {issue ? <IssueDetail key={url + issue.id} issue={issue} prs={prs} run={run.runId} arm={arm.armId} /> :
              query.has('issue') ? <ErrorNote message={t('issues') + ' · ' + t('missing')} /> :
              <Placeholder icon={CircleCheck} title={filter === 'all' ? t('noIssues') : t(filter === 'open' ? 'noOpen' : 'noClosed')}
                detail={filter === 'all' ? t('noTickets') : t('changeFilter')} />}
          </div>
        </TabsContent>
      </Tabs>
    </section>}
  </div>;
}

function CheckSummary({ pr }: { pr: PullRequest }) {
  const { t } = useI18n();
  const passed = pr.checks.filter(c => c.passed).length;
  const Icon = !pr.checks.length ? Clock3 : passed === pr.checks.length ? Check : X;
  return <span className="check-result" data-state={!pr.checks.length ? 'pending' : passed === pr.checks.length ? 'pass' : 'fail'}>
    <Icon aria-hidden="true" />{pr.checks.length ?
      t(pr.checks.length === 1 ? 'oneCheck' : 'checks', { passed, total: pr.checks.length }) : t('awaitChecks')}
  </span>;
}

function Diffstat({ pr }: { pr: PullRequest }) {
  const { num } = useI18n();
  return <span className="stat"><span>+{num(pr.diffstat.additions)}</span><span>−{num(pr.diffstat.deletions)}</span></span>;
}

function PRDetail({ pr, url, refresh }: { pr: PullRequest; url: string; refresh: () => void }) {
  const { t, date, duration, num } = useI18n();
  const query = useQuery();
  const description = pr.body.replace(/^(?:closes|fixes|refs)\s+#(\d+)\.?[ \t]*$/gim,
    (line, id) => pr.linkedIssues.includes(Number(id)) ? '' : line).trim();
  const expanded = query.get('diff') === '1';
  const sha = query.get('sha');
  const side = sha && sha === pr.headSha ? 'head' : sha && sha === pr.baseSha ? 'base' : undefined;
  const stale = sha !== null && !side;
  const diff = useResource<{ diff: string; baseSha: string; headSha: string }>(expanded && !stale && pr.baseSha && pr.headSha ? `${url}/pr/${pr.number}/diff` : undefined,
    { revision: pr.baseSha + ':' + pr.headSha });
  const mismatch = diff.data && (diff.data.baseSha !== pr.baseSha || diff.data.headSha !== pr.headSha);
  useEffect(() => {
    if (mismatch) refresh();
  }, [mismatch, refresh]);
  if (stale) return <ErrorNote message={t('error.diffMissing')} />;
  return <article className="item-detail">
    <div className="item-header">
      <h2>{pr.title} <span>#{pr.number}</span></h2>
      <div className="meta"><Status value={pr.state} />
        <code>{pr.headBranch}</code><ArrowLeft className="reverse" aria-label={t('into')} /><code>{pr.baseBranch}</code>
        <time>{date(pr.mergedAt ?? pr.createdAt)}</time>
      </div>
    </div>
    <div className="section-body">
      {description ? <Markdown text={description} /> : !pr.linkedIssues.length && <p>{t('noDescription')}</p>}
      {pr.linkedIssues.length > 0 && <div className="links">{pr.linkedIssues.map(id =>
        <Button key={id} variant="outline" size="sm" onClick={() => showIssue(id)}><CircleDot aria-hidden="true" />
          {t(pr.closingIssues.includes(id) ? 'closes' : 'refs', { id })}<ChevronRight aria-hidden="true" />
        </Button>)}</div>}
    </div>
    <div className="pr-proof">
      <div><span>{t('head')}</span>{pr.headSha ? <Sha sha={pr.headSha} /> : t('draft')}</div>
      {pr.mergeCommitSha && <div><span>{t('merge')}</span><Sha sha={pr.mergeCommitSha} /></div>}
    </div>
    <Disclosure title={t('hostChecks')} extra={<CheckSummary pr={pr} />}>
      {pr.checks.length ? pr.checks.map((check, i) => <div key={i} className="check-log">
        <div className="row"><code>{check.command}</code><Status value={check.passed ? 'passed' : 'failed'} /></div>
        <small>{t('exitCode', { code: check.exitCode ?? '—' })} · {duration(check.elapsedMs)}</small>
        <pre tabIndex={0} className="output">{check.output || t('noOutput')}</pre>
      </div>) : <p className="section-body">{t('noHostChecks')}</p>}
    </Disclosure>
    {pr.headSha && <Disclosure title={t('diff')} extra={<span className="stat-label">
      {t(pr.diffstat.files === 1 ? 'oneFile' : 'files', { count: num(pr.diffstat.files) })} <Diffstat pr={pr} /></span>}
      open={expanded} onOpenChange={open => navigate({ ...clearSource, diff: open ? 1 : null, pr: pr.number }, true)}>
      {diff.loading && <Loading />}{diff.error && <ErrorNote message={diff.error} retry={diff.refresh} />}
      {diff.data && !mismatch && <UnifiedDiff content={diff.data.diff} side={side}
        file={query.get('file')} lineNumber={Number(query.get('line'))} />}
    </Disclosure>}
    {pr.comments.length > 0 && <ol className="timeline">{pr.comments.map((c, i) => <Comment key={i} comment={c} />)}</ol>}
  </article>;
}

function Labels({ issue }: { issue: Issue }) {
  return <span className="issue-labels">{issue.labels.map(label =>
    <Badge key={label} variant="secondary" data-tone={label.startsWith('type:') ? 'working' : 'muted'}>{label}</Badge>)}</span>;
}

function Comment({ comment }: { comment: ForgeComment }) {
  const { t, date } = useI18n();
  const [body, ...log] = comment.body.split('\nChecks:\n');
  return <li><MessageSquare aria-hidden="true" />
    <time>{date(comment.createdAt)}</time><p className="comment-body">{body}</p>
    {!!log.length && <Disclosure title={t('verification')}><pre tabIndex={0} className="output">{log.join('\n')}</pre></Disclosure>}
  </li>;
}

function IssueDetail({ issue, prs, run, arm }: {
  issue: Issue; prs: PullRequest[]; run: string; arm: string;
}) {
  const { t, date, num, apiLabel } = useI18n();
  const linked = prs.filter(p => p.linkedIssues.includes(issue.id));
  return <article className="item-detail">
    <div className="item-header"><h2>{issue.title} <span>#{issue.id}</span></h2>
      <div className="meta"><Status value={issue.state} /><Labels issue={issue} /><time>{date(issue.createdAt)}</time></div>
    </div>
    <div className="section-body">
      <Markdown text={issue.body || t('noDescription')} />
      <div className="links">{linked.map(p => <Button key={p.number} variant="outline" size="sm" onClick={() => showPR(p.number)}>
        <GitPullRequest aria-hidden="true" />{t('prNumber', { number: p.number })}<ChevronRight aria-hidden="true" /></Button>)}</div>
    </div>
    <h3 className="subheading">{t('timeline')}</h3>
    <ol className="timeline">
      <li><CircleDot aria-hidden="true" /><time>{date(issue.createdAt)}</time><p>{t('opened')}</p></li>
      {issue.comments.map((c, i) => <Comment key={i} comment={c} />)}
      {issue.state === 'closed' && <li><CircleCheck aria-hidden="true" />
        <p>{t('status.closed')} · {issue.closeReason && apiLabel(issue.closeReason.replace('_', ' '))}</p></li>}
    </ol>
    {!!issue.anchors.length && <section className="anchors">
      <h3 className="subheading">{t('anchors')} <span className="counter">{num(issue.anchors.length)}</span></h3>
      {issue.anchors.map((a, i) => <div className="anchor" key={i}>
        <div className="row"><a className="source-link" href={href({
          run, arm, view: 'prs', issue: null, filter: null, pr: a.prNumber,
          diff: 1, file: a.path, line: a.line, sha: a.sha,
        })}>
          <FileDiff aria-hidden="true" /><code>{a.path}:{a.line}</code></a><Sha sha={a.sha} /></div>
        <pre tabIndex={0} className="output">{a.preview}</pre>
      </div>)}
    </section>}
  </article>;
}

// Git can quote path bytes with octal escapes in a unified diff.
function diffPath(header: string) {
  const value = header.slice(4).replace(/\t$/, '');
  if (!value.startsWith('"')) return value.slice(2);
  const decoded = value.slice(1, -1).replace(/(?:\\[0-7]{3})+/g, encoded =>
    new TextDecoder().decode(Uint8Array.from(encoded.split('\\').slice(1), octal => parseInt(octal, 8))));
  return decoded.replace(/\\"/g, '"').slice(2);
}

function UnifiedDiff({ content, side, file, lineNumber }: {
  content: string; side?: 'base' | 'head'; file?: string | null; lineNumber?: number;
}) {
  const { t } = useI18n();
  const target = useRef<HTMLSpanElement>(null);
  const lines = useMemo(() => {
    let left = 0, right = 0, inHunk = false, oldPath = '', newPath = '';
    return content.replace(/\r?\n$/, '').split('\n').map(line => {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        left = Number(hunk[1]); right = Number(hunk[2]); inHunk = true;
        return { line, kind: 'hunk' };
      }
      if (line.startsWith('diff --git ')) { inHunk = false; oldPath = ''; newPath = ''; }
      if (!inHunk && line.startsWith('--- ')) oldPath = diffPath(line);
      if (!inHunk && line.startsWith('+++ ')) newPath = diffPath(line);
      if (!inHunk || line.startsWith('\\')) return { line, kind: line.startsWith('diff --git ') ? 'file' : 'header' };
      if (line.startsWith('+')) return { line, right: right++, kind: 'add', path: newPath };
      if (line.startsWith('-')) return { line, left: left++, kind: 'del', path: oldPath };
      return { line, left: left++, right: right++, kind: 'context' };
    });
  }, [content]);
  const match = side && file && lineNumber ? lines.findIndex(l => l.path === file &&
    (side === 'head' ? l.right : l.left) === lineNumber) : -1;
  useEffect(() => {
    if (match < 0) return;
    const frame = requestAnimationFrame(() => {
      target.current?.focus({ preventScroll: true });
      target.current?.scrollIntoView({ block: 'center', inline: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [match, content]);
  if (!content) return <Placeholder title={t('noChanges')} />;
  return <div role="region" tabIndex={0} aria-label={t('diff')} className="diff">
    <pre>{lines.map((l, i) => <span className="diff-line" data-kind={l.kind} key={i}
      ref={match === i ? target : null} tabIndex={match === i ? -1 : undefined}
      aria-current={match === i ? 'location' : undefined}>
      <span aria-hidden="true">{l.left}</span><span aria-hidden="true">{l.right}</span><code>{l.line}{'\n'}</code>
    </span>)}</pre>
  </div>;
}
