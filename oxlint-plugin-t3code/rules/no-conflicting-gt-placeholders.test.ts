import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-conflicting-gt-placeholders", {
  filename: "fixture.tsx",
});

describe("t3code/no-conflicting-gt-placeholders", () => {
  rule.valid(
    "allows distinct placeholder names across sibling plurals",
    `
import { part, plural, useGT } from "gt-react";
function Panel(runningCount: number, pendingCount: number) {
  const gt = useGT();
  return gt\`\${plural(
    { runningCount },
    { one: part\`\${{ runningCount }} active\`, other: part\`\${{ runningCount }} active\` },
  )} · \${plural(
    { pendingCount },
    { one: part\`\${{ pendingCount }} waiting\`, other: part\`\${{ pendingCount }} waiting\` },
  )}\`;
}
`,
  );

  rule.valid(
    "allows repeating the same placeholder name for the same expression across formatting differences",
    `
import { part, plural, useGT } from "gt-react";
function Reveal(hidden: number, page: number) {
  const gt = useGT();
  return gt\`\${plural(
    { count: Math.min(hidden, page,) },
    { one: part\`Show \${{ count: Math.min(hidden, page) }} more\`, other: part\`Show \${{ count: Math.min(hidden, page) }} more\` },
  )}\`;
}
`,
  );

  rule.valid(
    "allows repeating a select placeholder bound to the same expression",
    `
import { msg, select } from "gt-i18n";
function describeMismatch(buildChannel: string, savedChannel: string) {
  return msg\`This \${select({ build: buildChannel }, { nightly: "Nightly", other: "Stable" })} build vs \${select({ saved: savedChannel }, { nightly: "Nightly", other: "Stable" })}. Switch back to \${select({ build: buildChannel }, { nightly: "Nightly", other: "Stable" })}.\`;
}
`,
  );

  rule.invalid(
    "reports sibling plurals reusing the same placeholder name for different values",
    `
import { part, plural, useGT } from "gt-react";
function Panel(runningCount: number, pendingCount: number) {
  const gt = useGT();
  return gt\`\${plural(
    { count: runningCount },
    { one: part\`\${{ count: runningCount }} active\`, other: part\`\${{ count: runningCount }} active\` },
  )} · \${plural(
    { count: pendingCount },
    { one: part\`\${{ count: pendingCount }} waiting\`, other: part\`\${{ count: pendingCount }} waiting\` },
  )}\`;
}
`,
    (output) => {
      assert.match(output, /placeholder "count" is bound to different expressions/);
    },
  );

  rule.invalid(
    "reports conflicting direct variable bindings in msg templates",
    `
import { msg } from "gt-react";
function summary(a: number, b: number) {
  return msg\`\${{ count: a }} active and \${{ count: b }} pending\`;
}
`,
    (output) => {
      assert.match(output, /placeholder "count" is bound to different expressions/);
    },
  );

  rule.invalid(
    "reports a plural branch referencing a different expression under the same placeholder name",
    `
import { part, plural, type useGT } from "gt-react";
function format(runningCount: number, pendingCount: number, gt: ReturnType<typeof useGT>) {
  return gt\`\${plural(
    { count: runningCount },
    { one: part\`\${{ count: pendingCount }} active\`, other: part\`\${{ count: runningCount }} active\` },
  )}\`;
}
`,
    (output) => {
      assert.match(output, /placeholder "count" is bound to different expressions/);
    },
  );
});
