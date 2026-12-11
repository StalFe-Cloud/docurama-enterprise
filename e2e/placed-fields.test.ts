/// <reference types="bun-types" />

/**
 * Fields placed in the Document Builder, as checked when an envelope is sent
 * (src/lib/placed-fields.ts): every field sits on a real page, inside it, and
 * belongs to a signer; only the keys the signing page and seal read are kept.
 *
 * Pure, no server. Run: bun test e2e/placed-fields.test.ts
 */

import { describe, expect, test } from "bun:test";
import { bindFieldsToSigners, checkPlacedFields, MAX_PLACED_FIELDS } from "../src/lib/placed-fields";

const SIGNERS = ["bob@example.com", "Carol@Example.com"];
const field = (over: Record<string, unknown> = {}) => ({
  id: "f1", type: "signature", pageNumber: 1, x: 10, y: 20, width: 25, height: 6,
  recipientIndex: 0, recipientEmail: "bob@example.com", recipientName: "Bob", label: "Signature", required: true,
  ...over,
});

describe("checkPlacedFields", () => {
  test("no fields is fine", () => {
    expect(checkPlacedFields(undefined, SIGNERS, 2)).toEqual({ ok: true, fields: [] });
    expect(checkPlacedFields([], SIGNERS, 2)).toEqual({ ok: true, fields: [] });
  });

  test("binds each field to its signer by email, whatever the case or index sent", () => {
    const r = checkPlacedFields([field({ recipientEmail: " CAROL@example.com ", recipientIndex: 0 })], SIGNERS, 2);
    if (!r.ok) throw new Error(r.error);
    expect(r.fields[0].recipientEmail).toBe("carol@example.com");
    expect(r.fields[0].recipientIndex).toBe(1);
  });

  test("keeps only known keys: a sender cannot pre-fill a value", () => {
    const r = checkPlacedFields([field({ type: "text", value: "pre-filled by sender", extra: 1, __proto__x: 2 })], SIGNERS, 1);
    if (!r.ok) throw new Error(r.error);
    expect(Object.keys(r.fields[0]).sort()).toEqual(
      ["height", "id", "label", "pageNumber", "recipientEmail", "recipientIndex", "recipientName", "required", "type", "width", "x", "y"],
    );
    expect((r.fields[0] as unknown as Record<string, unknown>).value).toBeUndefined();
  });

  test("refuses a field for someone who is not a signer on the envelope", () => {
    const r = checkPlacedFields([field({ recipientEmail: "alice@example.com" })], SIGNERS, 1);
    expect(r).toEqual({ ok: false, error: "A placed field is assigned to alice@example.com, who is not a signer on this envelope" });
    expect(checkPlacedFields([field({ recipientEmail: "" })], SIGNERS, 1).ok).toBe(false);
  });

  test("refuses pages the document does not have", () => {
    expect(checkPlacedFields([field({ pageNumber: 3 })], SIGNERS, 2)).toEqual({
      ok: false, error: "Placed field 1 is on page 3, but the document has 2 pages",
    });
    for (const pageNumber of [0, -1, 1.5, "1", null]) {
      expect(checkPlacedFields([field({ pageNumber })], SIGNERS, 2).ok).toBe(false);
    }
  });

  test("refuses positions and sizes outside the page", () => {
    for (const over of [{ x: -1 }, { y: 101 }, { width: 0 }, { height: Number.NaN }, { x: "10" }, { width: Infinity }]) {
      expect(checkPlacedFields([field(over)], SIGNERS, 1).ok).toBe(false);
    }
  });

  test("refuses unknown types, non-objects, duplicate ids and too many fields", () => {
    expect(checkPlacedFields([field({ type: "script" })], SIGNERS, 1).ok).toBe(false);
    expect(checkPlacedFields(["x"], SIGNERS, 1).ok).toBe(false);
    expect(checkPlacedFields({ length: 1 }, SIGNERS, 1).ok).toBe(false);
    expect(checkPlacedFields([field(), field()], SIGNERS, 1)).toEqual({ ok: false, error: "Placed field ids must be unique" });
    const many = Array.from({ length: MAX_PLACED_FIELDS + 1 }, (_, i) => field({ id: `f${i}` }));
    expect(checkPlacedFields(many, SIGNERS, 1).ok).toBe(false);
  });

  test("gives a field without an id one", () => {
    const r = checkPlacedFields([field({ id: undefined }), field({ id: "" })], SIGNERS, 1);
    if (!r.ok) throw new Error(r.error);
    expect(r.fields.map((f) => f.id)).toEqual(["field_1", "field_2"]);
  });

  test("choice fields need two to MAX_OPTIONS options; blanks are dropped", () => {
    expect(checkPlacedFields([field({ type: "select", options: ["Only one", "  "] })], SIGNERS, 1).ok).toBe(false);
    expect(checkPlacedFields([field({ type: "radio" })], SIGNERS, 1).ok).toBe(false);
    const r = checkPlacedFields([field({ type: "select", options: [" Yes ", "", "No", 3] })], SIGNERS, 1);
    if (!r.ok) throw new Error(r.error);
    expect(r.fields[0].options).toEqual(["Yes", "No"]);
  });

  test("checkbox keeps mustTick as a strict boolean; labels are trimmed and capped", () => {
    const r = checkPlacedFields([field({ type: "checkbox", mustTick: "yes", label: `  ${"L".repeat(120)}  ` })], SIGNERS, 1);
    if (!r.ok) throw new Error(r.error);
    expect(r.fields[0].mustTick).toBe(false);
    expect(r.fields[0].label).toHaveLength(80);
  });
});

describe("bindFieldsToSigners", () => {
  test("re-points fields at the signer now at their index and drops orphans", () => {
    const fields = [
      { id: "a", recipientIndex: 0, recipientEmail: "old@example.com", recipientName: "Old" },
      { id: "b", recipientIndex: 1, recipientEmail: "", recipientName: "Signer 2" },
      { id: "c", recipientIndex: 2, recipientEmail: "gone@example.com", recipientName: "Gone" },
    ];
    const bound = bindFieldsToSigners(fields, [{ name: "Bob", email: " bob@example.com " }, { name: "", email: "carol@example.com" }]);
    expect(bound).toEqual([
      { id: "a", recipientIndex: 0, recipientEmail: "bob@example.com", recipientName: "Bob" },
      { id: "b", recipientIndex: 1, recipientEmail: "carol@example.com", recipientName: "carol@example.com" },
    ]);
  });
});
