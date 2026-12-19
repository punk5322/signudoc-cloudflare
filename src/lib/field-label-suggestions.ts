// Labels a sender is likely to give a text field on the legal and medical
// forms of a personal injury practice. They fill the label box's type-ahead;
// the sender can still type any other label.
export const fieldLabelSuggestions = [
  "Client name",
  "Patient name",
  "Date of birth",
  "Date of loss",
  "Claim number",
  "Case number",
  "Policy number",
  "Insurance carrier",
  "Adjuster name",
  "Provider name",
  "Facility name",
  "Medical record number",
  "Phone number",
  "Email address",
  "Mailing address",
  "Relationship to patient",
  "Authorized representative",
  "Expiration date",
  "Attorney name",
  "State bar number",
] as const;

const MAX_SUGGESTIONS = 8;

/**
 * Suggestions for what the sender has typed so far: labels that start with
 * it first, then labels that contain it, ignoring case. An exact match is
 * left out because there is nothing left to complete.
 */
export function suggestFieldLabels(typed: string): string[] {
  const query = typed.trim().toLowerCase();

  if (!query) {
    return fieldLabelSuggestions.slice(0, MAX_SUGGESTIONS);
  }

  const candidates = fieldLabelSuggestions.filter(
    (label) => label.toLowerCase() !== query,
  );
  const starts = candidates.filter((label) =>
    label.toLowerCase().startsWith(query),
  );
  const contains = candidates.filter(
    (label) =>
      !label.toLowerCase().startsWith(query) &&
      label.toLowerCase().includes(query),
  );

  return [...starts, ...contains].slice(0, MAX_SUGGESTIONS);
}
