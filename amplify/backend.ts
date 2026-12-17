import { defineBackend } from '@aws-amplify/backend';
import { Aspects, CfnResource, RemovalPolicy, Tags, type IAspect } from 'aws-cdk-lib';
import { CfnFunction } from 'aws-cdk-lib/aws-lambda';
import { CfnLogGroup } from 'aws-cdk-lib/aws-logs';
import type { IConstruct } from 'constructs';
import { auth } from './auth/resource';
import { data } from './data/resource';

const backend = defineBackend({ auth, data });

// R1: every resource in every nested stack carries project=winter-hacks.
Tags.of(backend.stack).add('project', 'winter-hacks');

// R1: 1-day log retention on every Lambda, including Amplify/CDK helper Lambdas that
// would otherwise create never-expiring /aws/lambda/* log groups on first run.
class OneDayLambdaLogs implements IAspect {
  visit(node: IConstruct) {
    if (!(node instanceof CfnResource) || node.cfnResourceType !== 'AWS::Lambda::Function') return;
    // Skip only functions that already name a log group; a loggingConfig with just a log format still logs to a never-expiring default group.
    if (node instanceof CfnFunction && (node.loggingConfig as CfnFunction.LoggingConfigProperty | undefined)?.logGroup) return;
    const logs = new CfnLogGroup(node.node.scope!, `${node.node.id}OneDayLogs`, {
      retentionInDays: 1,
      tags: [{ key: 'project', value: 'winter-hacks' }],
    });
    logs.applyRemovalPolicy(RemovalPolicy.DESTROY); // branch deploys reject stateful resources without one
    node.addPropertyOverride('LoggingConfig.LogGroup', logs.ref);
  }
}
Aspects.of(backend.stack).add(new OneDayLambdaLogs());
