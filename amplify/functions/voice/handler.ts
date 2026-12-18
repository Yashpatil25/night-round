import { createHash } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { PollyClient, SynthesizeSpeechCommand } from '@aws-sdk/client-polly';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Category } from '../../../shared/types';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});
const polly = new PollyClient({});

export const VOICE = { VoiceId: 'Kajal', Engine: 'neural', LanguageCode: 'hi-IN', OutputFormat: 'mp3', TextType: 'text' } as const;
export const URL_TTL_S = 15 * 60;
export const MAX_TEXT = 300; // R1: caps Polly characters per clip (a job line is ~60–150)
export type OfferVoice = { url: string; text: string; expiresAt: string; cached: boolean };
type Group = { category: Category; count: number; elderly?: boolean; holdShelterId?: string | null };

const NUM = ['', 'ek', 'do', 'teen', 'chaar', 'paanch', 'chhah', 'saat', 'aath', 'nau', 'das'];
const num = (n: number) => NUM[n] ?? String(n);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** One group in romanised Hindi, by fixed rules (no AI): "Ek mahila, akeli", "Do buzurg aadmi", "Ek parivar, teen log". */
export function groupLine(g: Group): string {
  const old = g.elderly ? 'buzurg ' : '';
  switch (g.category) {
    case 'woman': return cap(g.count === 1 ? `ek ${old}mahila, akeli` : `${num(g.count)} ${old}mahilayen`);
    case 'man': return cap(`${num(g.count)} ${old}aadmi`);
    case 'child': return cap(g.count === 1 ? 'ek bachcha' : `${num(g.count)} bachche`);
    case 'family': return `Ek parivar, ${num(g.count)} log`;
  }
}

/** The job line: "Naya kaam: <place>. <groups>. Bed booked: <shelters>." Plain text (never SSML), capped at MAX_TEXT. */
export function voiceText(spot: { place: string; groups: Group[] }, shelterName: (id: string) => string | undefined): string {
  const who = spot.groups.map(groupLine).join('. ');
  const held = [...new Set(spot.groups.map((g) => g.holdShelterId).filter((id): id is string => !!id))];
  const bed = held.length ? `Bed booked: ${held.map((id) => shelterName(id) ?? id).join(', ')}.` : 'Bed abhi booked nahi.';
  return `Naya kaam: ${spot.place}. ${who}. ${bed}`.slice(0, MAX_TEXT);
}

/** S3 key of a clip: the hash of the voice settings and the text, so a changed voice never reuses an old clip. */
export const clipKey = (text: string) => `voice/${createHash('sha256').update(JSON.stringify([VOICE, text])).digest('hex')}.mp3`;

export async function getOfferVoice(spotId: string, now = Date.now()): Promise<OfferVoice | null> {
  const spot = (await db.send(new GetCommand({ TableName: process.env.SPOT_TABLE, Key: { id: spotId } }))).Item;
  if (!spot || !spot.vanId || !['offered', 'assigned'].includes(spot.status as string)) return null;
  const groups = (spot.groups ?? []) as Group[];
  const ids = [...new Set(groups.map((g) => g.holdShelterId).filter((id): id is string => !!id))];
  const names = new Map(await Promise.all(ids.map(async (id) =>
    [id, (await db.send(new GetCommand({ TableName: process.env.SHELTER_TABLE, Key: { id } }))).Item?.name as string | undefined] as const)));
  const text = voiceText({ place: String(spot.place ?? ''), groups }, (id) => names.get(id));
  const Bucket = process.env.VOICE_BUCKET!, Key = clipKey(text);
  let cached = true;
  try {
    await s3.send(new HeadObjectCommand({ Bucket, Key }));
  } catch (e) {
    if ((e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) throw e;
    cached = false;
    // shortcut: two first calls for the same new text at the same moment both synthesise (one extra clip's characters); add a lock if that shows up.
    const audio = await polly.send(new SynthesizeSpeechCommand({ ...VOICE, Text: text }));
    await s3.send(new PutObjectCommand({ Bucket, Key, Body: await audio.AudioStream!.transformToByteArray(), ContentType: 'audio/mpeg' }));
  }
  // shortcut: signed with the Lambda role's session, so the URL can die before 15 min if that session ends first; the app asks again on a 403.
  const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket, Key }), { expiresIn: URL_TTL_S });
  return { url, text, expiresAt: new Date(now + URL_TTL_S * 1000).toISOString(), cached };
}

type Event = { fieldName?: string; arguments?: { spotId?: unknown } };
export const handler = async (e: Event): Promise<OfferVoice | null> => {
  if (e.fieldName !== 'getOfferVoice') throw new Error(`Unknown field ${e.fieldName}`);
  const spotId = e.arguments?.spotId;
  if (typeof spotId !== 'string' || !spotId || spotId.length > 200) return null;
  return getOfferVoice(spotId);
};
