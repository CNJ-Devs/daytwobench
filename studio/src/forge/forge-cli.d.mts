export type Issue = {
  id: number;
  title: string;
  body: string;
  labels: string[];
  state: 'open' | 'closed';
  closeReason: 'completed' | 'not_planned' | null;
  comments: Array<{ body: string; createdAt: string }>;
  createdAt: string;
  updatedAt: string;
};

export type Check = {
  command: string;
  exitCode: number | null;
  passed: boolean;
  elapsedMs: number;
  output: string;
};

export type PullRequest = {
  number: number;
  taskId: string | null;
  title: string;
  body: string;
  headBranch: string;
  baseBranch: 'main';
  state: 'open' | 'closed' | 'merged';
  headSha: string | null;
  baseSha: string | null;
  mergeCommitSha: string | null;
  checks: Check[];
  linkedIssues: number[];
  closingIssues: number[];
  comments: Issue['comments'];
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
};

export type ForgeStore = {
  nextId: number;
  issues: Issue[];
  nextPrNumber: number;
  pullRequests: PullRequest[];
};

export function emptyForge(): ForgeStore;
export function validateForge(store: unknown): ForgeStore;
export function readForge(scriptDir: string): ForgeStore;
export function readReworkForge(scriptDir: string): ForgeStore;
export function updateForge<T>(scriptDir: string, fn: (store: ForgeStore) => T): T;
export function updateReworkForge<T>(scriptDir: string, fn: (store: ForgeStore) => T): T;
export function comment<T extends Issue | PullRequest>(item: T, body: string): T;
export function createIssue(store: ForgeStore, input: {
  title: string;
  body: string;
  labels: string[];
}): Issue;
export function publishPR(store: ForgeStore, input: {
  taskId: string;
  title: string;
  body: string;
  headBranch: string;
  headSha: string;
  baseSha: string;
  checks: Check[];
}): PullRequest;
export function checkReference(pr: PullRequest, mergeCommitSha: string): string;
export function mergePR(store: ForgeStore, number: number, mergeCommitSha: string): PullRequest;
export function parseDelivery(message: string): { title: string; body: string; commit: string };
export function parseLinks(body: string): { linkedIssues: number[]; closingIssues: number[] };

export function receiptFor(pr: PullRequest, mergeCommitSha: string): {
  number: number; headSha: string | null; baseSha: string | null; mergeCommitSha: string;
  checks: Check[]; publicationSha256: string;
};
