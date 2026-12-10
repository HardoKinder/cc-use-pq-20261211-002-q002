import { collect, integer, label, mapFields, sorted } from "../contracts/scalar.js";

/**
 * A sample carries only a local label. An attestation binds a sub-interval of
 * one recorded sample to a real physical reference (or to a local label that
 * the scope registers on one or more pipes). Attestations may cover just the
 * opening part of a sample, so several of them can overlap one another.
 */
export interface Attestation {
  attestation: string;
  leg: string;
  item: string;
  reference?: string;
  label?: string;
  from: number;
  to: number;
}

export function attestationList(raw: unknown): Attestation[] {
  const data = mapFields(raw, ["format", "attestations"], "sample attestation");
  if (data.format !== "survey-attestation/1") {
    throw new Error("invalid sample attestation format");
  }
  const rows = collect(data.attestations, 40_000, value => {
    const row = mapFields(value, ["attestation", "leg", "item", "reference", "label", "from", "to"],
      "attestation entry");
    const from = integer(row.from, "attestation start");
    const hasReference = row.reference !== undefined;
    const hasLabel = row.label !== undefined;
    if (hasReference === hasLabel) {
      throw new Error("attestation must name exactly one physical reference or local label");
    }
    return {
      attestation: label(row.attestation, "attestation"),
      leg: label(row.leg, "attested leg"),
      item: label(row.item, "attested item"),
      reference: hasReference ? label(row.reference, "physical reference") : undefined,
      label: hasLabel ? label(row.label, "local label") : undefined,
      from,
      to: integer(row.to, "attestation end", from + 1),
    };
  });
  if (new Set(rows.map(row => row.attestation)).size !== rows.length) {
    throw new Error("duplicate attestation");
  }
  return rows.sort((a, b) => sorted(a.leg, b.leg) || sorted(a.item, b.item) ||
    a.from - b.from || a.to - b.to || sorted(a.attestation, b.attestation));
}

export type AttestationRegistry = Map<string, Attestation[]>;

export function attestedSamples(rows: readonly Attestation[]): AttestationRegistry {
  const result: AttestationRegistry = new Map();
  for (const row of rows) {
    const key = row.leg + "/" + row.item;
    const list = result.get(key) ?? [];
    list.push(row);
    result.set(key, list);
  }
  return result;
}
