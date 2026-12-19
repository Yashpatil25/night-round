import { Choice, Condition, Fail, IntegrationPattern, JsonPath, Pass, Succeed, TaskInput, Timeout, Wait, WaitTime, type IChainable } from 'aws-cdk-lib/aws-stepfunctions';
import { LambdaInvoke } from 'aws-cdk-lib/aws-stepfunctions-tasks';
import type { IFunction } from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

// ---- Case lifecycle (§4.4, §6.5): one Standard execution per case, started with { spotId, timeScale } by case-start.
// The dispatcher Lambda (/core dispatch()) makes every offer; the case waits for it in Queue, with no polling:
//   Queue → (offered) AwaitAccept → (no accept in 3 min) Remind, amber → (5 min if risk ≥ 50, else 10 min) Reassign:
//   van blocked, bed kept, case open again → Queue.  No offer within 2 min → Red, still waiting for the dispatcher,
//   which runs again when a van becomes free. A first refusal (recordOutcome → RECHECK) waits until the re-check
//   (02:00, or +60 min, never after 04:00; already × timeScale), then Recheck opens the spot again → Plan → Queue. Every step goes through AppSync (caseStep) so onChange fires.
// Waits come from the plan step, already × timeScale. In its own file so the unit test can render the same chain to ASL.
export function caseLifecycleChain(scope: Construct, fn: IFunction): IChainable {
  const step = (id: string, name: string, wait: boolean, timeoutPath?: string) =>
    new LambdaInvoke(scope, id, {
      lambdaFunction: fn,
      payload: TaskInput.fromObject({
        spotId: JsonPath.stringAt('$.spotId'), step: name, timeScale: JsonPath.numberAt('$.timeScale'),
        ...(wait ? { token: JsonPath.taskToken } : {}),
      }),
      // CDK forbids payloadResponseOnly together with an integrationPattern, so set exactly one of them.
      ...(wait ? { integrationPattern: IntegrationPattern.WAIT_FOR_TASK_TOKEN } : { payloadResponseOnly: true }),
      resultPath: name === 'plan' ? '$.t' : '$.r',
      ...(timeoutPath ? { taskTimeout: Timeout.at(timeoutPath) } : {}),
    });
  const done = new Succeed(scope, 'Done');
  const leftWithOperator = new Succeed(scope, 'LeftWithOperator', { comment: 'red and no van for the whole outcome window: the operator has the case' });
  const planStep = step('Plan', 'plan', false);
  const queue = step('Queue', 'queue', true, '$.t.noVan');
  const red = step('Red', 'red', true, '$.t.outcome');
  const awaitAccept = step('AwaitAccept', 'await_accept', true, '$.t.offer');
  const remind = step('Remind', 'remind', true, '$.t.remind');
  const reassign = step('Reassign', 'reassign', false);
  const awaitOutcome = step('AwaitOutcome', 'await_outcome', true, '$.t.outcome');

  // Live replay human van: the offer carries that van's own waits (at least 20 real s); copy them into $.t for this offer.
  // Plan sets $.t again before the next Queue. Only OFFERED_HUMAN comes here, so every other case runs as before.
  const humanWaits = new Pass(scope, 'HumanWaits', { parameters: { 'spotId.$': '$.spotId', 'timeScale.$': '$.timeScale', 'fails.$': '$.fails',
    t: { 'offer.$': '$.r.wait.offer', 'remind.$': '$.r.wait.remind', 'noVan.$': '$.t.noVan', 'outcome.$': '$.t.outcome' } } }).next(awaitAccept);
  // Queue and Red resume with OFFERED (dispatcher), or at once with ACCEPTED / NOT_OPEN if the case already moved on.
  const routed = new Choice(scope, 'Offered?')
    .when(Condition.stringEquals('$.r.result', 'OFFERED'), awaitAccept)
    .when(Condition.stringEquals('$.r.result', 'OFFERED_HUMAN'), humanWaits)
    .when(Condition.stringEquals('$.r.result', 'ACCEPTED'), awaitOutcome)
    .otherwise(done);
  planStep.next(queue);
  queue.addCatch(red, { errors: ['States.Timeout'], resultPath: '$.err' }).next(routed);
  red.addCatch(leftWithOperator, { errors: ['States.Timeout'], resultPath: '$.err' }).next(routed);
  // AwaitAccept resumes with the crew's 'accepted', or at once with where the case stands. NOT_OPEN means the offer is
  // gone (the spot is open again, or closed): queue again; for a closed spot Queue answers NOT_OPEN and the run ends.
  awaitAccept.addCatch(remind, { errors: ['States.Timeout'], resultPath: '$.err' })
    .next(new Choice(scope, 'Reopened?').when(Condition.stringEquals('$.r.result', 'NOT_OPEN'), planStep).otherwise(awaitOutcome));
  remind.addCatch(reassign, { errors: ['States.Timeout'], resultPath: '$.err' }).next(awaitOutcome); // accepted during amber
  reassign.next(new Choice(scope, 'Reassigned?').when(Condition.stringEquals('$.r.code', 'OK'), planStep).otherwise(awaitOutcome));
  // REOPENED: the van took the people with beds; the others at the spot still need one (red_no_bed), so queue them again.
  // Refusal re-check (§4.5): wait $.r.waitS real seconds, open the spot again, and plan it like a new case. A second
  // refusal resumes AwaitOutcome with 'refused' and ends here. Recheck answers NOT_OPEN if the spot moved on: end.
  const recheck = step('Recheck', 'recheck', false);
  const recheckWait = new Wait(scope, 'RecheckWait', { time: WaitTime.secondsPath('$.r.waitS') }).next(recheck);
  recheck.next(new Choice(scope, 'Reopened for re-check?').when(Condition.stringEquals('$.r.code', 'OK'), planStep).otherwise(done));
  awaitOutcome.addCatch(done, { errors: ['States.Timeout'], resultPath: '$.err' })
    .next(new Choice(scope, 'OthersWaiting?').when(Condition.stringEquals('$.r.result', 'REOPENED'), planStep)
      .when(Condition.stringEquals('$.r.result', 'RECHECK'), recheckWait).otherwise(done));

  // A step that throws (AppSync error, transaction conflicts that never settle) puts the case back in the queue instead of
  // ending its run. At most 3 times, so a lasting bug can't loop through the 4,000 free transitions.
  const stepFailed = new Pass(scope, 'StepFailed', { parameters: { 'spotId.$': '$.spotId', 'timeScale.$': '$.timeScale', 'fails.$': 'States.MathAdd($.fails, 1)' } });
  stepFailed.next(new Choice(scope, 'TryAgain?').when(Condition.numberLessThanEquals('$.fails', 3), planStep)
    .otherwise(new Fail(scope, 'GaveUp', { error: 'StepFailed', cause: 'a lifecycle step failed 4 times; the case stays on the desk with the operator' })));
  for (const s of [queue, red, awaitAccept, remind, reassign, awaitOutcome, recheck]) s.addCatch(stepFailed, { errors: ['States.TaskFailed'], resultPath: '$.err' });
  return new Pass(scope, 'Start', { parameters: { 'spotId.$': '$.spotId', 'timeScale.$': '$.timeScale', fails: 0 } }).next(planStep);
}
