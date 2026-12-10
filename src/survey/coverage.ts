import type { Scope, Track, Zone } from "../contracts/scope.js";
import { sorted } from "../contracts/scalar.js";
import type { Attestation, AttestationRegistry } from "./attestations.js";
import type { Leg } from "./legs.js";
import type { Evidence, Observation } from "./observations.js";
import type { SourceRange } from "../intake/delimited.js";

type Sample = Leg["samples"][number];
interface Candidate {
  sample: Sample;
  leg: Leg;
  observations: Observation[];
  contested: boolean;
}

function key(sample: Pick<Sample, "leg" | "item">) {
  return sample.leg + "/" + sample.item;
}

/** Pipes that a sample could plausibly belong to, from its reference or local label. */
function ownersOf(row: Attestation, scope: Scope): string[] | undefined {
  return row.reference !== undefined ? scope.references.get(row.reference) : scope.labels.get(row.label!);
}

/** Every pipe a sample could belong to, from its declaration and attestations. */
function plausible(sample: Sample, leg: Leg, scope: Scope, attested: AttestationRegistry) {
  const pipes = new Set<string>([leg.pipe]);
  for (const row of attested.get(key(sample)) ?? []) {
    for (const owner of ownersOf(row, scope) ?? []) {
      pipes.add(owner);
    }
  }
  return pipes;
}

function describe(sample: Sample, leg: Leg, scope: Scope,
  attested: AttestationRegistry): Identity {
  const present = attested.get(key(sample)) ?? [];
  if (present.length === 0) {
    // No attestation at all: only the source registration is available. A pipe
    // that registers a physical reference lends it to its declared samples.
    return { kind: "declared", pipes: new Set([leg.pipe]),
      reference: scope.pipes.get(leg.pipe)?.reference, marks: ["declared"], determinate: true };
  }
  // A correction binds a sample, not an interval: an attestation that covers
  // only the opening still identifies the whole record. Every attestation for
  // the sample is therefore considered, wherever on the sample it sits.
  const marks = present.map(row => row.attestation).sort(sorted);
  const references = new Set(present.filter(row => row.reference !== undefined).map(row => row.reference!));
  const unresolved: Identity = { kind: "label", pipes: new Set([...plausible(sample, leg, scope, attested),
    leg.pipe]), marks, determinate: false };

  // A single physical reference is authoritative: it names one real well even
  // if a label attestation for the same sample is ambiguous.
  if (references.size > 1) {
    return unresolved;
  }
  if (references.size === 1) {
    const reference = [...references][0];
    const owners = scope.references.get(reference);
    if (!owners || owners.length !== 1) {
      return unresolved;
    }
    return { kind: "reference", pipes: new Set(owners), reference, marks, determinate: true };
  }
  // No reference: local labels alone. One label shared by several wells is not
  // enough to pick one, so the sample stays open.
  const pipes = new Set<string>();
  for (const row of present) {
    const owners = ownersOf(row, scope);
    if (!owners || owners.length === 0) {
      return unresolved;
    }
    for (const owner of owners) {
      pipes.add(owner);
    }
  }
  return { kind: "label", pipes, marks, determinate: pipes.size === 1 };
}

/**
 * How one recorded sample is tied to a real well for an interval.
 *
 * `pipes` is the set of wells the interval could belong to. A determinate
 * identity names exactly one; an ambiguous one (a local label carried by
 * several wells, or a reference registered twice) names more. `marks` lists the
 * attestations that were actually consulted, so a later readback can say which
 * source marker was used.
 */
interface Identity {
  kind: "reference" | "label" | "declared";
  pipes: Set<string>;
  reference?: string;
  marks: string[];
  determinate: boolean;
}

interface SelectedEvidence {
  leg: string;
  item: string;
  device: string;
  origin: SourceRange;
  witnesses: string[];
  reference?: string;
  marks: string[];
}

