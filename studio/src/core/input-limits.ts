export const MAX_TEXT_INPUT_CHARS = 32_768;
export const mebibyte = 1024 * 1024;
export const packLimits = { fileBytes: 8 * mebibyte, bytes: 32 * mebibyte, files: 2048, nodes: 4096 } as const;
export const draftLimit = 2 * packLimits.bytes;
export const workflowLimits = {
  id: 64, displayName: 100, paradigm: 160, color: 7, description: 2048,
  onboarding: MAX_TEXT_INPUT_CHARS, task: MAX_TEXT_INPUT_CHARS, rework: MAX_TEXT_INPUT_CHARS,
} as const;
