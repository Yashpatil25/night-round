import { Choice, Condition, IntegrationPattern, JsonPath, Pass, Succeed, TaskInput, Timeout, Wait, WaitTime, type IChainable } from 'aws-cdk-lib/aws-stepfunctions';
import { LambdaInvoke } from 'aws-cdk-lib/aws-stepfunctions-tasks';
import type { IFunction } from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

// ---- Case lifecycle (§4.4, §6.5): one Standard execution per case, started with { spotId, timeScale }.
// Offer → (no accept in 3 min) amber → (5 min if risk ≥ 50, else 10 min) reassign: van blocked, bed kept → offer the next van.
// No van at all → red, retried up to 4 times, then left with the operator. Every step goes through AppSync (caseStep) so
// onChange fires; acceptOffer / recordOutcome resume the waiting task. Waits come from the plan step, already × timeScale.
// In its own file so the unit test can render the same chain to ASL.
export const RED_TRIES = 4;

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
  const leftWithOperator = new Succeed(scope, 'LeftWithOperator', { comment: 'still red after the retries: the operator has the case' });
  const planStep = step('Plan', 'plan', false);
  const offerStep = step('Offer', 'offer', true, '$.t.offer');
  const remindStep = step('Remind', 'remind', true, '$.t.remind');
  const reassignStep = step('Reassign', 'reassign', false);
  const awaitOutcome = step('AwaitOutcome', 'await_outcome', true, '$.t.outcome');
  const red = new Pass(scope, 'Red', { parameters: {
    'spotId.$': '$.spotId', 'timeScale.$': '$.timeScale', 't.$': '$.t', 'redTries.$': 'States.MathAdd($.redTries, 1)' } });
  const redWait = new Wait(scope, 'RedRetryWait', { time: WaitTime.secondsPath('$.t.redRetry') });
  red.next(new Choice(scope, 'RetryRed?').when(Condition.numberGreaterThanEquals('$.redTries', RED_TRIES), leftWithOperator).otherwise(redWait));
  redWait.next(planStep);
  awaitOutcome.addCatch(done, { errors: ['States.Timeout'], resultPath: '$.err' }).next(done);
  offerStep.addCatch(remindStep, { errors: ['States.Timeout'], resultPath: '$.err' });
  remindStep.addCatch(reassignStep, { errors: ['States.Timeout'], resultPath: '$.err' });
  remindStep.next(awaitOutcome); // accepted during amber, or NOT_OFFERED (accepted in the gap)
  reassignStep.next(new Choice(scope, 'Reassigned?').when(Condition.stringEquals('$.r.code', 'OK'), planStep).otherwise(awaitOutcome));
  planStep.next(offerStep);
  offerStep.next(new Choice(scope, 'Offered?')
    .when(Condition.stringEquals('$.r.result', 'accepted'), awaitOutcome)
    .when(Condition.stringEquals('$.r.result', 'NO_VAN'), red)
    .otherwise(done)); // NOT_OPEN: the case was already handled
  return new Pass(scope, 'Start', { parameters: { 'spotId.$': '$.spotId', 'timeScale.$': '$.timeScale', redTries: 0 } }).next(planStep);
}
