// P1 sales leads (non-blocking track, issue #6).
// Shape of an official Google Places API (New) `Place` as returned by
// places:searchText / places/{id} with the field mask below. Only the fields
// in PLACE_FIELD_MASK are ever requested, and sanitizePlace() keeps only the
// allow-listed subset before anything else touches the record.

export interface PlaceAddressComponent {
  longText?: string;
  shortText?: string;
  types?: string[];
}

/** Allow-listed subset of the Places API (New) `Place` resource. */
export interface PlaceRecord {
  id: string;
  displayName?: { text?: string; languageCode?: string };
  formattedAddress?: string;
  addressComponents?: PlaceAddressComponent[];
  types?: string[];
  primaryType?: string;
  businessStatus?: string;
  nationalPhoneNumber?: string;
  internationalPhoneNumber?: string;
  websiteUri?: string;
}

/**
 * Field mask sent as X-Goog-FieldMask. It deliberately excludes reviews,
 * photos, ratings, summaries, opening hours and coordinates: what is not
 * requested cannot be stored by mistake.
 */
export const PLACE_FIELDS = [
  'id',
  'displayName',
  'formattedAddress',
  'addressComponents',
  'types',
  'primaryType',
  'businessStatus',
  'nationalPhoneNumber',
  'internationalPhoneNumber',
  'websiteUri',
] as const satisfies readonly (keyof PlaceRecord)[];

export const PLACE_FIELD_MASK = [...PLACE_FIELDS.map((f) => `places.${f}`), 'nextPageToken'].join(',');

/**
 * Third-party content that must never be persisted by this pipeline. If a
 * source returns any of these (e.g. a wider field mask), sanitizePlace drops
 * them and reports only their names.
 */
export const PROHIBITED_PLACE_FIELDS = [
  'reviews',
  'reviewSummary',
  'photos',
  'rating',
  'userRatingCount',
  'editorialSummary',
  'generativeSummary',
  'neighborhoodSummary',
  'evChargeAmenitySummary',
  'location',
  'viewport',
  'plusCode',
  'googleMapsUri',
  'googleMapsLinks',
  'regularOpeningHours',
  'currentOpeningHours',
  'priceLevel',
  'priceRange',
] as const;

export interface SanitizedPlace {
  place: PlaceRecord;
  /** Names (never values) of fields that were present but are not allow-listed. */
  droppedFields: string[];
}

const ALLOWED = new Set<string>(PLACE_FIELDS);

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : undefined;
}

/** Keeps only allow-listed fields with the expected primitive types. */
export function sanitizePlace(raw: unknown): SanitizedPlace | null {
  if (raw === null || typeof raw !== 'object') return null;
  const input = raw as Record<string, unknown>;
  const id = stringOrUndefined(input.id);
  if (!id) return null;

  const droppedFields = Object.keys(input).filter((k) => !ALLOWED.has(k)).sort();
  const displayName = input.displayName as { text?: unknown; languageCode?: unknown } | undefined;
  const components = Array.isArray(input.addressComponents) ? input.addressComponents : undefined;

  const place: PlaceRecord = {
    id,
    displayName:
      displayName && typeof displayName === 'object'
        ? { text: stringOrUndefined(displayName.text), languageCode: stringOrUndefined(displayName.languageCode) }
        : undefined,
    formattedAddress: stringOrUndefined(input.formattedAddress),
    addressComponents: components?.flatMap((c) =>
      c && typeof c === 'object'
        ? [{
            longText: stringOrUndefined((c as PlaceAddressComponent).longText),
            shortText: stringOrUndefined((c as PlaceAddressComponent).shortText),
            types: stringArray((c as PlaceAddressComponent).types),
          }]
        : [],
    ),
    types: stringArray(input.types),
    primaryType: stringOrUndefined(input.primaryType),
    businessStatus: stringOrUndefined(input.businessStatus),
    nationalPhoneNumber: stringOrUndefined(input.nationalPhoneNumber),
    internationalPhoneNumber: stringOrUndefined(input.internationalPhoneNumber),
    websiteUri: stringOrUndefined(input.websiteUri),
  };
  return { place, droppedFields };
}

/**
 * Canonical source URL for a place, built from the place_id alone (place IDs
 * are exempt from the Places caching restriction; the API's googleMapsUri is
 * not stored).
 */
export function placeSourceUrl(placeId: string): string {
  return `https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(placeId)}`;
}
