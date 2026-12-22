// All host dependencies here are type-only. Local additions describe UI state.
import type { RunState as StoredRun, ArmVerdict } from '../../src/core/types.js';
import type { RunMeta } from '../../src/core/operator-notes.js';
import type { ModelParameters } from '../../src/core/models.js';
import type { AdapterInfo as CatalogArm, ForgeData } from '../../src/server/responses.js';

export type { RuntimeStatus, SandboxMode, ToolBinding } from '../../src/core/tool-contract.js';
export type { ArmRunState, ArmVerdict, GateReport, OracleExchange, PendingQuestion, StudioEvent, VerdictReport }
  from '../../src/core/types.js';
export type { Workflow as WorkflowDefinition } from '../../src/adapters/declarative.js';
export type { CatalogResponses, ForgeData, ModelInfo, RunDetail, TrackInfo } from '../../src/server/responses.js';

export type AdapterInfo = CatalogArm & { incompatibility?: string };
export type RunState = StoredRun & { meta?: RunMeta };
export type ModelParams = ModelParameters;
export type ParamValue = ModelParameters[string];
export type Rate = ArmVerdict['forge']['refs'];
export type Issue = ForgeData['issues'][number];
export type PullRequest = ForgeData['pullRequests'][number];
export type ForgeComment = Issue['comments'][number];
