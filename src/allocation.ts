import type { Applicant, Centre, Seat } from "./types.js";

export function allocateApplicants(applicants: Applicant[], centres: Centre[]): Seat[] {
  const seats = new Map<string, Seat>();
  const occupied = new Map<string, { total: number; groundFloor: number; scribe: number }>();
  const sorted = [...applicants].sort((a, b) =>
    a.applicationTime.localeCompare(b.applicationTime) || a.id.localeCompare(b.id));

  for (const applicant of sorted) {
    if (!applicant.paid) continue;
    let allocation: { centreId: string; shift: number } | undefined;
    for (const district of applicant.districtPreferences) {
      const candidates = centres
        .filter(centre => centre.district === district)
        .sort((a, b) => a.id.localeCompare(b.id));
      for (const centre of candidates) {
        const shifts = [1, 2, 3].sort((a, b) =>
          (occupied.get(`${centre.id}:${a}`)?.total || 0) -
          (occupied.get(`${centre.id}:${b}`)?.total || 0) || a - b);
        for (const shift of shifts) {
          const key = `${centre.id}:${shift}`;
          const count = occupied.get(key) || { total: 0, groundFloor: 0, scribe: 0 };
          const needsGroundFloor = applicant.accessibility === "ground-floor" || applicant.accessibility === "both";
          const needsScribe = applicant.accessibility === "scribe" || applicant.accessibility === "both";
          if (count.total >= centre.seats) continue;
          if (needsGroundFloor && count.groundFloor >= centre.groundFloorSeats) continue;
          if (needsScribe && count.scribe >= centre.scribeSeats) continue;
          allocation = { centreId: centre.id, shift };
          occupied.set(key, {
            total: count.total + 1,
            groundFloor: count.groundFloor + Number(needsGroundFloor),
            scribe: count.scribe + Number(needsScribe)
          });
          break;
        }
        if (allocation) break;
      }
      if (allocation) break;
    }
    if (allocation) {
      seats.set(applicant.id, {
        applicantId: applicant.id,
        centreId: allocation.centreId,
        shift: allocation.shift,
        version: 1,
        valid: true
      });
    }
  }
  return [...seats.values()];
}

export function reassignCancelledCentre(
  seats: Seat[],
  applicants: Map<string, Applicant>,
  centres: Centre[],
  centreId: string
) {
  const remaining = seats.filter(seat => seat.centreId !== centreId && seat.valid);
  const next = new Map(remaining.map(seat => [seat.applicantId, { ...seat }]));
  const movedSeats = seats.filter(seat => seat.centreId === centreId && seat.valid);
  const alternatives = centres
    .filter(centre => centre.id !== centreId)
    .sort((a, b) => a.id.localeCompare(b.id));
  const occupied = new Map<string, { total: number; groundFloor: number; scribe: number }>();
  for (const seat of remaining) {
    const applicant = applicants.get(seat.applicantId);
    const key = `${seat.centreId}:${seat.shift}`;
    const count = occupied.get(key) || { total: 0, groundFloor: 0, scribe: 0 };
    const needsGroundFloor = applicant?.accessibility === "ground-floor" || applicant?.accessibility === "both";
    const needsScribe = applicant?.accessibility === "scribe" || applicant?.accessibility === "both";
    occupied.set(key, {
      total: count.total + 1,
      groundFloor: count.groundFloor + Number(needsGroundFloor),
      scribe: count.scribe + Number(needsScribe)
    });
  }
  movedSeats.sort((a, b) =>
    (applicants.get(a.applicantId)?.applicationTime || "").localeCompare(
      applicants.get(b.applicantId)?.applicationTime || ""
    ) || a.applicantId.localeCompare(b.applicantId));

  for (const seat of movedSeats) {
    const applicant = applicants.get(seat.applicantId);
    const preferred: Centre[] = [];
    const preferredIds = new Set<string>();
    for (const district of applicant?.districtPreferences || []) {
      for (const centre of alternatives.filter(candidate => candidate.district === district)) {
        if (!preferredIds.has(centre.id)) {
          preferred.push(centre);
          preferredIds.add(centre.id);
        }
      }
    }
    const candidates = [
      ...preferred,
      ...alternatives.filter(centre => !preferredIds.has(centre.id))
    ];
    let allocation: { centre: Centre; shift: number } | undefined;
    for (const centre of candidates) {
      const orderedShifts = [
        seat.shift,
        ...[1, 2, 3]
          .filter(shift => shift !== seat.shift)
          .sort((a, b) =>
            (occupied.get(`${centre.id}:${a}`)?.total || 0) -
            (occupied.get(`${centre.id}:${b}`)?.total || 0) || a - b)
      ];
      const needsGroundFloor = applicant?.accessibility === "ground-floor" || applicant?.accessibility === "both";
      const needsScribe = applicant?.accessibility === "scribe" || applicant?.accessibility === "both";
      for (const shift of orderedShifts) {
        const key = `${centre.id}:${shift}`;
        const count = occupied.get(key) || { total: 0, groundFloor: 0, scribe: 0 };
        if (count.total >= centre.seats) continue;
        if (needsGroundFloor && count.groundFloor >= centre.groundFloorSeats) continue;
        if (needsScribe && count.scribe >= centre.scribeSeats) continue;
        allocation = { centre, shift };
        occupied.set(key, {
          total: count.total + 1,
          groundFloor: count.groundFloor + Number(needsGroundFloor),
          scribe: count.scribe + Number(needsScribe)
        });
        break;
      }
      if (allocation) break;
    }
    if (allocation) {
      next.set(seat.applicantId, {
        applicantId: seat.applicantId,
        centreId: allocation.centre.id,
        shift: allocation.shift,
        version: seat.version + 1,
        valid: true
      });
    }
  }
  if (movedSeats.some(seat => !next.has(seat.applicantId))) {
    throw new Error("centre cancellation cannot preserve all existing seat allocations");
  }
  return { moved: movedSeats.length, seats: [...next.values()] };
}
