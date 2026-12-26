import { promptBuilders, type ArmAdapter } from './base.js';
import { DEFAULT_ARM_ID } from '../core/launch-contract.js';

export const agentDefaultAdapter: ArmAdapter = {
  id: DEFAULT_ARM_ID,
  displayName: 'Agent Default',
  paradigm: 'Control Baseline',
  description: 'The agent chooses its own approach. Studio supplies the same ticket, repository checks and delivery rules as for every other arm.',
  color: '#94a3b8',

  getMetadata() {
    return { version: 'builtin-control', digest: null, ready: true };
  },
  async provision() {
    return { provisioningMs: 0, env: {}, addDirs: [], integrity: [], notes: ['Control baseline requires no provisioning.'] };
  },
  verifyIntegrity() { return []; },
  getRuntimeEnv() { return { env: {}, addDirs: [] }; },

  ...promptBuilders({
    onboarding: 'Inspect the repository before the first ticket.',
    task: 'Complete the following ticket.',
    rework: [
      '# Rework Task {{taskId}}: {{title}}',
      'Fix the following failing verification assertions without breaking prior behavior, ' +
        're-run {{verifyCommands}}. Do NOT run `git add` or `git commit` (`.git/` is read-only); leave your ' +
        'changes in the working tree, include a `COMMIT_MESSAGE:` block.',
      '## Failures\n{{failures}}',
    ].join('\n\n'),
  }, 'complete'),
};
