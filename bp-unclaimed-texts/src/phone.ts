// Turns the text of a Monday phone column into an E.164 number a texting provider accepts, or
// null when it isn't a usable mobile number. US numbers only for now: the check-in form's phone
// question defaults to +1, and a guest at a Bay Area valet with a foreign number is rare enough to
// fall back to the paper tag. A number is never logged anywhere in this Worker.

const US_E164 = /^\+1[2-9]\d{2}[2-9]\d{6}$/;

export function toUsE164(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  // Monday shows the number as typed, with or without +, spaces, dashes or brackets.
  const digits = trimmed.replace(/\D/g, '');
  let candidate: string;
  if (digits.length === 10) candidate = `+1${digits}`;
  else if (digits.length === 11 && digits.startsWith('1')) candidate = `+${digits}`;
  else return null;
  return US_E164.test(candidate) ? candidate : null;
}

// For error text from a provider or Monday that could echo a number back: any run of 7+ digits
// (with the usual separators) becomes [number]. A backstop; numbers are never logged on purpose.
export function redactPhones(text: string): string {
  return text.replace(/\+?\d[\d\s().-]{5,}\d/g, '[number]');
}
