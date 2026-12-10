import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { record } from "../src/intake/delimited.js";
import { report, save, saved, verify } from "../src/report/audit.js";
import { saveSiteCheck, siteCheck } from "../src/report/site-check.js";
import { summary } from "../src/report/summary.js";
import { contract, fixture, attestation, wellContract, witness } from "./fixtures.js";

/** A leg whose measurement and image both declare the same local source pipe. */
function legSource(input: { leg: string; device: string; pipe: string; from: number; to: number;
  metric?: string; image?: string }) {
  const { leg, device, pipe, from, to, metric = "Metric", image = "Image" } = input;
  const begin = record(["B", leg, "1", "7", "9", device, pipe]);
  const measure = record(["S", leg, "2", "10", "12", "measurement", metric, String(from), String(to),
    "usable", "EastEnd 读数"]);
  const picture = record(["S", leg, "3", "11", "13", "image", image, String(from), String(to),
    "usable", "东端"]);
  const end = record(["E", leg, "4", "14", "15", "complete"]);
  return Buffer.concat([begin, measure, picture, end]);
}

async function wells() {
  const f = await fixture();
  await f.json("scope.json", wellContract());
  await writeFile(f.path("a.log"), legSource({ leg: "LegA", device: "Scout", pipe: "PipeA", from: 0, to: 100 }));
  await writeFile(f.path("c.log"), legSource({ leg: "LegC", device: "Probe", pipe: "PipeC", from: 0, to: 100 }));
  await f.json("sources.json", { sources: [
    { channel: "ChannelA", file: "a.log" }, { channel: "ChannelC", file: "c.log" },
  ] });
  await f.json("observations.json", { observations: [
    witness("AImage", "LegA", "Image", "Glass", 0, 100),
    witness("AMetric", "LegA", "Metric", "Glass", 0, 100),
    witness("CImage", "LegC", "Image", "Glass", 0, 100),
    witness("CMetric", "LegC", "Metric", "Glass", 0, 100),
  ] });
  return f;
}

function withAttestations(rows: unknown[]) {
  return { format: "survey-attestation/1", attestations: rows };
}

test("a shared local label is settled to the exact well by its physical reference", async t => {
  const f = await wells();
  t.after(f.close);
  await f.json("attestations.json", withAttestations([
    attestation("PhotoA", "LegA", "Image", "CollarA", 0, 100),
    attestation("MeterA", "LegA", "Metric", "CollarA", 0, 100),
    attestation("PhotoC", "LegC", "Image", "CollarC", 0, 100),
    attestation("MeterC", "LegC", "Metric", "CollarC", 0, 100),
  ]));
  const result = await report({ ...f.input, attestations: f.path("attestations.json") }, 18);
  for (const zone of result.zones) {
    assert.equal(zone.state, "complete");
    const piece = zone.pieces[0];
    assert.equal(piece.state, "covered");
    assert.equal(piece.image!.reference, zone.pipe === "PipeA" ? "CollarA" : "CollarC");
    assert.equal(piece.measurement!.reference, piece.image!.reference);
    assert.deepEqual(piece.image!.marks, zone.pipe === "PipeA" ? ["PhotoA"] : ["PhotoC"]);
  }
});

test("a label-only attestation leaves two valid wells undetermined", async t => {
  const f = await wells();
  t.after(f.close);
  // Both of PipeA's samples only cite the local label, which both wells carry.
  // PipeC's own leg is unattested, so its declared registration still stands.
  await f.json("attestations.json", withAttestations([
    attestation("PhotoA", "LegA", "Image", "EastEnd", 0, 100, "label"),
    attestation("MeterA", "LegA", "Metric", "EastEnd", 0, 100, "label"),
  ]));
  const result = await report({ ...f.input, attestations: f.path("attestations.json") }, 18);
  assert.deepEqual(result.zones.map(zone => [zone.pipe, zone.state, zone.covered]), [
    ["PipeA", "incomplete", 0], ["PipeC", "complete", 100],
  ]);
  assert.ok(result.zones.every(zone => zone.pieces[0].state === "undetermined" ||
    zone.pieces[0].image!.leg === "LegC"));
});

