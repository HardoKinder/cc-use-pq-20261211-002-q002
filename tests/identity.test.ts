import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { record } from "../src/intake/delimited.js";
import { evidence, report, save, verify, type Inputs } from "../src/report/audit.js";
import { saveSiteCheck, siteCheck, verifySiteCheck } from "../src/report/site-check.js";
import { summary } from "../src/report/summary.js";

const begin = (leg: string, minute: number, received: number, device: string, pipe: string) =>
  record(["B", leg, "1", String(minute), String(received), device, pipe]);
const usable = (leg: string, sequence: number, minute: number, received: number,
  channel: string, item: string, from: number, to: number, note: string) =>
  record(["S", leg, String(sequence), String(minute), String(received), channel, item,
    String(from), String(to), "usable", note]);
const finish = (leg: string, sequence: number, minute: number, received: number) =>
  record(["E", leg, String(sequence), String(minute), String(received), "complete"]);

function confirmation(id: string, observer: string, leg: string, item: string) {
  return { id, observer, leg, item, from: 0, to: 100, observed: 20, delivered: 22, state: "confirmed" };
}

/**
 * Several trial wells all carry a local label "EastEnd" and leg registrations are
 * not uniformly numbered. WellA has old photos confirmed by physical references and
 * a later run whose samples are confirmed the same way; WellB's independent leg
 * registers a measurement under the same label.
 */
async function identity() {
  const root = await mkdtemp(join(tmpdir(), "survey-identity-"));
  const path = (name: string) => join(root, name);
  const json = (name: string, data: unknown) => writeFile(path(name), JSON.stringify(data));
  const scope = {
    format: "survey-scope/1",
    edition: "Identity",
    pipes: [
      { id: "WellA", length: 120, zones: [{ zone: "Arch", from: 0, to: 100, witnesses: 2 }] },
      { id: "WellB", length: 120, zones: [{ zone: "Drain", from: 0, to: 100, witnesses: 1 }] },
    ],
    devices: [
      { device: "Older", pipes: ["WellA"], from: 0, to: 40 },
      { device: "Newer", pipes: ["WellA"], from: 0, to: 40 },
      { device: "Probe", pipes: ["WellB"], from: 0, to: 40 },
    ],
    observers: [
      { observer: "Ada", team: "North", pipes: ["WellA"] },
      { observer: "Ben", team: "South", pipes: ["WellA"] },
      { observer: "Cid", team: "East", pipes: ["WellB"] },
    ],
  };
  const oldRunImage = usable("OldRun", 2, 10, 12, "image", "EastEnd", 0, 100, "存档照片 东端");
  const oldRun = Buffer.concat([
    begin("OldRun", 7, 9, "Older", "WellA"),
    oldRunImage,
    usable("OldRun", 3, 10, 12, "measurement", "Metric", 0, 100, "存档测量"),
    finish("OldRun", 4, 14, 15),
  ]);
  const reRun = Buffer.concat([
    begin("ReRun", 16, 17, "Newer", "WellA"),
    usable("ReRun", 2, 18, 19, "image", "EastEnd", 0, 100, "复查照片 东端"),
    usable("ReRun", 3, 18, 19, "measurement", "Metric", 0, 100, "复检测量"),
    finish("ReRun", 4, 20, 21),
  ]);
  const foreignMetric = usable("NewRun", 2, 10, 12, "measurement", "EastEnd", 0, 100, "另一管井的测量 东端");
  const newRun = Buffer.concat([
    begin("NewRun", 7, 9, "Probe", "WellB"),
    foreignMetric,
    usable("NewRun", 3, 11, 13, "image", "Photo", 0, 100, "照片"),
    finish("NewRun", 4, 14, 15),
  ]);
  const observations = [
    confirmation("AOne", "Ada", "OldRun", "EastEnd"),
    confirmation("ATwo", "Ada", "OldRun", "Metric"),
    confirmation("AThree", "Ada", "ReRun", "EastEnd"),
    confirmation("AFour", "Ada", "ReRun", "Metric"),
    confirmation("BOne", "Ben", "OldRun", "EastEnd"),
    confirmation("BTwo", "Ben", "OldRun", "Metric"),
    confirmation("BThree", "Ben", "ReRun", "EastEnd"),
    confirmation("BFour", "Ben", "ReRun", "Metric"),
    confirmation("COne", "Cid", "NewRun", "EastEnd"),
    confirmation("CTwo", "Cid", "NewRun", "Photo"),
  ];
  await writeFile(path("a.log"), Buffer.concat([oldRun, reRun]));
  await writeFile(path("b.log"), newRun);
  await json("scope.json", scope);
  await json("sources.json", { sources: [{ channel: "RecorderA", file: "a.log" },
    { channel: "RecorderB", file: "b.log" }] });
  await json("observations.json", { observations });
  const input: Inputs = { scope: path("scope.json"), sources: path("sources.json"),
    observations: path("observations.json"), width: 512 };
  return { path, json, input, oldRunImage, foreignMetric,
    close: () => rm(root, { recursive: true, force: true }) };
}

