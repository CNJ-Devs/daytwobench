// Public status only. Binding paths and probe output stay in the host process.
export const sandboxModes = Object.freeze(['seatbelt', 'docker'] as const);
export type SandboxMode = typeof sandboxModes[number];
export type ProbeFailure = 'timed_out' | 'failed' | 'offline_unavailable';
export type MissingTool = { id: string; description?: string; reason: 'unbound' | 'unsafe_directory' | 'required_file' | 'required_path' };
export type FailedCheck = { id: string; reason: ProbeFailure | 'command_missing' | 'not_executable' | 'not_checked' };
export type ReadinessCode = 'sandbox_unsupported' | 'docker_tools' | 'missing_tools' | 'failed_checks' | 'unchecked' | 'integrity';
export const missingWorkflow = 'Install the missing workflow package or restore its pinned snapshot before running this arm.';
export const readinessMessages: Record<ReadinessCode, string> = {
  sandbox_unsupported: 'The workflow does not support this isolation mode.',
  docker_tools: 'Docker requires compatible read-only tool mounts. Only host bindings are available.',
  missing_tools: 'Bind the required local tool directories and check their contents.',
  failed_checks: 'One or more offline tool checks failed.',
  unchecked: 'Run the offline tool checks before launching.',
  integrity: 'The workflow assets are missing or do not match the pinned digest.',
};
export type RuntimeStatus = {
  ready: boolean; supportedSandboxes: SandboxMode[]; missingTools: MissingTool[]; failedChecks: FailedCheck[];
  reason: string | null; reasonCode: ReadinessCode | null;
};
export interface ToolBinding {
  id: string;
  source: 'binding' | 'environment' | 'none';
  bound: boolean;
  valid: boolean;
}