test("a completely covered neighbouring well is not credited by ambiguous material", async t => {
  const f = await wells();
  t.after(f.close);
  await f.json("attestations.json", withAttestations([
    // PipeC is fully confirmed. PipeA's own records only cite the shared label.
    attestation("PhotoC", "LegC", "Image", "CollarC", 0, 100),
    attestation("MeterC", "LegC", "Metric", "CollarC", 0, 100),
    attestation("PhotoA", "LegA", "Image", "EastEnd", 0, 100, "label"),
    attestation("MeterA", "LegA", "Metric", "EastEnd", 0, 100, "label"),
  ]));
  const result = await report({ ...f.input, attestations: f.path("attestations.json") }, 18);
  const byPipe = new Map(result.zones.map(zone => [zone.pipe, zone]));
  assert.equal(byPipe.get("PipeC")!.state, "complete");
  assert.deepEqual(byPipe.get("PipeC")!.pieces[0].image!.marks, ["PhotoC"]);
  assert.equal(byPipe.get("PipeA")!.state, "incomplete");
  assert.equal(byPipe.get("PipeA")!.pieces[0].state, "undetermined");
});

test("a neighbouring well's sound coverage survives when the ambiguous leg is read afterwards", async t => {
  const f = await wells();
  t.after(f.close);
  // PipeC is attested only at the opening of its samples: still the whole
  // record, but the marker that was consulted is the opening correction.
  await f.json("attestations.json", withAttestations([
    attestation("PhotoC", "LegC", "Image", "CollarC", 0, 10),
    attestation("MeterC", "LegC", "Metric", "CollarC", 0, 10),
    attestation("PhotoA", "LegA", "Image", "EastEnd", 0, 100, "label"),
    attestation("MeterA", "LegA", "Metric", "EastEnd", 0, 100, "label"),
  ]));
  const result = await report({ ...f.input, attestations: f.path("attestations.json") }, 18);
  const byPipe = new Map(result.zones.map(zone => [zone.pipe, zone.pieces[0]]));
  assert.equal(byPipe.get("PipeC")!.state, "covered");
  assert.deepEqual(byPipe.get("PipeC")!.image!.marks, ["PhotoC"]);
  assert.equal(byPipe.get("PipeC")!.image!.reference, "CollarC");
  assert.equal(byPipe.get("PipeA")!.state, "undetermined");
});

test("swapping in another well's identically named record is detected at review", async t => {
  const f = await wells();
  t.after(f.close);
  await f.json("attestations.json", withAttestations([
    attestation("PhotoA", "LegA", "Image", "CollarA", 0, 100),
    attestation("MeterA", "LegA", "Metric", "CollarA", 0, 100),
    attestation("PhotoC", "LegC", "Image", "CollarC", 0, 100),
    attestation("MeterC", "LegC", "Metric", "CollarC", 0, 100),
  ]));
  const archive = f.path("audit.json");
  const issued = await save({ ...f.input, attestations: f.path("attestations.json") }, 18, archive);
  const template = { check: "Site", inspector: "Onsite", pipe: "PipeA", zone: "Arch",
    from: 20, to: 40, image: "Image", metric: "Metric",
    observed: 19, received: 21, result: "agrees" };
  // The same-named record from the neighbouring well is presented as PipeA's.
  const draft = { format: "survey-site/1", audit: issued.checksum,
    inspectors: [{ label: "Onsite", jurisdiction: ["PipeA"] }],
    checks: [{ ...template, reference: "CollarC" }] };
  await f.json("onsite.json", draft);
  const signed = await saveSiteCheck(archive, f.path("onsite.json"), 22, f.path("signed.json"));
  assert.equal(signed.result.results[0].state, "replaced_reference");
});

test("an attestation covering only the opening still binds the whole sample", async t => {
  const f = await wells();
  t.after(f.close);
  // Attestations bind a sample, not an interval. A correction that only reached
  // the opening of the record must still identify the sample's well.
  await f.json("attestations.json", withAttestations([
    attestation("PhotoA", "LegA", "Image", "CollarA", 0, 20),
    attestation("MeterA", "LegA", "Metric", "CollarA", 0, 100),
  ]));
  const result = await report({ ...f.input, attestations: f.path("attestations.json") }, 18);
  const zone = result.zones.find(row => row.pipe === "PipeA")!;
  assert.equal(zone.state, "complete");
  assert.equal(zone.pieces[0].image!.reference, "CollarA");
  assert.deepEqual(zone.pieces[0].image!.marks, ["PhotoA"]);
  const archive = f.path("saved.json");
  await save({ ...f.input, attestations: f.path("attestations.json") }, 18, archive);
  const aggregate = await summary(archive, "PipeA");
  assert.equal(aggregate.rows[0].byFinding.complete, 100);
  assert.equal(aggregate.rows[0].byFinding.undetermined, 0);
});

