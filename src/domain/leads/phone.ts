// Uganda phone normalization to E.164 (+256 followed by a 9-digit national
// significant number). Deterministic and offline: no carrier lookup.
//
// Accepted shapes: "+256 772 123456", "256772123456", "00256 772 123456",
// "0772 123 456", "772123456", "(0414) 123456", with spaces, dots, dashes
// and parentheses. Mobile numbers start with 7 (70–79); fixed lines with
// 2, 3 or 4 (e.g. 0414 Kampala, 039x/031x/020x VoIP and fixed ranges).

export type UgandaPhoneKind = 'mobile' | 'landline';

export type PhoneNormalization =
  | { ok: true; e164: string; kind: UgandaPhoneKind }
  | { ok: false; reason: 'empty' | 'not_uganda' | 'invalid_length' | 'invalid_prefix' | 'invalid_characters' };

export function normalizeUgandaPhone(input: string | null | undefined): PhoneNormalization {
  const raw = (input ?? '').trim();
  if (!raw) return { ok: false, reason: 'empty' };
  if (!/^[+\d\s().-]+$/.test(raw)) return { ok: false, reason: 'invalid_characters' };

  let digits = raw.replace(/[^\d]/g, '');
  const international = raw.startsWith('+') || digits.startsWith('00');
  if (digits.startsWith('00')) digits = digits.slice(2);

  let national: string;
  if (international) {
    if (!digits.startsWith('256')) return { ok: false, reason: 'not_uganda' };
    national = digits.slice(3);
  } else if (digits.startsWith('256') && digits.length === 12) {
    national = digits.slice(3);
  } else if (digits.startsWith('0')) {
    national = digits.slice(1);
  } else {
    national = digits;
  }
  // Some listings write "+256 (0) 772 ..." — drop the trunk prefix.
  if (national.length === 10 && national.startsWith('0')) national = national.slice(1);

  if (national.length !== 9) return { ok: false, reason: 'invalid_length' };
  const lead = national[0]!;
  if (lead === '7') return { ok: true, e164: `+256${national}`, kind: 'mobile' };
  if (lead === '2' || lead === '3' || lead === '4') return { ok: true, e164: `+256${national}`, kind: 'landline' };
  return { ok: false, reason: 'invalid_prefix' };
}
