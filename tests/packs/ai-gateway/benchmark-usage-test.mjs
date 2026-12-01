import { assert, test } from "#kit/harness.mjs";
import { readReportedUsage, summarizeSuccessfulUsage } from "#target/scripts/benchmark-gateway-metrics.mjs";

const complete = readReportedUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });

test("benchmark usage accepts only non-negative safe integer counts", () => {
  assert.deepEqual(complete, { promptTokens: 10, completionTokens: 5, totalTokens: 15 });
  assert.deepEqual(readReportedUsage({ prompt_tokens: 5, completion_tokens: -1, total_tokens: "5" }), {
    promptTokens: 5,
    completionTokens: null,
    totalTokens: null,
  });
  assert.equal(readReportedUsage({ prompt_tokens: 1.5, completion_tokens: -1, total_tokens: "12" }), null);
  assert.equal(readReportedUsage(null), null);
  assert.equal(readReportedUsage([]), null);
});

test("benchmark keeps incomplete usage coverage explicit", () => {
  const results = [
    { outcome: "success", usage: complete, dispatches: 2 },
    {
      outcome: "success",
      usage: readReportedUsage({ prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 }),
      dispatches: null,
    },
    { outcome: "success", usage: readReportedUsage({ prompt_tokens: 5 }), dispatches: 1 },
    { outcome: "http_error", usage: readReportedUsage({ total_tokens: 999 }), dispatches: 4 },
  ];

  assert.deepEqual(summarizeSuccessfulUsage(results, 5), {
    responses_reported: 3,
    total_token_responses: 2,
    total_token_coverage: 0.67,
    reported_prompt_tokens: 23,
    reported_completion_tokens: 7,
    reported_total_tokens: 25,
    successful_tokens_per_second: null,
    reported_successful_tokens_per_second: 5,
    successful_tokens_per_physical_dispatch: null,
    dispatch_coverage: 0.75,
    paired_dispatch_responses: 1,
    paired_successful_tokens_per_dispatch: 7.5,
  });
});

test("benchmark efficiency includes failed physical dispatches when evidence is complete", () => {
  const results = [
    { outcome: "success", usage: complete, dispatches: 2 },
    {
      outcome: "success",
      usage: readReportedUsage({ prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 }),
      dispatches: 3,
    },
    { outcome: "http_error", usage: null, dispatches: 4 },
  ];
  const metrics = summarizeSuccessfulUsage(results, 5);

  assert.equal(metrics.total_token_coverage, 1);
  assert.equal(metrics.successful_tokens_per_second, 5);
  assert.equal(metrics.reported_successful_tokens_per_second, 5);
  assert.equal(metrics.successful_tokens_per_physical_dispatch, 2.78);
  assert.equal(metrics.dispatch_coverage, 1);
  assert.equal(metrics.paired_successful_tokens_per_dispatch, 5);
});

test("benchmark withholds complete efficiency when any dispatch header is missing", () => {
  const metrics = summarizeSuccessfulUsage(
    [
      { outcome: "success", usage: complete, dispatches: 2 },
      { outcome: "success", usage: complete, dispatches: null },
    ],
    5,
  );

  assert.equal(metrics.successful_tokens_per_physical_dispatch, null);
  assert.equal(metrics.dispatch_coverage, 0.5);
});

test("benchmark reports unknown values for empty samples or invalid duration", () => {
  assert.equal(summarizeSuccessfulUsage([], 10).total_token_coverage, null);
  assert.equal(summarizeSuccessfulUsage([], 10).dispatch_coverage, null);

  const noDuration = summarizeSuccessfulUsage([{ outcome: "success", usage: complete, dispatches: 1 }], 0);
  assert.equal(noDuration.successful_tokens_per_second, null);
  assert.equal(noDuration.reported_successful_tokens_per_second, null);
});
