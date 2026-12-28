import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BranchIssueRef } from "./branchIssues.ts";
import { RequirementIssueStateCategory } from "./issues.ts";

const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const References = Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(4096))).check(
  Schema.isMaxLength(100),
);
export const DeliveryService = Schema.Struct({
  appkey: TrimmedNonEmptyString,
  target: TrimmedNonEmptyString,
  revision: TrimmedNonEmptyString,
});
export const DeliveryPullRequestEvidence = Schema.Struct({
  url: TrimmedNonEmptyString,
  merged: Schema.Boolean,
  mergeCommitSha: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  headSha: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  baseBranch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  mergedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type DeliveryPullRequestEvidence = typeof DeliveryPullRequestEvidence.Type;
export const DeliveryReleaseVerificationSource = Schema.Literals([
  "direct_mcm",
  "superseded_mcm",
  "plus_live_commit",
]);
export type DeliveryReleaseVerificationSource = typeof DeliveryReleaseVerificationSource.Type;
export const DeliveryReleaseEvidence = Schema.Struct({
  ...DeliveryService.fields,
  planId: TrimmedNonEmptyString,
  completed: Schema.Boolean,
  verificationSource: Schema.optional(DeliveryReleaseVerificationSource),
  verifiedCommitSha: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  pipelineId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  verifiedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type DeliveryReleaseEvidence = typeof DeliveryReleaseEvidence.Type;
export const DeliveryStalePlanReason = Schema.Literals([
  "not_found",
  "cancelled",
  "superseded",
  "unbound",
]);
export type DeliveryStalePlanReason = typeof DeliveryStalePlanReason.Type;
export const DeliveryStalePlan = Schema.Struct({
  planId: TrimmedNonEmptyString,
  reason: DeliveryStalePlanReason,
  detectedAt: IsoDateTime,
  supersededByPlanId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  verifiedCommitSha: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});
export type DeliveryStalePlan = typeof DeliveryStalePlan.Type;
export const DeliveryScope = Schema.Struct({
  revision: Revision,
  confirmedRevision: Schema.NullOr(Revision),
  requiredPullRequests: References,
  changedServices: Schema.Array(DeliveryService).check(Schema.isMaxLength(100)),
});
export type DeliveryScope = typeof DeliveryScope.Type;
export const DeliveryEvidence = Schema.Struct({
  pullRequests: Schema.Array(DeliveryPullRequestEvidence),
  releases: Schema.Array(DeliveryReleaseEvidence),
  planIds: References,
  anomaly: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4000))),
  stalePlans: Schema.optional(Schema.Array(DeliveryStalePlan)),
});
export type DeliveryEvidence = typeof DeliveryEvidence.Type;
export const WorkItemDelivery = Schema.Struct({
  issue: BranchIssueRef,
  scope: DeliveryScope,
  evidence: DeliveryEvidence,
  dismissedThreadIds: Schema.optional(Schema.Array(ThreadId)),
  completionState: Schema.optional(TrimmedNonEmptyString),
  externalState: Schema.optional(Schema.String),
  externalStateCategory: Schema.optional(RequirementIssueStateCategory),
  syncedRevision: Schema.optional(Revision),
  releaseSkippedRevision: Schema.optional(Revision),
  lastSyncedAt: Schema.optional(IsoDateTime),
  syncError: Schema.optional(Schema.NullOr(Schema.String)),
  reopenRequest: Schema.optional(
    Schema.Struct({ scopeRevision: Revision, state: TrimmedNonEmptyString }),
  ),
});
export type WorkItemDelivery = typeof WorkItemDelivery.Type;
export const DeliverySummary = Schema.Struct({
  revision: Revision,
  progress: Schema.Literals([
    "needs_confirmation",
    "awaiting_merge",
    "awaiting_plan",
    "awaiting_release",
    "partially_released",
    "delivery_complete",
    "delivery_exception",
  ]),
  mergedPullRequests: Schema.Int,
  requiredPullRequests: Schema.Int,
  releasedServices: Schema.Int,
  changedServices: Schema.Int,
  synced: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  releaseSkipped: Schema.optional(Schema.Boolean),
  activeMcmThreadId: Schema.optional(ThreadId),
  releaseVerificationSource: Schema.optional(DeliveryReleaseVerificationSource),
  supersededByPlanIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  verifiedCommitSha: Schema.optional(TrimmedNonEmptyString),
  stalePlanCount: Schema.optional(NonNegativeInt),
});
export type DeliverySummary = typeof DeliverySummary.Type;