interface Piece {
  from: number;
  to: number;
  state: "covered" | "no_measurement" | "no_image" | "insufficient_witnesses" |
    "contradictory_evidence" | "undetermined";
  measurement?: SelectedEvidence;
  image?: SelectedEvidence;
}

export interface Finding {
  pipe: string;
  zone: string;
  from: number;
  to: number;
  state: "complete" | "incomplete";
  covered: number;
  pieces: Piece[];
}

/** The one well an identity settles on for this pipe, or nothing when it stays open. */
function identityKey(identity: Identity, pipe: string): string | undefined {
  if (!identity.determinate || identity.pipes.size !== 1 || !identity.pipes.has(pipe)) {
    return undefined;
  }
  return pipe;
}

/**
 * Two determinate identities describe the same well only when they name the
 * same pipe and do not cite two different physical references for it.
 */
function consistent(a: Identity, b: Identity, pipe: string) {
  if (identityKey(a, pipe) === undefined || identityKey(b, pipe) === undefined) {
    return false;
  }
  return a.reference === undefined || b.reference === undefined || a.reference === b.reference;
}

function candidates(sessions: Leg[], evidence: Evidence) {
  const contest = new Set(evidence.conflicts);
  const observations = new Map<string, Observation[]>();
  for (const receipt of evidence.acknowledgments) {
    const tag = receipt.leg + "/" + receipt.item;
    const list = observations.get(tag) ?? [];
    list.push(receipt);
    observations.set(tag, list);
  }
  const list: Candidate[] = [];
  for (const leg of sessions) {
    if (leg.status !== "complete") {
      continue;
    }
    for (const sample of leg.samples) {
      list.push({ sample, leg, observations: observations.get(key(sample)) ?? [],
        contested: contest.has(key(sample)) });
    }
  }
  return list;
}

function orderCandidate(a: Candidate, b: Candidate) {
  return b.sample.time - a.sample.time || sorted(a.leg.id, b.leg.id) || sorted(a.sample.item, b.sample.item);
}

interface Entry {
  row: Candidate;
  identity: Identity;
  witnesses: string[];
}

interface Selection {
  present: number;
  contradictory: boolean;
  entries: Entry[];
}

function select(list: Candidate[], from: number, to: number, scope: Scope, pipe: string,
  needed: number, attested: AttestationRegistry): Selection {
  let contradictory = false;
  let present = 0;
  const entries: Entry[] = [];
  for (const row of list.sort(orderCandidate)) {
    const identity = describe(row.sample, row.leg, scope, attested);
    if (!identity.pipes.has(pipe)) {
      continue;
    }
    present++;
    // Only a sample that settles on this pipe can contradict it. A sample still
    // open between this well and a neighbour may be the neighbour's, so its
    // defects must not spoil this well's otherwise sound, complete evidence.
    const settled = identityKey(identity, pipe) !== undefined;
    const witnesses = row.observations.filter(vote => vote.from <= from && vote.to >= to);
    if (row.contested || row.sample.outcome !== "usable" || witnesses.some(vote => vote.state === "obscured")) {
      if (settled) {
        contradictory = true;
      }
      continue;
    }
    const distinct = new Map<string, string>();
    for (const vote of witnesses) {
      const team = scope.observers.get(vote.observer)!.team;
      const prior = distinct.get(team);
      if (!prior || sorted(vote.observer, prior) < 0) {
        distinct.set(team, vote.observer);
      }
    }
    if (distinct.size >= needed) {
      entries.push({ row, identity, witnesses: [...distinct.values()].sort(sorted) });
    }
  }
  return { present, contradictory, entries };
}

function selected(entry: Entry): SelectedEvidence {
  const evidence: SelectedEvidence = { leg: entry.row.leg.id, item: entry.row.sample.item,
    device: entry.row.leg.device, origin: entry.row.sample.span, witnesses: entry.witnesses,
    marks: entry.identity.marks };
  if (entry.identity.reference !== undefined) {
    evidence.reference = entry.identity.reference;
  }
  return evidence;
}