test("attestations that disagree inside the sample stay undetermined", async t => {
  const f = await wells();
  t.after(f.close);
  await f.json("attestations.json", withAttestations([
    attestation("PhotoA", "LegA", "Image", "CollarA", 0, 100),
    attestation("PhotoA2", "LegA", "Image", "CollarC", 0, 100),
    attestation("MeterA", "LegA", "Metric", "CollarA", 0, 100),
  ]));
  const result = await report({ ...f.input, attestations: f.path("attestations.json") }, 18);
  const zone = result.zones.find(row => row.pipe === "PipeA")!;
  assert.equal(zone.state, "incomplete");
  assert.equal(zone.pieces[0].state, "undetermined");
});

test("physical readback names the source marker and notices a same-name replacement", async t => {
  const f = await wells();
  t.after(f.close);
  await f.json("attestations.json", withAttestations([
    attestation("PhotoA", "LegA", "Image", "CollarA", 0, 100),
    attestation("MeterA", "LegA", "Metric", "CollarA", 0, 100),
    attestation("PhotoC", "LegC", "Image", "CollarC", 0, 100),
    attestation("MeterC", "LegC", "Metric", "CollarC", 0, 100),
  ]));
  const archive = f.path("audit.json");
  const issued = await save({ ...f.input, attestations: f.path("attestations.json") }, 18, archive);
  const template = { check: "Site", inspector: "Onsite", pipe: "PipeA", zone: "Arch",
    from: 20, to: 40, image: "Image", metric: "Metric", reference: "CollarA",
    observed: 19, received: 21, result: "agrees" };
  const draft = { format: "survey-site/1", audit: issued.checksum,
    inspectors: [{ label: "Onsite", jurisdiction: ["PipeA", "PipeC"] }],
    checks: [template, { ...template, check: "Swapped", reference: "CollarC" },
      { ...template, check: "WrongSample", image: "Other" }] };
  await f.json("onsite.json", draft);
  const packet = f.path("onsite.json");
  const signed = await saveSiteCheck(archive, packet, 22, f.path("signed.json"));
  const [verified, swapped, replaced] = signed.result.results;
  assert.equal(verified.state, "verified");
  assert.deepEqual(verified.marks, { image: ["PhotoA"], measurement: ["MeterA"] });
  assert.equal(verified.reference, "CollarA");
  assert.equal(swapped.state, "replaced_reference");
  assert.equal(replaced.state, "replaced_sample");
  const live = await siteCheck(archive, packet, 22);
  assert.deepEqual(live.results.map(row => row.state), ["verified", "replaced_reference", "replaced_sample"]);
});

test("without attestations the declared well keeps its previous coverage", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.json("scope.json", contract());
  const result = await report(f.input, 18);
  assert.deepEqual(result.zones.map(zone => [zone.pipe, zone.state]), [["PipeA", "complete"], ["PipeB", "complete"]]);
  assert.deepEqual(result.zones[0].pieces[0].image!.marks, ["declared"]);
});

test("a sample attested to exactly one well is not borrowed by the other", async t => {
  const f = await wells();
  t.after(f.close);
  // Only PipeC's leg carries attestations; PipeA's leg has none but declares PipeA.
  await f.json("attestations.json", withAttestations([
    attestation("PhotoC", "LegC", "Image", "CollarC", 0, 100),
    attestation("MeterC", "LegC", "Metric", "CollarC", 0, 100),
    attestation("PhotoA", "LegA", "Image", "CollarA", 0, 100),
    attestation("MeterA", "LegA", "Metric", "CollarA", 0, 100),
  ]));
  const result = await report({ ...f.input, attestations: f.path("attestations.json") }, 18);
  const byPipe = new Map(result.zones.map(zone => [zone.pipe, zone.pieces[0]]));
  assert.equal(byPipe.get("PipeA")!.image!.leg, "LegA");
  assert.equal(byPipe.get("PipeC")!.image!.leg, "LegC");
});

