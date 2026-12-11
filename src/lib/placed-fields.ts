/**
 * The fields a sender places on a document (Document Builder), checked when
 * the envelope is sent: every field must sit on a real page, inside it, and
 * belong to one of the envelope's signers. Only the keys the signing page,
 * the signing API and the seal read are kept — in particular a sender cannot
 * pre-fill a field's value; signers enter values (src/lib/field-kinds.ts).
 *
 * Pure: shared by the builder (to bind fields to signers before sending) and
 * the envelope API (to validate what it stores).
 */

import { ENTERED_FIELD_TYPES, MAX_OPTIONS, MAX_OPTION_LENGTH } from "./field-kinds";

export const PLACED_FIELD_TYPES = ["signature", "initials", "date", ...ENTERED_FIELD_TYPES] as const;
export type PlacedFieldType = (typeof PLACED_FIELD_TYPES)[number];
export const MAX_PLACED_FIELDS = 500;
export const MAX_FIELD_LABEL = 80;

export interface StoredField {
  id: string;
  type: PlacedFieldType;
  pageNumber: number;
  x: number;
  y: number;
  width: number;
  height: number;
  recipientIndex: number;
  recipientEmail: string;
  recipientName?: string;
  label?: string;
  required?: boolean;
  options?: string[];
  mustTick?: boolean;
}

export type FieldsCheck = { ok: true; fields: StoredField[] } | { ok: false; error: string };

const percent = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;

/**
 * Validate placed fields against the envelope's signers (in signing order)
 * and the document's page count. Emails are compared case-insensitively.
 */
export function checkPlacedFields(raw: unknown, signerEmails: string[], pageCount: number): FieldsCheck {
  if (raw === undefined || raw === null) return { ok: true, fields: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "Placed fields must be a list" };
  if (raw.length > MAX_PLACED_FIELDS) return { ok: false, error: `At most ${MAX_PLACED_FIELDS} fields can be placed on one envelope` };
  const signers = signerEmails.map((e) => e.trim().toLowerCase());
  const ids = new Set<string>();
  const fields: StoredField[] = [];
  for (const [i, value] of raw.entries()) {
    const n = i + 1;
    if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: `Placed field ${n} is not valid` };
    const f = value as Record<string, unknown>;
    const type = String(f.type ?? "");
    if (!(PLACED_FIELD_TYPES as readonly string[]).includes(type)) return { ok: false, error: `Placed field ${n} has an unknown type` };
    const page = f.pageNumber;
    if (typeof page !== "number" || !Number.isInteger(page) || page < 1 || page > pageCount) {
      return { ok: false, error: `Placed field ${n} is on page ${String(page)}, but the document has ${pageCount} page${pageCount === 1 ? "" : "s"}` };
    }
    const { x, y, width, height } = f;
    if (!percent(x) || !percent(y) || !percent(width) || !percent(height) || width === 0 || height === 0) {
      return { ok: false, error: `Placed field ${n} has an invalid position or size` };
    }
    const email = typeof f.recipientEmail === "string" ? f.recipientEmail.trim().toLowerCase() : "";
    const recipientIndex = signers.indexOf(email);
    if (recipientIndex < 0) {
      return { ok: false, error: email
        ? `A placed field is assigned to ${email}, who is not a signer on this envelope`
        : `Placed field ${n} is not assigned to a signer` };
    }
    const id = typeof f.id === "string" && f.id.trim() && f.id.length <= 100 ? f.id : `field_${n}`;
    if (ids.has(id)) return { ok: false, error: "Placed field ids must be unique" };
    ids.add(id);
    const field: StoredField = { id, type: type as PlacedFieldType, pageNumber: page, x, y, width, height, recipientIndex, recipientEmail: email };
    if (typeof f.recipientName === "string" && f.recipientName.trim()) field.recipientName = f.recipientName.trim().slice(0, 200);
    if (typeof f.label === "string" && f.label.trim()) field.label = f.label.trim().slice(0, MAX_FIELD_LABEL);
    if (typeof f.required === "boolean") field.required = f.required;
    if (type === "select" || type === "radio") {
      const options = Array.isArray(f.options)
        ? f.options.filter((o): o is string => typeof o === "string").map((o) => o.trim()).filter(Boolean)
        : [];
      if (options.length < 2) return { ok: false, error: `${field.label ?? "A choice field"} on page ${page} needs at least two options` };
      if (options.length > MAX_OPTIONS || options.some((o) => o.length > MAX_OPTION_LENGTH)) {
        return { ok: false, error: `${field.label ?? "A choice field"} on page ${page} has too many or too long options` };
      }
      field.options = options;
    }
    if (type === "checkbox") field.mustTick = f.mustTick === true;
    fields.push(field);
  }
  return { ok: true, fields };
}

/**
 * Point every field at the signer currently at its index (name and email),
 * dropping fields whose signer no longer exists. The builder keeps fields by
 * signer position, so edits to a signer's email follow their fields.
 */
export function bindFieldsToSigners<F extends { recipientIndex: number; recipientEmail: string; recipientName: string }>(
  fields: F[], signers: { name: string; email: string }[],
): F[] {
  return fields.flatMap((f) => {
    const s = signers[f.recipientIndex];
    return s ? [{ ...f, recipientEmail: s.email.trim(), recipientName: s.name.trim() || s.email.trim() }] : [];
  });
}
