export type Category = 'man' | 'woman' | 'child' | 'family';
export type ShelterType = 'men' | 'women' | 'family' | 'special';
export const FITS: Record<Category, ShelterType[]> =
  { man: ['men'], woman: ['women', 'family'], child: ['family', 'women'], family: ['family'] };
export type ReportFlags = { elderly: boolean; injured: boolean; intoxicated: boolean; noBlanket: boolean };
export type Report = { id: string; night: string /* e.g. "2026-01-06" */; t: string; lat: number; lng: number; place: string; category: Category;
  count: number; flags: ReportFlags; note?: string; spotId?: string; statusToken: string; synthetic: boolean };
export type Group = { category: Category; count: number; elderly: boolean; reportIds: string[];
  holdShelterId?: string; heldBeds: number };
export type SpotStatus = 'open' | 'offered' | 'assigned' | 'picked' | 'inside' | 'empty' | 'declined';
export type Alert = 'none' | 'amber' | 'red_no_van' | 'red_no_bed';
export type Risk = { total: number; who: number; cold: number; wait: number; extra: number; injured: number };
export type Spot = { id: string /* night-scoped, e.g. "2026-01-06:spot-1" */; night: string; lat: number; lng: number; place: string; groups: Group[]; risk: Risk;
  status: SpotStatus; alert: Alert; vanId?: string; offeredAt?: string; reofferCount: number;
  statusLine: string; createdAt: string; lastReportAt: string; version: number; synthetic: boolean };
export type Shelter = { id: string /* NS code */; name: string; lat: number; lng: number; capacity: number;
  type: ShelterType; typeSource: 'name' | 'default'; lastNightOccupied: number; occupancyDate: string;
  held: number; checkedIn: number; coordSource: 'location-service' | 'manual'; version: number };
export type VanStatus = 'idle' | 'offered' | 'toSpot' | 'toShelter' | 'blocked';  // blocked = silent until "I'm available"
export type Van = { id: string; lat: number; lng: number; seats: number; onboard: number; status: VanStatus;
  spotId?: string; version: number };
export type Outcome = 'inside' | 'refused' | 'hospital' | 'not_found';
export type Metrics = { highRiskInsideBy1am: number; highRiskReportedBy1am: number; turnedAway: number;
  avgWaitHighRiskMin: number; wastedTrips: number; stillOutside4am: number; underCountsFixed: number;
  wrongMerges: number; escalations: number };
export interface TravelTimes { minutes(from: [number, number], to: [number, number][]): Promise<number[]> }
// Desk event log (one row per thing that happened). `service` names the AWS service that did it,
// for the "How this runs on AWS" panel (R8), e.g. "Step Functions", "DynamoDB conditional write", "Polly".
// Named DeskEvent so it doesn't shadow the DOM `Event` type; the Amplify model is still called `Event`.
export type DeskEvent = { id: string; night: string /* e.g. "2026-01-06" */; t: string; kind: string; service: string;
  text: string; spotId?: string; vanId?: string; shelterId?: string; synthetic: boolean };
