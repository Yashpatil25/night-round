import { Choice, Condition, IntegrationPattern, JsonPath, Pass, Succeed, TaskInput, Timeout, type IChainable } from 'aws-cdk-lib/aws-stepfunctions';
import { LambdaInvoke } from 'aws-cdk-lib/aws-stepfunctions-tasks';
import type { IFunction } from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

// ---- Case lifecycle (§4.4, §6.5): one Standard execution per case, started with { spotId, timeScale } by case-start.
// The dispatcher Lambda (/core dispatch()) makes every offer; the case waits for it in Queue, with no polling:
//   Queue → (offered) AwaitAccept → (no accept in 3 min) Remind, amber → (5 min if risk ≥ 50, else 10 min) Reassign:
//   van blocked, bed kept, case open again → Queue.  No offer within 2 min → Red, still waiting for the dispatcher,
//   which runs again when a van becomes free. Every step goes through AppSync (caseStep) so onChange fires.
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

  // Queue and Red resume with OFFERED (dispatcher), or at once with ACCEPTED / NOT_OPEN if the case already moved on.
  const routed = new Choice(scope, 'Offered?')
    .when(Condition.stringEquals('$.r.result', 'OFFERED'), awaitAccept)
    .when(Condition.stringEquals('$.r.result', 'ACCEPTED'), awaitOutcome)
    .otherwise(done);
  planStep.next(queue);
  queue.addCatch(red, { errors: ['States.Timeout'], resultPath: '$.err' }).next(routed);
  red.addCatch(leftWithOperator, { errors: ['States.Timeout'], resultPath: '$.err' }).next(routed);
  awaitAccept.addCatch(remind, { errors: ['States.Timeout'], resultPath: '$.err' }).next(awaitOutcome);
  remind.addCatch(reassign, { errors: ['States.Timeout'], resultPath: '$.err' }).next(awaitOutcome); // accepted during amber
  reassign.next(new Choice(scope, 'Reassigned?').when(Condition.stringEquals('$.r.code', 'OK'), planStep).otherwise(awaitOutcome));
  awaitOutcome.addCatch(done, { errors: ['States.Timeout'], resultPath: '$.err' }).next(done);
  return new Pass(scope, 'Start', { parameters: { 'spotId.$': '$.spotId', 'timeScale.$': '$.timeScale' } }).next(planStep);
}