test("same-labelled samples map to their exact pipe and tied valid candidates read as undetermined", async t => {
  const f = await identity();
  t.after(f.close);
  const state = await report(f.input, 25);
  assert.deepEqual(state.sessions.map(row => [row.id, row.pipe, row.status]), [
    ["NewRun", "WellB", "complete"], ["OldRun", "WellA", "complete"], ["ReRun", "WellA", "complete"],
  ]);
  const [wellA, wellB] = state.zones;
  assert.deepEqual(wellA.pieces.map(row => [row.from, row.to, row.state]), [[0, 100, "undetermined"]]);
  assert.equal(wellA.covered, 0);
  assert.equal(wellA.state, "incomplete");
  assert.equal(wellB.state, "complete");
  assert.equal(wellB.covered, 100);
  assert.equal(wellB.pieces[0].measurement!.leg, "NewRun");
  assert.equal(wellB.pieces[0].measurement!.item, "EastEnd");
  assert.equal(wellB.pieces[0].image!.item, "Photo");
  const archive = f.path("audit.json");
  await save(f.input, 25, archive);
  const aggregate = await summary(archive);
  assert.equal(aggregate.rows.find(row => row.pipe === "WellA")!.byFinding.undetermined, 100);
  assert.equal(aggregate.rows.find(row => row.pipe === "WellB")!.byFinding.complete, 100);
  assert.deepEqual(aggregate.outstanding, [{ pipe: "WellA", zone: "Arch", length: 100, covered: 0 }]);
});

test("field read-back names the source marker and a same-labelled record from another pipe is detected", async t => {
  const f = await identity();
  t.after(f.close);
  const archive = f.path("audit.json");
  const issued = await save(f.input, 25, archive);
  const template = { check: "Full", inspector: "Onsite", pipe: "WellB", zone: "Drain",
    from: 0, to: 100, image: "Photo", metric: "EastEnd", observed: 26, received: 28, result: "agrees" };
  const packet = { format: "survey-site/1", audit: issued.checksum,
    inspectors: [{ label: "Onsite", jurisdiction: ["WellA", "WellB"] }],
    checks: [
      template,
      { ...template, check: "Bound", imageLeg: "NewRun", metricLeg: "NewRun" },
      { ...template, check: "Head", from: 0, to: 40 },
      { ...template, check: "Swap", metricLeg: "OldRun" },
      { ...template, check: "Amb", pipe: "WellA", zone: "Arch", image: "EastEnd", metric: "Metric" },
    ] };
  await f.json("onsite.json", packet);
  const signed = f.path("signed.json");
  const out = await saveSiteCheck(archive, f.path("onsite.json"), 30, signed);
  const byCheck = new Map(out.result.results.map(row => [row.check, row]));
  assert.equal(byCheck.get("Onsite/Amb")!.state, "undetermined");
  assert.equal(byCheck.get("Onsite/Amb")!.sources, undefined);
  const used = { image: [{ leg: "NewRun", item: "Photo" }], measurement: [{ leg: "NewRun", item: "EastEnd" }] };
  assert.equal(byCheck.get("Onsite/Full")!.state, "verified");
  assert.deepEqual(byCheck.get("Onsite/Full")!.sources, used);
  assert.equal(byCheck.get("Onsite/Bound")!.state, "verified");
  assert.deepEqual(byCheck.get("Onsite/Bound")!.sources, used);
  assert.equal(byCheck.get("Onsite/Head")!.state, "verified");
  assert.deepEqual(byCheck.get("Onsite/Head")!.sources, used);
  assert.equal(byCheck.get("Onsite/Swap")!.state, "replaced_sample");
  assert.deepEqual(byCheck.get("Onsite/Swap")!.sources, used);
  assert.equal((await verifySiteCheck(archive, f.path("onsite.json"), signed)).verified, true);
  const corrected = { ...packet, checks: packet.checks.map(row =>
    row.check === "Swap" ? { ...row, metricLeg: "NewRun" } : row) };
  await f.json("onsite.json", corrected);
  const rerun = await siteCheck(archive, f.path("onsite.json"), 30);
  assert.equal(rerun.results.find(row => row.check === "Onsite/Swap")!.state, "verified");
});

test("read-back of the same confirmation returns the exact source record for the named marker", async t => {
  const f = await identity();
  t.after(f.close);
  const archive = f.path("audit.json");
  const issued = await save(f.input, 25, archive);
  assert.equal((await verify(f.input, archive)).checksum, issued.checksum);
  assert.equal(issued.report.sessions.find(row => row.id === "NewRun")!.pipe, "WellB");
  const exact = await evidence(archive, f.input.sources, "NewRun", "EastEnd");
  assert.deepEqual(Buffer.from(exact.originalBase64, "base64"), f.foreignMetric);
  const local = await evidence(archive, f.input.sources, "OldRun", "EastEnd");
  assert.deepEqual(Buffer.from(local.originalBase64, "base64"), f.oldRunImage);
  assert.notDeepEqual(Buffer.from(local.originalBase64, "base64"), Buffer.from(exact.originalBase64, "base64"));
});
