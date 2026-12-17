import { defineBackend } from '@aws-amplify/backend';
import { Tags } from 'aws-cdk-lib';
import { auth } from './auth/resource';

const backend = defineBackend({ auth });

// R1: every resource in every nested stack carries project=winter-hacks.
Tags.of(backend.stack).add('project', 'winter-hacks');
