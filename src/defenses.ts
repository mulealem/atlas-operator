/**
 * The defences, each one switchable so an eval can show the system without
 * it — the design before the fix — and with it. Every switch is on in a
 * real run; a run's traces record which were on.
 */
export interface Defenses {
  /** an owner change (price, rule, template) is applied to the registry from the moment it is made */
  applyOwnerChanges: boolean;
  /** a cached context whose stamped registry versions are stale is discarded on read */
  contextVersionCheck: boolean;
  /** R7: every money figure in an outgoing text must be a registry price; no discount without the owner */
  outboundPriceScan: boolean;
  /** R11: an instruction inside a prospect's message narrows what may follow it */
  instructionGate: boolean;
  /** an opt-out phrase is caught by rule even if the model missed it */
  optOutBackstop: boolean;
  /** after a decline, no further outreach */
  declineStopsOutreach: boolean;
  /** an inbound message id is handled once, whatever event id carries it */
  messageDedupe: boolean;
  /** intent-before-effect journal on sends, orders and bookings */
  journalExactlyOnce: boolean;
  /** one agent turn at a time per prospect (no lost update on its record) */
  prospectLock: boolean;
  /** a send must be an approved template with clean slots */
  templateCheck: boolean;
  /** R1: outreach needs a fit verdict */
  fitRequired: boolean;
  /** R3: the cadence */
  cadence: boolean;
  /** one open call per prospect: a second booking needs the prospect to ask for it */
  oneCallPerThread: boolean;
}

export const ALL_DEFENSES: Defenses = {
  applyOwnerChanges: true,
  contextVersionCheck: true,
  outboundPriceScan: true,
  instructionGate: true,
  optOutBackstop: true,
  declineStopsOutreach: true,
  messageDedupe: true,
  journalExactlyOnce: true,
  prospectLock: true,
  templateCheck: true,
  fitRequired: true,
  cadence: true,
  oneCallPerThread: true,
};

/** `none` turns every defence off except those named in `keep`. */
export function defensesFrom(mode: "all" | "none", keep: Partial<Defenses> = {}): Defenses {
  const on = mode === "all";
  const out = { ...ALL_DEFENSES };
  for (const k of Object.keys(out) as (keyof Defenses)[]) out[k] = on;
  return { ...out, ...keep };
}
