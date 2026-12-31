import { useAtomValue } from "@effect/atom-react";
import {
  CommandId,
  type EnvironmentId,
  type ThreadId,
  type WorkItemVerificationSummary,
  type VerificationAttemptId,
  type VerificationCheckResult,
} from "@t3tools/contracts";
import {
  verificationProgress,
  verificationActions,
  verificationActionLabels,
  verificationReason,
  verificationStatus,
  verificationCheckStatus,
} from "@t3tools/client-runtime/work-item";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { uuidv4 } from "../../lib/uuid";
import { serverEnvironment as rpc } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../../components/ui/Button";
import { AppText as Text } from "../../components/ui/AppText";

export function VerifiedRun({
  environmentId,
  summary,
  parent,
  openThread,
}: {
  environmentId: EnvironmentId;
  summary: WorkItemVerificationSummary;
  parent: WorkItemVerificationSummary["runId"] | undefined;
  openThread: (id: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const target = { environmentId, input: { runId: summary.runId } };
  const live = useEnvironmentQuery(rpc.verificationRun(target));
  const run = live.data?.run;
  const attempts = useEnvironmentQuery(run ? rpc.verificationAttempts(target) : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pause = useAtomCommand(rpc.verificationPause);
  const resume = useAtomCommand(rpc.verificationResume);
  const stop = useAtomCommand(rpc.verificationCancel);
  const reverify = useAtomCommand(rpc.verificationReverify);
  const allowed = useAtomValue(rpc.verificationPermissions(environmentId));
  const perform = async (request: ReturnType<typeof pause>) => {
    setBusy(true);
    const response = await request;
    setBusy(false);
    setError(response._tag === "Failure" ? String(squashAtomCommandFailure(response)) : "");
    if (response._tag === "Failure") live.refresh();
  };
  const { status, attemptCount, threadId, reason, stale } = verificationProgress(summary, run);
  return (
    <View className="gap-2">
      <Text className="font-t3-semibold">
        {m(verificationStatus[status])} · {attemptCount} / {summary.maxAttempts}
      </Text>
      {reason ? <Text>{m(verificationReason[reason])}</Text> : null}
      {run?.pauseMessage ? <Text>{run.pauseMessage}</Text> : null}
      {stale ? <Text className="text-destructive">{m(verificationReason[stale])}</Text> : null}
      {error || live.error || attempts.error ? (
        <Text className="text-destructive">{error || live.error || attempts.error}</Text>
      ) : null}
      <View className="flex-row flex-wrap gap-3">
        {run
          ? verificationActions(run).map((input) => (
              <Button
                key={input.action}
                label={m(verificationActionLabels[input.action])}
                disabled={busy || !allowed[input.action]}
                onPress={() =>
                  void perform({ pause, resume, stop }[input.action]({ environmentId, input }))
                }
              />
            ))
          : null}
        {parent ? (
          <Button
            tone="primary"
            label={gt`Rerun verification only`}
            disabled={busy || !allowed.reverify}
            onPress={() =>
              void perform(
                reverify({
                  environmentId,
                  input: { commandId: CommandId.make(uuidv4()), parentRunId: parent },
                }),
              )
            }
          />
        ) : null}
        {threadId ? (
          <Button label={gt`Open execution chat`} onPress={() => openThread(threadId)} />
        ) : null}
      </View>
      {attempts.data?.attempts.map((attempt) => (
        <View key={attempt.id} className="gap-1">
          <Text className="font-t3-semibold">
            {gt`Attempt ${{ number: attempt.sequence }}`}{" "}
            {attempt.reasonCode ? m(verificationReason[attempt.reasonCode]) : null}
          </Text>
          {attempt.checks.map((check) => (
            <View key={check.checkId}>
              <Text>
                {run?.frozenSpec.checks.find((c) => c.id === check.checkId)?.name ?? check.checkId}{" "}
                · {m(verificationCheckStatus(check))}
              </Text>
              {!check.skipped ? (
                <LogTail environmentId={environmentId} attemptId={attempt.id} check={check} />
              ) : null}
            </View>
          ))}
          {attempt.violatedPaths.length ? (
            <Text selectable className="text-destructive">
              {gt`Protected paths changed`} ·{" "}
              {attempt.violatedPaths.map((entry) => entry.path).join(", ")}
            </Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}

function LogTail({
  environmentId,
  attemptId,
  check,
}: {
  environmentId: EnvironmentId;
  attemptId: VerificationAttemptId;
  check: VerificationCheckResult;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const log = useEnvironmentQuery(
    open && !check.logTail
      ? rpc.verificationLog({
          environmentId,
          input: { attemptId, checkId: check.checkId, limit: 4096 },
        })
      : null,
  );
  return (
    <View className="gap-1">
      <Button label={open ? gt`Hide log` : gt`Show log tail`} onPress={() => setOpen(!open)} />
      {open ? (
        <Text selectable className="text-xs">
          {check.logTail || log.data?.text || log.error}
        </Text>
      ) : null}
    </View>
  );
}
