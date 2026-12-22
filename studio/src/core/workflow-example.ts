// The Launcher and CLI use the same editable example. It never registers an arm.
export const workflowExample = {
  id: 'plan-first',
  displayName: 'Plan first',
  paradigm: 'Plan first',
  description: 'Plan the smallest verifiable change before editing code.',
  color: '#45628A',
  prompts: {
    onboarding: 'Inspect the repository and identify its entry points, test conventions and existing planning notes.',
    task: 'Before editing for {{taskId}}, write a short plan in plans/{{taskId}}.md. ' +
      'List the intended behavior, affected files and tests. ' +
      'Implement the plan, then record the actual checks and results.',
    rework: 'Reproduce the failure for {{taskId}}. Correct the mistaken assumption in plans/{{taskId}}.md, fix the behavior and add a regression test.',
  },
};

// An unpinned starting point for a package with a machine-local dependency.
// Only a validated package can register executable readiness checks.
export const toolWorkflowExample = {
  id: 'schema-review',
  displayName: 'Schema review',
  paradigm: 'Schema checks',
  description: 'Verify changes with an offline schema checker.',
  color: '#45628A',
  assets: [],
  prompts: {
    onboarding: 'Read the existing schema conventions and identify the local checker.',
    task: 'Run schema-check on the affected schema for {{taskId}} and record the result.',
    rework: 'Reproduce the failed schema check for {{taskId}}, fix the change and verify again.',
  },
  runtime: {
    env: { CHECK_OFFLINE: '1' },
    tools: [{
      id: 'schema-cli', kind: 'bin-dir', prependPath: true, requiredFiles: ['schema-check'],
      description: 'Choose the dedicated folder that contains the offline schema checker.',
    }],
    readinessChecks: [{ id: 'version', tool: 'schema-cli', command: 'schema-check', args: ['--version'], timeoutMs: 3000 }],
  },
};
