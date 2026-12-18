import assert from 'node:assert/strict';
import { test } from 'node:test';
// Offline: fake credentials for the presigner (env wins in the default chain), so no AWS call and no real sign-in is used.
process.env.AWS_ACCESS_KEY_ID = 'AKIATESTONLY'; process.env.AWS_SECRET_ACCESS_KEY = 'test-only'; process.env.AWS_REGION = 'ap-southeast-2';
delete process.env.AWS_PROFILE;
process.env.SPOT_TABLE = 'Spot'; process.env.SHELTER_TABLE = 'Shelter'; process.env.VOICE_BUCKET = 'voice-bucket';
const { DynamoDBDocumentClient } = await import('@aws-sdk/lib-dynamodb');
const { PollyClient } = await import('@aws-sdk/client-polly');
const { S3Client } = await import('@aws-sdk/client-s3');
const { clipKey, groupLine, handler, MAX_TEXT, URL_TTL_S, voiceText } = await import('./handler');

test('voiceText: the job line by fixed rules, in romanised Hindi, with the held shelters', () => {
  const name = (id: string) => ({ NS113: 'Kashmere Gate' } as Record<string, string>)[id];
  assert.equal(voiceText({ place: 'Jama Masjid gate 1', groups: [{ category: 'woman', count: 1, holdShelterId: 'NS113' }] }, name),
    'Naya kaam: Jama Masjid gate 1. Ek mahila, akeli. Bed booked: Kashmere Gate.');
  assert.equal(voiceText({ place: 'Lahori Gate', groups: [
    { category: 'man', count: 2, elderly: true, holdShelterId: 'NS007' }, { category: 'family', count: 3, holdShelterId: 'NS113' },
    { category: 'child', count: 1, holdShelterId: 'NS113' }] }, name),
  'Naya kaam: Lahori Gate. Do buzurg aadmi. Ek parivar, teen log. Ek bachcha. Bed booked: NS007, Kashmere Gate.', 'unknown name → the NS code; each shelter once');
  assert.equal(voiceText({ place: 'X', groups: [{ category: 'woman', count: 12 }] }, name), 'Naya kaam: X. 12 mahilayen. Bed abhi booked nahi.');
  assert.equal(groupLine({ category: 'woman', count: 1, elderly: true }), 'Ek buzurg mahila, akeli');
  assert.ok(voiceText({ place: 'y'.repeat(1000), groups: [] }, name).length <= MAX_TEXT, 'R1: Polly characters capped');
});

test('clipKey: same text → same key; another text → another key', () => {
  assert.equal(clipKey('a'), clipKey('a'));
  assert.notEqual(clipKey('a'), clipKey('b'));
  assert.match(clipKey('a'), /^voice\/[0-9a-f]{64}\.mp3$/);
});

test('getOfferVoice: Polly once per distinct text, then the S3 copy; null without an offer or assignment', async () => {
  const spots: Record<string, unknown> = {
    s1: { id: 's1', status: 'offered', vanId: 'van-A', place: 'Jama Masjid gate 1', groups: [{ category: 'woman', count: 1, holdShelterId: 'NS113' }] },
    s2: { id: 's2', status: 'open', place: 'X', groups: [] },
    s3: { id: 's3', status: 'inside', vanId: 'van-B', place: 'X', groups: [] },
  };
  const stored = new Set<string>(), calls: string[] = [];
  const saved = [DynamoDBDocumentClient.prototype.send, PollyClient.prototype.send, S3Client.prototype.send];
  DynamoDBDocumentClient.prototype.send = (async (c: { input: { TableName: string; Key: { id: string } } }) =>
    ({ Item: c.input.TableName === 'Spot' ? spots[c.input.Key.id] : { id: c.input.Key.id, name: 'Kashmere Gate' } })) as never;
  PollyClient.prototype.send = (async (c: { input: { Text: string; VoiceId: string; Engine: string; LanguageCode: string } }) => {
    calls.push(`polly ${c.input.VoiceId}/${c.input.Engine}/${c.input.LanguageCode}`);
    return { AudioStream: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) } };
  }) as never;
  S3Client.prototype.send = (async (c: { constructor: { name: string }; input: { Key: string; ContentType?: string } }) => {
    const kind = c.constructor.name;
    calls.push(`${kind} ${c.input.Key === clipKey('Naya kaam: Jama Masjid gate 1. Ek mahila, akeli. Bed booked: Kashmere Gate.') ? 'clip' : c.input.Key}`);
    if (kind === 'HeadObjectCommand' && !stored.has(c.input.Key)) throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
    if (kind === 'PutObjectCommand') { assert.equal(c.input.ContentType, 'audio/mpeg'); stored.add(c.input.Key); }
    return {};
  }) as never;
  try {
    const first = await handler({ fieldName: 'getOfferVoice', arguments: { spotId: 's1' } });
    assert.equal(first?.cached, false);
    assert.equal(first?.text, 'Naya kaam: Jama Masjid gate 1. Ek mahila, akeli. Bed booked: Kashmere Gate.');
    const url = new URL(first!.url);
    assert.equal(url.searchParams.get('X-Amz-Expires'), String(URL_TTL_S), 'presigned for 15 min');
    assert.match(url.hostname, /^voice-bucket\./);
    assert.deepEqual(calls, ['HeadObjectCommand clip', 'polly Kajal/neural/hi-IN', 'PutObjectCommand clip']);
    calls.length = 0;
    const again = await handler({ fieldName: 'getOfferVoice', arguments: { spotId: 's1' } });
    assert.equal(again?.cached, true);
    assert.deepEqual(calls, ['HeadObjectCommand clip'], 'cached: no second Polly call');
    calls.length = 0;
    assert.equal(await handler({ fieldName: 'getOfferVoice', arguments: { spotId: 's2' } }), null, 'open: no van yet');
    assert.equal(await handler({ fieldName: 'getOfferVoice', arguments: { spotId: 's3' } }), null, 'closed case');
    assert.equal(await handler({ fieldName: 'getOfferVoice', arguments: { spotId: 'nope' } }), null, 'unknown spot');
    assert.equal(await handler({ fieldName: 'getOfferVoice', arguments: { spotId: 7 } }), null, 'bad input');
    assert.deepEqual(calls, [], 'no Polly or S3 call for any of those');
    S3Client.prototype.send = (async () => { throw Object.assign(new Error('AccessDenied'), { $metadata: { httpStatusCode: 403 } }); }) as never;
    await assert.rejects(handler({ fieldName: 'getOfferVoice', arguments: { spotId: 's1' } }), /AccessDenied/, 'only a 404 means "not cached"');
  } finally {
    DynamoDBDocumentClient.prototype.send = saved[0] as never; PollyClient.prototype.send = saved[1] as never; S3Client.prototype.send = saved[2] as never;
  }
});
