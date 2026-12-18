import assert from 'node:assert/strict';
import { test } from 'node:test';
// Offline: fake credentials for the presigner (env wins in the default chain), so no AWS call and no real sign-in is used.
process.env.AWS_ACCESS_KEY_ID = 'AKIATESTONLY'; process.env.AWS_SECRET_ACCESS_KEY = 'test-only'; process.env.AWS_REGION = 'ap-southeast-2';
delete process.env.AWS_PROFILE;
process.env.SPOT_TABLE = 'Spot'; process.env.SHELTER_TABLE = 'Shelter'; process.env.VOICE_BUCKET = 'voice-bucket';
const { DynamoDBDocumentClient } = await import('@aws-sdk/lib-dynamodb');
const { PollyClient } = await import('@aws-sdk/client-polly');
const { S3Client } = await import('@aws-sdk/client-s3');
const { clipKey, CLIP_VERSION, groupLine, handler, MAX_TEXT, SPOKEN_SHELTER, URL_TTL_S, voiceText } = await import('./handler');

const SPOT = { place: 'Lahori Gate', groups: [{ category: 'man' as const, count: 1, holdShelterId: 'NS066' }, { category: 'woman' as const, count: 1, elderly: true, holdShelterId: 'NS113' }] };
const OFFICIAL = (id: string) => ({ NS066: 'Hall No. 4, Fatehpuri', NS113: 'Jama Masjid ( iii ) Family', NS900: 'Test (Old) Shelter, Gate-2' } as Record<string, string>)[id];

test('voiceText: romanised for the screen, Devanagari for Polly; spoken shelter names joined with "aur" / "और"', () => {
  assert.equal(voiceText(SPOT, OFFICIAL), 'Naya kaam: Lahori Gate. Ek aadmi. Ek buzurg mahila, akeli. Bed booked: Fatehpuri Hall 4 aur Jama Masjid teen family.');
  assert.equal(voiceText(SPOT, OFFICIAL, 'deva'), 'नया काम: Lahori Gate। एक आदमी। एक बुज़ुर्ग महिला, अकेली। बेड बुक: फ़तेहपुरी हॉल चार और जामा मस्जिद तीन फ़ैमिली।');
  assert.equal(voiceText({ place: 'Jama Masjid gate 1', groups: [
    { category: 'man', count: 2, elderly: true, holdShelterId: 'NS900' }, { category: 'family', count: 3, holdShelterId: 'NS007' },
    { category: 'child', count: 1, holdShelterId: 'NS007' }] }, OFFICIAL),
  'Naya kaam: Jama Masjid gate 1. Do buzurg aadmi. Ek parivar, teen log. Ek bachcha. Bed booked: Test Old Shelter Gate 2 aur Lahori Gate.', 'no entry → official name without punctuation; each shelter once');
  assert.equal(voiceText({ place: 'X', groups: [{ category: 'woman', count: 12 }] }, OFFICIAL, 'deva'), 'नया काम: X। 12 महिलाएं। बेड अभी बुक नहीं।');
  assert.equal(groupLine({ category: 'family', count: 4 }, 'deva'), 'एक परिवार, चार लोग');
  assert.ok(voiceText({ place: 'y'.repeat(1000), groups: [] }, OFFICIAL, 'deva').length <= MAX_TEXT, 'R1: Polly characters capped');
});

test('spoken shelter names: all 15 district shelters, no commas or brackets', async () => {
  const { readFileSync } = await import('node:fs');
  const shelters = JSON.parse(readFileSync(new URL('../../../data/shelters.json', import.meta.url), 'utf8')) as { id: string }[];
  assert.deepEqual(Object.keys(SPOKEN_SHELTER).sort(), shelters.map((x) => x.id).sort());
  for (const names of Object.values(SPOKEN_SHELTER)) for (const n of names) assert.doesNotMatch(n, /[,()[\]]/);
});

test('clipKey: versioned; same spoken line → same key, another → another', () => {
  assert.equal(clipKey('a'), clipKey('a'));
  assert.notEqual(clipKey('a'), clipKey('b'));
  assert.match(clipKey('a'), new RegExp(`^voice/v${CLIP_VERSION}/[0-9a-f]{64}\\.mp3$`));
  assert.ok(CLIP_VERSION >= 2, 'v1 clips (romanised, comma lists) are never reused');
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
    assert.equal(c.input.Text, 'नया काम: Jama Masjid gate 1। एक महिला, अकेली। बेड बुक: जामा मस्जिद तीन फ़ैमिली।', 'Polly speaks the Devanagari line');
    return { AudioStream: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) } };
  }) as never;
  S3Client.prototype.send = (async (c: { constructor: { name: string }; input: { Key: string; ContentType?: string } }) => {
    const kind = c.constructor.name;
    calls.push(`${kind} ${c.input.Key === clipKey('नया काम: Jama Masjid gate 1। एक महिला, अकेली। बेड बुक: जामा मस्जिद तीन फ़ैमिली।') ? 'clip' : c.input.Key}`);
    if (kind === 'HeadObjectCommand' && !stored.has(c.input.Key)) throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
    if (kind === 'PutObjectCommand') { assert.equal(c.input.ContentType, 'audio/mpeg'); stored.add(c.input.Key); }
    return {};
  }) as never;
  try {
    const first = await handler({ fieldName: 'getOfferVoice', arguments: { spotId: 's1' } });
    assert.equal(first?.cached, false);
    assert.equal(first?.text, 'Naya kaam: Jama Masjid gate 1. Ek mahila, akeli. Bed booked: Jama Masjid teen family.', 'the screen gets the romanised line');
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
