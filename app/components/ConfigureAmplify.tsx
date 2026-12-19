'use client';

import { Amplify } from 'aws-amplify';
import outputs from '../../amplify_outputs.json';

// amplify_outputs.json is never committed: `ampx pipeline-deploy` writes it in the Amplify Hosting build, and
// `ampx sandbox` writes the sandbox's copy locally.
Amplify.configure(outputs, { ssr: true });

export default function ConfigureAmplify() {
  return null;
}
