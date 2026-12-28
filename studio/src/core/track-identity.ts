import { DiagnosticError } from './diagnostics.js';
import type { RunState, VerdictReport } from './types.js';

export const initialTrackVersion = '0.1.0';
export const invalidTrackVersion = 'exam.json requires trackVersion in SemVer format without build metadata.';

// SemVer without build metadata. Keep the pattern identical to the Core manifest.
export const trackVersionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?$/;

type TrackIdentity = Pick<RunState, 'trackId' | 'trackVersion' | 'trackDigest'>;

export function sameTrack(expected: TrackIdentity, actual: Partial<TrackIdentity>) {
  return expected.trackId === actual.trackId && expected.trackVersion === actual.trackVersion &&
    expected.trackDigest === actual.trackDigest;
}

export function requireSameTrack(expected: TrackIdentity, actual: Partial<TrackIdentity>) {
  if (!sameTrack(expected, actual)) throw new DiagnosticError('preflightTrackChanged');
}

export function trackLabel({ trackId, trackVersion }: { trackId: string; trackVersion?: string }) {
  return trackVersion ? trackId + '@' + trackVersion : trackId;
}

export function reportTrack({ trackId, trackVersion, trackDigest }: VerdictReport) {
  return { trackId, trackVersion, trackDigest };
}

export function reportSource(report: VerdictReport) {
  return { runId: report.runId, ...reportTrack(report) };
}
