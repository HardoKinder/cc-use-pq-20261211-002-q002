import assert from "node:assert/strict";
import { test } from "node:test";
import { report } from "../src/report/audit.js";
import { attestationList, attestedSamples } from "../src/survey/attestations.js";
import { attestation, wellContract, witness } from "./fixtures.js";
import { scope as parseScope } from "../src/contracts/scope.js";

test("attestation input rejects an entry that names both a reference and a label", () => {
  assert.throws(() => attestationList({ format: "survey-attestation/1", attestations: [
    { attestation: "Both", leg: "LegA", item: "Image", reference: "CollarA", label: "EastEnd", from: 0, to: 10 },
  ] }), /exactly one/);
  assert.throws(() => attestationList({ format: "survey-attestation/1", attestations: [
    { attestation: "Neither", leg: "LegA", item: "Image", from: 0, to: 10 },
  ] }), /exactly one/);
  assert.throws(() => attestationList({ format: "survey-attestation/1", attestations: [
    attestation("Dup", "LegA", "Image", "CollarA", 0, 10),
    attestation("Dup", "LegA", "Image", "CollarA", 5, 20),
  ] }), /duplicate attestation/);
  assert.throws(() => attestationList({ format: "survey-attestation/1", attestations: [
    attestation("Tail", "LegA", "Image", "CollarA", 10, 10),
  ] }), /attestation end/);
});

test("the same local label across two wells resolves only when the scope says which", () => {
  const parsed = parseScope(wellContract());
  assert.deepEqual(parsed.labels.get("EastEnd"), ["PipeA", "PipeC"]);
  assert.deepEqual(parsed.references.get("CollarA"), ["PipeA"]);
  const rows = attestationList({ format: "survey-attestation/1", attestations: [
    attestation("One", "LegA", "Image", "CollarC", 0, 100),
  ] });
  assert.equal(attestedSamples(rows).get("LegA/Image")![0].reference, "CollarC");
});

test("a measurement attested to another well's reference cannot cover a declared well", async t => {
  const { fixture } = await import("./fixtures.js");
  const f = await fixture();
  t.after(f.close);
  // PipeA's measurement is re-attested to "CollarA", which this scope does not
  // register. The interval stays open rather than being credited to PipeA.
  await f.json("attestations.json", { format: "survey-attestation/1", attestations: [
    attestation("Bad", "First", "Metric", "CollarA", 0, 100),
  ] });
  const result = await report({ ...f.input, attestations: f.path("attestations.json") }, 18);
  assert.equal(result.zones[0].pieces[0].state, "undetermined");
  assert.equal(result.zones[1].state, "complete");
});

test("a sample is attested under a label the declared pipe does not carry", async t => {
  const { fixture } = await import("./fixtures.js");
  const f = await fixture();
  t.after(f.close);
  await f.json("scope.json", wellContract());
  // The observed samples declare PipeA; the correction names only the shared
  // label, which PipeA and PipeC both carry, so neither may claim it.
  await f.json("observations.json", { observations: [
    witness("AImage", "First", "Image", "Glass", 0, 100),
    witness("AMetric", "First", "Metric", "Glass", 0, 100),
  ] });
  await f.json("attestations.json", { format: "survey-attestation/1", attestations: [
    attestation("L1", "First", "Image", "EastEnd", 0, 100, "label"),
    attestation("L2", "First", "Metric", "EastEnd", 0, 100, "label"),
  ] });
  const result = await report({ ...f.input, attestations: f.path("attestations.json") }, 18);
  const piece = result.zones.find(zone => zone.pipe === "PipeA")!.pieces[0];
  assert.equal(piece.state, "undetermined");
});