test("an ambiguous stray measurement does not spoil the neighbour's confirmed interval", async t => {
  const f = await wells();
  t.after(f.close);
  await f.json("attestations.json", withAttestations([
    // PipeC's pair is confirmed. A stray PipeA measurement also spans the
    // interval but cites only the shared label, so it might be PipeC's. It must
    // not turn PipeC's complete pair into contradictory evidence.
    attestation("PhotoC", "LegC", "Image", "CollarC", 0, 100),
    attestation("MeterC", "LegC", "Metric", "CollarC", 0, 100),
    attestation("MeterA", "LegA", "Metric", "EastEnd", 0, 100, "label"),
  ]));
  const result = await report({ ...f.input, attestations: f.path("attestations.json") }, 18);
  const c = result.zones.find(zone => zone.pipe === "PipeC")!;
  assert.equal(c.state, "complete");
  assert.equal(c.pieces[0].measurement!.leg, "LegC");
});

test("an archive issued without attestations still verifies and reads back", async t => {
  const f = await fixture();
  t.after(f.close);
  const archive = f.path("legacy.json");
  const issued = await save(f.input, 18, archive);
  // The digest is absent exactly as it was before sample attestations existed.
  assert.equal("attestationDigest" in issued.report, false);
  assert.equal((await verify(f.input, archive)).verified, true);
  const shown = await saved(archive);
  assert.equal(shown.checksum, issued.checksum);
  const piece = shown.report.zones[0].pieces[0];
  assert.deepEqual(piece.image!.marks, ["declared"]);
  assert.equal(piece.image!.reference, undefined);
});

test("a physical reference outranks an ambiguous label for the same sample", async t => {
  const f = await wells();
  t.after(f.close);
  // PhotoC has both an opening reference and a whole-interval label; the
  // reference names the well, so the sample is not left unpaired.
  await f.json("attestations.json", withAttestations([
    attestation("PhotoC", "LegC", "Image", "CollarC", 0, 10),
    attestation("PhotoCLabel", "LegC", "Image", "EastEnd", 0, 100, "label"),
    attestation("MeterC", "LegC", "Metric", "CollarC", 0, 100),
  ]));
  const result = await report({ ...f.input, attestations: f.path("attestations.json") }, 18);
  const c = result.zones.find(zone => zone.pipe === "PipeC")!;
  assert.equal(c.state, "complete");
  assert.equal(c.pieces[0].image!.reference, "CollarC");
  assert.deepEqual(c.pieces[0].image!.marks, ["PhotoC", "PhotoCLabel"]);
});

test("a measurement is paired to the well its reference names, not the leg it was recorded on", async t => {
  const f = await wells();
  t.after(f.close);
  // LegA's measurement is corrected to CollarC while its image stays on
  // CollarA. Each well gets only the half that belongs to it, so neither is
  // complete and the mis-filed image does not pair with the corrected reading.
  await f.json("attestations.json", withAttestations([
    attestation("PhotoA", "LegA", "Image", "CollarA", 0, 100),
    attestation("MeterA", "LegA", "Metric", "CollarC", 0, 100),
  ]));
  const result = await report({ ...f.input, attestations: f.path("attestations.json") }, 18);
  const byPipe = new Map(result.zones.map(zone => [zone.pipe, zone]));
  assert.equal(byPipe.get("PipeA")!.state, "incomplete");
  assert.equal(byPipe.get("PipeA")!.pieces[0].state, "no_measurement");
  assert.equal(byPipe.get("PipeC")!.state, "complete");
  assert.equal(byPipe.get("PipeC")!.pieces[0].measurement!.reference, "CollarC");
  assert.equal(byPipe.get("PipeC")!.pieces[0].image!.leg, "LegC");
});

test("two labels carried by the same single well are still permitted", async t => {
  const f = await wells();
  t.after(f.close);
  // A well may register more than one local label; either may attest it.
  const scope = wellContract();
  scope.pipes[0].labels = ["EastEnd", "OldEast"];
  await f.json("scope.json", scope);
  await f.json("attestations.json", withAttestations([
    attestation("PhotoA", "LegA", "Image", "OldEast", 0, 100, "label"),
    attestation("MeterA", "LegA", "Metric", "CollarA", 0, 100),
  ]));
  const result = await report({ ...f.input, attestations: f.path("attestations.json") }, 18);
  const a = result.zones.find(zone => zone.pipe === "PipeA")!;
  assert.equal(a.state, "complete");
});