/**
 * Pair a measurement with an image for one pipe.
 *
 * A sample may only be used here when its attestation settles on this very
 * pipe (or it carries no attestation and simply declares this pipe). When
 * either side is still open — a local label carried by two wells, a reference
 * registered twice, or a disagreement between the two markers — there are two
 * valid candidates, so the interval is reported as undetermined rather than
 * guessed. That also keeps a complete well from being "covered" by material
 * that might belong to its neighbour.
 */
function pair(measurement: Selection, image: Selection, pipe: string): { state: Piece["state"];
  measurement?: Entry; image?: Entry } {
  if (measurement.present === 0) {
    return { state: "no_measurement" };
  }
  if (image.present === 0) {
    return { state: "no_image" };
  }
  if (measurement.contradictory || image.contradictory) {
    return { state: "contradictory_evidence" };
  }
  if (measurement.entries.length === 0 || image.entries.length === 0) {
    return { state: "insufficient_witnesses" };
  }
  const picture = image.entries.find(entry => identityKey(entry.identity, pipe) !== undefined);
  const reading = measurement.entries.find(entry =>
    identityKey(entry.identity, pipe) !== undefined && (!picture || consistent(entry.identity, picture.identity, pipe)));
  if (reading && picture) {
    return { state: "covered", measurement: reading, image: picture };
  }
  return { state: "undetermined" };
}

function boundaries(zone: Zone, range: Candidate[]) {
  const points = new Set([zone.from, zone.to]);
  function add(position: number) {
    if (position > zone.from && position < zone.to) {
      points.add(position);
    }
  }
  for (const { sample, observations } of range) {
    add(sample.from);
    add(sample.to);
    for (const item of observations) {
      add(item.from);
      add(item.to);
    }
  }
  if (points.size > 20_000) {
    throw new Error("too many coverage boundary positions in one zone");
  }
  return [...points].sort((a, b) => a - b);
}

/** A sample participates in a pipe if it declares that pipe or is attested to it. */
function relevant(item: Candidate, pipe: string, scope: Scope, attested: AttestationRegistry) {
  if (item.leg.pipe === pipe) {
    return true;
  }
  for (const row of attested.get(key(item.sample)) ?? []) {
    if (ownersOf(row, scope)?.includes(pipe)) {
      return true;
    }
  }
  return false;
}

function scan(track: Track, zone: Zone, list: Candidate[], scope: Scope,
  attested: AttestationRegistry): Finding {
  const range = list.filter(item => item.sample.from < zone.to && item.sample.to > zone.from &&
    relevant(item, track.id, scope, attested));
  const points = boundaries(zone, range);
  const pieces: Piece[] = [];
  let covered = 0;
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1];
    const to = points[i];
    const active = range.filter(item => item.sample.from <= from && item.sample.to >= to);
    const measurements = active.filter(item => item.sample.channel === "measurement");
    const images = active.filter(item => item.sample.channel === "image");
    const measurement = select(measurements, from, to, scope, track.id, zone.witnesses, attested);
    const image = select(images, from, to, scope, track.id, zone.witnesses, attested);
    const outcome = pair(measurement, image, track.id);
    if (outcome.state === "covered") {
      pieces.push({ from, to, state: "covered",
        measurement: selected(outcome.measurement!), image: selected(outcome.image!) });
      covered += to - from;
    } else {
      pieces.push({ from, to, state: outcome.state });
    }
  }
  return { pipe: track.id, zone: zone.zone, from: zone.from, to: zone.to, covered,
    state: covered === zone.to - zone.from ? "complete" : "incomplete", pieces };
}

export function coverage(scope: Scope, sessions: Leg[], evidence: Evidence,
  attested: AttestationRegistry = new Map()): Finding[] {
  const list = candidates(sessions, evidence);
  return [...scope.pipes.values()].sort((a, b) => sorted(a.id, b.id))
    .flatMap(track => track.zones.map(zone => scan(track, zone, list, scope, attested)));
}
