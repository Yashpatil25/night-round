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

type Script = 'roman' | 'deva';
// The line's words by fixed rules (no AI). 'roman' is the `text` for the screen (api.md: romanised); 'deva' is what Polly
// speaks, since Kajal pronounces Hindi correctly from Devanagari.
const W = {
  roman: { num: ['', 'ek', 'do', 'teen', 'chaar', 'paanch', 'chhah', 'saat', 'aath', 'nau', 'das'], job: 'Naya kaam', old: 'buzurg ', woman1: 'mahila, akeli',
    women: 'mahilayen', man: 'aadmi', child1: 'bachcha', children: 'bachche', family: 'parivar', people: 'log', bed: 'Bed booked', noBed: 'Bed abhi booked nahi', and: 'aur', stop: '.' },
  deva: { num: ['', 'एक', 'दो', 'तीन', 'चार', 'पांच', 'छह', 'सात', 'आठ', 'नौ', 'दस'], job: 'नया काम', old: 'बुज़ुर्ग ', woman1: 'महिला, अकेली',
    women: 'महिलाएं', man: 'आदमी', child1: 'बच्चा', children: 'बच्चे', family: 'परिवार', people: 'लोग', bed: 'बेड बुक', noBed: 'बेड अभी बुक नहीं', and: 'और', stop: '।' },
} as const;

/** Spoken short names of the district's shelters [romanised, Devanagari]: no commas or brackets, so a list reads clearly. */
export const SPOKEN_SHELTER: Record<string, readonly [string, string]> = {
  NS001: ['Delhi Gate punarvas kendra', 'दिल्ली गेट पुनर्वास केंद्र'],
  NS007: ['Lahori Gate', 'लाहौरी गेट'],
  NS011: ['Fatehpuri railway station', 'फ़तेहपुरी रेलवे स्टेशन'],
  NS013: ['Jhandewalan', 'झंडेवालान'],
  NS027: ['Kashmere Gate', 'कश्मीरी गेट'],
  NS032: ['Paharganj', 'पहाड़गंज'],
  NS054: ['Delhi Gate', 'दिल्ली गेट'],
  NS066: ['Fatehpuri Hall 4', 'फ़तेहपुरी हॉल चार'],
  NS099: ['Jama Masjid ek', 'जामा मस्जिद एक'],
  NS101: ['Jama Masjid do', 'जामा मस्जिद दो'],
  NS113: ['Jama Masjid teen family', 'जामा मस्जिद तीन फ़ैमिली'],
  NS114: ['Jama Masjid chaar', 'जामा मस्जिद चार'],
  NS116: ['Hanuman Mandir Yamuna Bazar', 'हनुमान मंदिर यमुना बाज़ार'],
  NS178: ['Parda Bagh mahila kendra', 'पर्दा बाग़ महिला केंद्र'],
  NS202: ['Pushta Usmanpur mahila', 'पुश्ता उस्मानपुर महिला'],
};
/** Letters, marks, digits and spaces only (the fallback for a shelter or place without a spoken name). */
const plain = (x: string) => x.replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
export const shelterSpoken = (id: string, official: string | undefined, script: Script) =>
  SPOKEN_SHELTER[id]?.[script === 'roman' ? 0 : 1] ?? plain(official ?? id);

const cap = (x: string) => x.charAt(0).toUpperCase() + x.slice(1);
/** One group: "Ek mahila, akeli" / "एक बुज़ुर्ग महिला, अकेली", "Do buzurg aadmi", "Ek parivar, teen log". */
export function groupLine(g: Group, script: Script = 'roman'): string {
  const w = W[script], n = w.num[g.count] ?? String(g.count), old = g.elderly ? w.old : '';
  switch (g.category) {
    case 'woman': return cap(g.count === 1 ? `${w.num[1]} ${old}${w.woman1}` : `${n} ${old}${w.women}`);
    case 'man': return cap(`${n} ${old}${w.man}`);
    case 'child': return cap(g.count === 1 ? `${w.num[1]} ${w.child1}` : `${n} ${w.children}`);
    case 'family': return cap(`${w.num[1]} ${w.family}, ${n} ${w.people}`);
  }
}

/** The job line in one script: "Naya kaam: <place>. <groups>. Bed booked: <A> aur <B>." Plain text (never SSML), capped at MAX_TEXT. */
export function voiceText(spot: { place: string; groups: Group[] }, shelterName: (id: string) => string | undefined, script: Script = 'roman'): string {
  const w = W[script];
  const held = [...new Set(spot.groups.map((g) => g.holdShelterId).filter((id): id is string => !!id))];
  const bed = held.length ? `${w.bed}: ${held.map((id) => shelterSpoken(id, shelterName(id), script)).join(` ${w.and} `)}` : w.noBed;
  // shortcut: the place stays as reported (Latin letters) in the spoken line too; Kajal is bilingual en-IN/hi-IN. Map places if it sounds wrong.
  return [`${w.job}: ${plain(spot.place)}`, ...spot.groups.map((g) => groupLine(g, script)), bed].join(`${w.stop} `).concat(w.stop).slice(0, MAX_TEXT);
}

/** Bump to stop reusing every earlier clip (e.g. when the line's wording rules change). v2: Devanagari, short names, "और". */
export const CLIP_VERSION = 2;
/** S3 key of a clip: the hash of the version, the voice settings and the spoken text. */
export const clipKey = (spoken: string) => `voice/v${CLIP_VERSION}/${createHash('sha256').update(JSON.stringify([CLIP_VERSION, VOICE, spoken])).digest('hex')}.mp3`;

export async function getOfferVoice(spotId: string, now = Date.now()): Promise<OfferVoice | null> {
  const spot = (await db.send(new GetCommand({ TableName: process.env.SPOT_TABLE, Key: { id: spotId } }))).Item;
  if (!spot || !spot.vanId || !['offered', 'assigned'].includes(spot.status as string)) return null;
  const groups = (spot.groups ?? []) as Group[];
  const ids = [...new Set(groups.map((g) => g.holdShelterId).filter((id): id is string => !!id))];
  const names = new Map(await Promise.all(ids.map(async (id) =>
    [id, (await db.send(new GetCommand({ TableName: process.env.SHELTER_TABLE, Key: { id } }))).Item?.name as string | undefined] as const)));
  const line = { place: String(spot.place ?? ''), groups };
  const text = voiceText(line, (id) => names.get(id)), spoken = voiceText(line, (id) => names.get(id), 'deva');
  const Bucket = process.env.VOICE_BUCKET!, Key = clipKey(spoken);
  let cached = true;
  try {
    await s3.send(new HeadObjectCommand({ Bucket, Key }));
  } catch (e) {
    if ((e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) throw e;
    cached = false;
    // shortcut: two first calls for the same new text at the same moment both synthesise (one extra clip's characters); add a lock if that shows up.
    const audio = await polly.send(new SynthesizeSpeechCommand({ ...VOICE, Text: spoken }));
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
