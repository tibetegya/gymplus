// Deterministic normalization of an allow-listed Places record into the
// minimal business/contact fields a human reviewer needs.
import { normalizeUgandaPhone, type PhoneNormalization, type UgandaPhoneKind } from './phone.ts';
import { placeSourceUrl, type PlaceRecord } from './places.ts';

export const BUSINESS_STATUSES = ['OPERATIONAL', 'CLOSED_TEMPORARILY', 'CLOSED_PERMANENTLY'] as const;
export type BusinessStatus = (typeof BUSINESS_STATUSES)[number];

export interface NormalizedPlace {
  placeId: string;
  sourceUrl: string;
  displayName: string;
  /** Lower-case, accent-free, punctuation-free name for matching. */
  nameKey: string;
  formattedAddress: string | null;
  locality: string | null;
  countryCode: string | null;
  primaryType: string | null;
  types: string[];
  businessStatus: BusinessStatus | null;
  phoneE164: string | null;
  phoneKind: UgandaPhoneKind | null;
  /** Why a present phone number was not kept (never the number itself). */
  phoneIssue: Exclude<PhoneNormalization, { ok: true }>['reason'] | null;
  websiteUrl: string | null;
}

export type NormalizeResult =
  | { ok: true; value: NormalizedPlace }
  | { ok: false; placeId: string; reason: 'invalid_place_id' | 'missing_name' };

const PLACE_ID = /^[A-Za-z0-9_-]{10,1024}$/;

export function cleanText(value: string | null | undefined, max: number): string | null {
  if (value == null) return null;
  // eslint-disable-next-line no-control-regex
  const out = value.normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return out ? out.slice(0, max) : null;
}

export function nameKey(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .slice(0, 200);
}

/** http(s) only, lower-cased host, no credentials/query/fragment (drops tracking params). */
export function normalizeWebsite(value: string | null | undefined): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host.toLowerCase()}${path}`;
}

function component(place: PlaceRecord, type: string, field: 'longText' | 'shortText'): string | null {
  const match = place.addressComponents?.find((c) => c.types?.includes(type));
  return match?.[field] ?? null;
}

export function normalizePlace(place: PlaceRecord): NormalizeResult {
  if (!PLACE_ID.test(place.id)) return { ok: false, placeId: place.id, reason: 'invalid_place_id' };
  const displayName = cleanText(place.displayName?.text, 200);
  if (!displayName) return { ok: false, placeId: place.id, reason: 'missing_name' };

  const phoneInput = place.internationalPhoneNumber ?? place.nationalPhoneNumber;
  const phone = phoneInput ? normalizeUgandaPhone(phoneInput) : null;

  const country = component(place, 'country', 'shortText')?.toUpperCase() ?? null;
  const locality =
    cleanText(component(place, 'locality', 'longText'), 100) ??
    cleanText(component(place, 'administrative_area_level_2', 'longText'), 100);
  const types = [...new Set((place.types ?? []).map((t) => t.toLowerCase()).filter((t) => /^[a-z_]{1,64}$/.test(t)))].sort();
  const primaryType = place.primaryType && /^[a-z_]{1,64}$/.test(place.primaryType) ? place.primaryType : null;
  const businessStatus = (BUSINESS_STATUSES as readonly string[]).includes(place.businessStatus ?? '')
    ? (place.businessStatus as BusinessStatus)
    : null;

  return {
    ok: true,
    value: {
      placeId: place.id,
      sourceUrl: placeSourceUrl(place.id),
      displayName,
      nameKey: nameKey(displayName) || displayName.toLowerCase(),
      formattedAddress: cleanText(place.formattedAddress, 300),
      locality,
      countryCode: country && /^[A-Z]{2}$/.test(country) ? country : null,
      primaryType,
      types,
      businessStatus,
      phoneE164: phone?.ok ? phone.e164 : null,
      phoneKind: phone?.ok ? phone.kind : null,
      phoneIssue: phone && !phone.ok ? phone.reason : null,
      websiteUrl: normalizeWebsite(place.websiteUri),
    },
  };
}
