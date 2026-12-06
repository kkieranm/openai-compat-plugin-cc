// One running total of what `claude -p` calls cost, shared by every call made
// in a run (gates, Claude cells, judges).

/**
 * The stop raised when paid calls must end: `kind` is `budget` (the limit was
 * reached) or `unknown-cost` (a call's cost was not reported, so the total can
 * no longer be trusted).
 */
export class BudgetReached extends Error {
  constructor(limit, kind = 'budget', lost = null) {
    super(kind === 'unknown-cost'
      ? `${lost ? `the claude call for ${lost}` : 'a claude call'} reported no cost, so the spend is unknown; paid calls stop (resume to continue, or skip that case)`
      : `budget $${limit} reached`);
    this.name = 'BudgetReached';
    this.limit = limit;
    this.kind = kind;
  }
}

/**
 * `call(fn)` wraps a `claude -p` call function: each call is refused with
 * `BudgetReached` once `spent` has reached `limit`, and adds the call's
 * `json.total_cost_usd` to `spent` afterwards. A call whose reply carries no
 * cost is counted in `uncosted` and refuses every later call; the stop names
 * the last such call by the `label` its caller put in the call's arguments.
 */
export function createSpend(limit = Infinity) {
  const spend = {
    spent: 0,
    uncosted: 0,
    lastUncosted: null,
    limit,
    call: (fn) => async (args) => {
      if (spend.uncosted > 0) throw new BudgetReached(limit, 'unknown-cost', spend.lastUncosted);
      if (spend.spent >= limit) throw new BudgetReached(limit);
      const result = await fn(args);
      const cost = result?.json?.total_cost_usd;
      if (typeof cost === 'number' && Number.isFinite(cost)) spend.spent += cost;
      else {
        spend.uncosted += 1;
        spend.lastUncosted = args?.label ?? null;
      }
      return result;
    },
  };
  return spend;
}
