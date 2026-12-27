import { Route, type TombstoneKind, type TweetFields } from "./records.js";

/**
 * The rules for joining what several responses show of one tweet or user. Every rule is a maximum
 * over a total order, so the result depends on the set of responses and never on the order they
 * were read in:
 *
 * - An embed answer supplies content only while no logged-in response shows the tweet or user.
 * - Within one route, each field comes from the newest response that carries it, so a field a
 *   later response leaves out keeps the value an earlier one gave.
 * - A long post's whole text outranks its first 280 characters, whichever is newer.
 * - Among embed answers, the tweet as asked for outranks its copy nested in another answer.
 * - Equal fetch times break by response name.
 */

/** When a response arrived, and the tweet its request was about. */
export interface ResponseStamp {
  /** ISO 8601 with milliseconds. */
  at: string;
  subject?: string;
}

/** Looks up a response by name. Every response a state names must be known to it. */
export type StampOf = (response: string) => ResponseStamp;

/** One field's value with the response that supplied it. */
interface Register<T> {
  value: T;
  response: string;
}

export type Registers<F> = { [K in keyof F]?: Register<NonNullable<F[K]>> };

/** Everything known of one tweet or user. */
export interface EntityState<F> {
  route: Route;
  fields: Registers<F>;
  /** The first and last time any response, of either route, showed it. */
  firstSeenAt: string;
  lastSeenAt: string;
}

function compare(a: string | number, b: string | number): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

/** Orders two responses by fetch time, then by name. */
function compareResponses(a: string, b: string, stampOf: StampOf): number {
  return compare(stampOf(a).at, stampOf(b).at) || compare(a, b);
}

/** Per field, how much one value outranks another before time is considered. */
export type FieldStrengths<F> = { [K in keyof F]?: (value: NonNullable<F[K]>) => number };

/** A long post's whole text outranks a copy cut at 280 characters or without the long form. */
export const TWEET_STRENGTHS: FieldStrengths<TweetFields> = {
  body: (body) => (body.isNote && !body.truncated ? 1 : 0),
};

/** The one sighting of `fields` that `response` made. */
export function sightingState<F extends object>(
  route: Route,
  fields: F,
  response: string,
  at: string,
): EntityState<F> {
  const registers: Registers<F> = {};
  for (const key of Object.keys(fields)) {
    // `Object.keys` types keys as strings; these are the keys of `fields`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const field = key as keyof F;
    const value = fields[field];
    if (value !== undefined && value !== null) {
      registers[field] = { value, response };
    }
  }
  return { route, fields: registers, firstSeenAt: at, lastSeenAt: at };
}

/** The settings one kind of entity merges under. */
export interface MergeContext<F> {
  /** The tweet or user id, which decides whether an embed answer asked for it. */
  id: string;
  stampOf: StampOf;
  strengths: FieldStrengths<F>;
}

function registerOrder<F, K extends keyof F>(
  field: K,
  a: Register<NonNullable<F[K]>>,
  b: Register<NonNullable<F[K]>>,
  route: Route,
  context: MergeContext<F>,
): number {
  const asked = (register: Register<unknown>): number =>
    route === Route.Embed && context.stampOf(register.response).subject === context.id ? 1 : 0;
  const strength = context.strengths[field];
  return (
    (strength ? compare(strength(a.value), strength(b.value)) : 0) ||
    compare(asked(a), asked(b)) ||
    compareResponses(a.response, b.response, context.stampOf)
  );
}

function mergeRegisters<F>(
  a: Registers<F>,
  b: Registers<F>,
  route: Route,
  context: MergeContext<F>,
): Registers<F> {
  const merged: Registers<F> = { ...a };
  for (const key of Object.keys(b)) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const field = key as keyof F;
    const current = merged[field];
    const incoming = b[field];
    if (incoming && (!current || registerOrder(field, incoming, current, route, context) > 0)) {
      merged[field] = incoming;
    }
  }
  return merged;
}

/** Joins two states of one entity. Commutative, associative and idempotent. */
export function mergeStates<F>(
  a: EntityState<F>,
  b: EntityState<F>,
  context: MergeContext<F>,
): EntityState<F> {
  const seen = {
    firstSeenAt: a.firstSeenAt < b.firstSeenAt ? a.firstSeenAt : b.firstSeenAt,
    lastSeenAt: a.lastSeenAt > b.lastSeenAt ? a.lastSeenAt : b.lastSeenAt,
  };
  if (a.route !== b.route) {
    const loggedIn = a.route === Route.LoggedIn ? a : b;
    return { route: Route.LoggedIn, fields: loggedIn.fields, ...seen };
  }
  return { route: a.route, fields: mergeRegisters(a.fields, b.fields, a.route, context), ...seen };
}

/** The newest of the responses that supplied a state's fields: where to look the entity up. */
export function newestResponse<F>(fields: Registers<F>, stampOf: StampOf): string | undefined {
  const registers: (Register<unknown> | undefined)[] = Object.values(fields);
  return registers.reduce<string | undefined>((newest, register) => {
    if (!register) {
      return newest;
    }
    return newest === undefined || compareResponses(register.response, newest, stampOf) > 0
      ? register.response
      : newest;
  }, undefined);
}

/** One response's word that Twitter withholds a tweet. */
export interface TombstoneState {
  kind: TombstoneKind;
  reason?: string;
  route: Route;
  response: string;
}

/** A tombstone that states a reason outranks one that doesn't; then the newer. */
export function betterTombstone(
  a: TombstoneState,
  b: TombstoneState,
  stampOf: StampOf,
): TombstoneState {
  const stated = (tombstone: TombstoneState): number => (tombstone.reason === undefined ? 0 : 1);
  const order = compare(stated(a), stated(b)) || compareResponses(a.response, b.response, stampOf);
  return order >= 0 ? a : b;
}

/** The newer of two responses, for a fact that the newest response decides whole. */
export function newerResponse(a: string, b: string, stampOf: StampOf): string {
  return compareResponses(a, b, stampOf) >= 0 ? a : b;
}
