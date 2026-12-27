import { report } from '../listeners.ts';
import {
  type Cookie,
  expired,
  expiresIn,
  type Hint,
  newer,
  type Op,
  type Point,
  type Poke,
  pullNeeded,
  socketLimit,
  unsupportedMessage,
} from '../protocol/messages.ts';
import { fitsBytes } from '../protocol/size.ts';
import { type Events, isolated, quiet } from './events.ts';
import { catchUp, isNews, joins, type Pushed, push } from './pushed.ts';
import { closeSocket, type Socket, type Sockets } from './server.ts';
import type { Round, Subscribed } from './shared.ts';

/**
 * Pushes shared-space changes to connected devices from a broadcast shard (following shards and connections in model/Fanout.tla):
 * runs inside a shard Durable Object using hibernatable WebSockets. A shared space uses 16 shards by default, with devices
 * connecting to a randomly chosen shard (a single object cannot handle fanout for hundreds of thousands of connections).
 * Shards store no table data; memory tracks only the latest known round (dispatched by the shared space for each round, as a Round),
 * filtering changes against each connection's subscription: rows belonging to subscribed buckets before or after the change are delivered,
 * emitting values if present now and del ops if removed (each connection computes its own intersection without registering subscriptions);
 * each connection records the last point pushed to it, chaining notifications on top, and the version through which it holds every
 * relevant change (stored in attachment, surviving hibernation), which rounds unrelated to its subscription move on. Rows go only to a
 * connection holding everything through the round's base, and any other gets a hint, whatever the shard itself knows.
 * When a received round cannot chain (missed round, distinct incarnation: incarnations are random nonces without ordering, and an older incarnation's round may arrive late; or, reaching a shard that knows nothing, the empty round of a fresh fanout or one of another incarnation than a connection was told of): fetches the latest round from the shared space, records it unless it knows a newer one by then, and pushes hints to every connection. A shard that lost its memory (reset or eviction) still chains any other round.
 * When a device connects, it is registered in the push list and fetches the latest round for catch-up (used only for this connection):
 * pushes hints until catch-up completes; sends an empty catch-up if the fetched round exactly matches the device cookie, otherwise sends a hint;
 * skips catch-up if the fetch fails, sending hints for all subsequent rounds (never sending an empty catch-up chained to the device cookie, which would omit intermediate changes in future notifications). Does not close the connection: closing devices simultaneously causes reconnect stampedes that overwhelm the shard.
 * When a round carries no row changes (too many rows changed or rules changed), or when the filtered notification exceeds size limits,
 * sends hints only. Past noticeBudget, the estimated memory of a round's notifications, the subscriptions it has no room for get hints.
 * Unacknowledged rounds are resent by the shared space; messages to devices may be dropped, as devices catch up on reconnect.
 * Every message carries the subscription fingerprint for this connection: if mismatched with the landed subscription, the device pulls over HTTP.
 * Authentication tracks expiration timestamps only, closing expired connections like private spaces: closed on round pushes, or by alarm (closeExpired) during quiet periods, prompting devices to fetch fresh tokens and reconnect with updated subscriptions (even without reconnect(), subscriptions eventually converge). Devices never push writes to shards.
 * What this module should not know: how shared space data and buckets are computed, or how credentials and subscriptions are derived from tokens.
 * @see https://developers.cloudflare.com/durable-objects/best-practices/websockets/
 * @see https://github.com/powersync-ja/powersync-service/blob/12fa59d700ded33dc33770855bde90ffb60ebc8f/packages/service-core/src/sync/BucketChecksumState.ts#L644
 */

/**
 * Connection attachment: authentication expiration timestamp, device subscription, and last point pushed (undefined before first push or
 * catch-up). With the largest subscription it nears the 16,384 bytes Cloudflare allows, past which a push throws, so check that before
 * adding a field.
 * @see https://developers.cloudflare.com/durable-objects/best-practices/websockets/
 */
type Attachment = { expiresAt: number; pushed?: Pushed } & Subscribed;

const pointOf = ({ cookie, incarnation }: Round): Point => ({ cookie, incarnation });

/** Minimum interval (in milliseconds) between queries to the shared space for the latest round. */
const askInterval = 5000;

/**
 * Default number of broadcast shards. Every server write calls each shard and waits for all of them, so the default stays small:
 * about 16,000 connections at 1,000 per shard. Measured on Cloudflare, a one-row write took 38 ms with 16 shards and 259 ms with
 * 128, and a round reaching all the connections of one shard added 20 ms to the write at 250 connections, 40 ms at 500, and 72 ms
 * at 1,000. A round reaching none of them added 6 to 13 ms at 1,000, and 35 to 43 ms with subscriptions near their size limit, as it
 * writes the record of each.
 */
export const defaultShards = 16;

/**
 * Most broadcast shards: a server write calls every shard in one invocation, and Cloudflare allows 10,000 subrequests per invocation
 * unless the Worker raises it, so more shards would fail every server write.
 * @see https://developers.cloudflare.com/workers/platform/limits/#subrequests
 */
export const maxShards = 10_000;

/**
 * Maximum characters of the notices of one round across the shard: each connection copies the message on send, so subscriptions whose
 * notice characters × connection count exceed what is left of this budget get hints instead, to keep memory within platform limits (128 MB per object).
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 */
export const noticeBudget = 16_000_000;

/**
 * Target reconnection rate (devices per second) after simultaneous disconnects (e.g. deployment restarting all objects):
 * the soft limit for an object is 1,000 requests per second, reserving half for other requests.
 * Messages sent to devices include a reconnect spread window: connected devices ÷ this rate.
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 */
export const reconnectRate = 500;

/** Changes in a round relevant to a subscription: rows in subscribed buckets before or after the change, emitting row values if present now and del ops if removed; undefined if the round carries no row changes. */
function opsFor({ rows }: Round, subscription: ReadonlySet<string>): Op[] | undefined {
  return rows?.flatMap(({ table, key, row, now, touched }): Op[] => {
    if (!touched.some((bucket) => subscription.has(bucket))) return [];
    return row && now.some((bucket) => subscription.has(bucket)) ? [{ op: 'put', table, key, row }] : [{ op: 'del', table, key }];
  });
}

/** Notification message for a subscription: changes after base filtered to this subscription. */
const pokeOf = (round: Round, sub: string, patch: Op[]): Poke => ({
  base: round.base,
  cookie: round.cookie,
  lmids: {},
  patch,
  incarnation: round.incarnation,
  sub,
});

/** Hint message carrying only the space's latest cookie (with incarnation and subscription fingerprint). */
const hintOf = ({ cookie, incarnation }: Round, sub: string): Hint => ({ hint: cookie, incarnation, sub });

/** Builds a notification for a subscription in this round; returns undefined if the round carries no rows (requiring a hint). */
export function noticeFor(round: Round, { subscription, sub }: Subscribed): Poke | undefined {
  const patch = opsFor(round, new Set(subscription));
  return patch && pokeOf(round, sub, patch);
}

export class Broadcast<S extends Socket> {
  readonly #sockets: Sockets<S>;
  readonly #latest: () => Promise<Round>;
  readonly #events: Events;
  /** Latest known round (in memory only: lost on reset or eviction). */
  #known: Round | undefined;
  /** Active query to the shared space; concurrent requests await the same promise. */
  #asking: Promise<Round> | undefined;
  /** Incarnations of the rounds received since the last query started. */
  readonly #heard = new Set<number>();
  /** Last query result and timestamp: within askInterval and not older than needed, avoids repeated requests from clients connecting with forged large cookies. */
  #asked: { round: Round; at: number } | undefined;

  /** Constructs a shard broadcaster; `latest` fetches the latest round from the shared space (empty round at head), and `events` handles closed sockets. */
  constructor(sockets: Sockets<S>, latest: () => Promise<Round>, events: Events = quiet) {
    this.#sockets = sockets;
    this.#latest = latest;
    this.#events = isolated(events);
  }

  /**
   * Accepts a new connection: registers it for pushes (rounds arriving during queries push hints before catch-up completes),
   * then fetches the latest round for catch-up, applying the result only to this connection (Connect, Answer, and QueryFail in model/Fanout.tla).
   * `cookie` is the connection URL cookie (parsed by caller), and `subscribed` is derived from the token at the entry point.
   * Accepts the socket before closing: unaccepted WebSockets cannot be closed in workerd.
   */
  async accept(socket: S, cookie: Cookie | null, expiresAt: number, subscribed: Subscribed) {
    this.#sockets.acceptWebSocket(socket);
    socket.serializeAttachment({ expiresAt, ...subscribed } satisfies Attachment);
    // Rejects expired auth forwarded by the shared space without sending catch-up, as a private space does.
    if (Date.now() >= expiresAt) return closeSocket(this.#events, socket, expired, 'expired');
    // Devices always connect with a cookie (connecting only after pulling).
    if (!cookie) return closeSocket(this.#events, socket, pullNeeded, 'no cookie');
    // Query failures (shared space error or overload) report normally and push hints at the shard's known point (rounds starting no later chain onto it, others push hints); if nothing is known, catch-up is skipped and subsequent rounds push hints.
    const latest = await this.#ask(this.#known && pointOf(this.#known)).catch((error: unknown) => void report(error));
    const point = latest ?? this.#known;
    if (!point || socket.readyState !== WebSocket.OPEN) return;
    if (Date.now() >= expiresAt) return closeSocket(this.#events, socket, expired, 'expired');
    const attachment = socket.deserializeAttachment() as Attachment;
    // Rounds that arrived while querying already brought the connection here or further; skip catch-up.
    if (!isNews(pointOf(point), attachment.pushed)) return;
    // Catch-up (CatchupWith in model/Fanout.tla): if no prior push occurred and the query matches the device cookie, send an empty catch-up; otherwise send a hint.
    const { send, pushed } = catchUp(attachment.pushed, cookie, pointOf(point), latest !== undefined);
    const message = send === 'empty' ? pokeOf({ ...point, base: cookie }, attachment.sub, []) : hintOf(point, attachment.sub);
    socket.send(JSON.stringify({ ...message, spread: this.#spread(), ...expiresIn(expiresAt) }));
    socket.serializeAttachment({ ...attachment, pushed } satisfies Attachment);
  }

  /**
   * Processes a shared space round (ArriveChained and ArriveUnchained in model/Fanout.tla): if unchained (distinct incarnation, base version newer than known cookie,
   * or nothing known and the round is empty or of another incarnation than a connection was told of),
   * queries the latest round, records it unless a newer one arrived meanwhile, and pushes hints to every connection; throws if the query fails (prompting shared space retry with backoff).
   * If chained and newer, pushes to every connection and updates the known round; drops retransmissions and late arrivals not newer than
   * the known round (a shard that lost it chains a late arrival instead, LateRounds in model/Fanout.tla).
   * Updates state only after pushing: on partial push failure, the shared space retry still delivers to remaining connections without skipping.
   */
  async notify(round: Round) {
    this.#heard.add(round.incarnation);
    const known = this.#known;
    const due = known ? undefined : this.#due(pointOf(round));
    // A shard that lost known (reset or eviction) still chains a non-empty round: the shared space only sends from a version this shard
    // acknowledged, so its connections hold what came before it, but for one whose catch-up failed, which its own record tells; only the
    // empty round of a fresh fanout cannot chain. Nor can one of another incarnation than a connection was last told of: of the two, only
    // the shared space knows the later, and hinting at the earlier could take a device back to rows an edge cache still holds.
    const chained = known
      ? known.incarnation === round.incarnation && round.base.version <= known.cookie.version
      : round.base.version < round.cookie.version &&
        !due?.some(({ attachment: { pushed } }) => pushed && pushed.incarnation !== round.incarnation);
    if (!chained) {
      const { rows: _, ...latest } = await this.#ask(pointOf(round));
      this.#push(latest);
      if (newer(pointOf(latest), this.#known && pointOf(this.#known))) this.#known = latest;
      return;
    }
    if (known && round.cookie.version <= known.cookie.version) return;
    this.#push(round, due);
    this.#known = round;
  }

  /**
   * Pushes a round to every connected socket: skips sockets already at or ahead of this round; pushes hints if not previously pushed,
   * if pushed from a different incarnation, if the socket misses changes before the round, or if the round carries no row changes;
   * otherwise filters changes relevant to the socket's subscription, chaining notifications onto the socket's last pushed point, or only
   * recording the round if no changes match. Pushes hints if filtered ops exceed size limits or memory budget.
   */
  #push(round: Round, due = this.#due(pointOf(round))) {
    const spread = this.#spread();
    // Groups sockets by identical subscription, last pushed point, and whether they hold everything before the round, as one that does not
    // would make a hint of the rows the others can take: filters and serializes once per group.
    const groups = new Map<string, { socket: S; attachment: Attachment }[]>();
    for (const target of due) {
      const { sub, pushed } = target.attachment;
      const key = `${sub} ${pushed?.incarnation} ${pushed?.cookie.version} ${joins(round, pushed)}`;
      const group = groups.get(key);
      if (group) group.push(target);
      else groups.set(key, [target]);
    }
    let budget = noticeBudget;
    for (const group of groups.values()) {
      const [first] = group as [(typeof group)[0]];
      const notice = this.#noticeTo(round, first.attachment);
      const { send, pushed } = push(first.attachment.pushed, round, notice && notice.patch.length > 0);
      const text = send && this.#textFor(round, first.attachment.sub, notice, group.length, spread, budget);
      if (text) budget -= text.length * group.length;
      for (const { socket, attachment } of group) {
        if (text) socket.send(text);
        socket.serializeAttachment({ ...attachment, pushed } satisfies Attachment);
      }
    }
  }

  /**
   * Serializes a message for a group of connections sharing the same subscription and pushed point: the notice, or a hint if there is none,
   * if it exceeds socketLimit, or if total characters × connections exceeds `budget`, what the groups before left of noticeBudget.
   * Re-verifies total serialized byte length against socketLimit as in private spaces.
   */
  #textFor(round: Round, sub: string, notice: Poke | undefined, connections: number, spread: number, budget: number) {
    const text = notice && JSON.stringify({ ...notice, spread });
    const fits = text && fitsBytes(text, socketLimit) && text.length * connections <= budget;
    return fits ? text : JSON.stringify({ ...hintOf(round, sub), spread });
  }

  /** Returns open connections not yet pushed to `at` or newer, closing expired connections along the way. */
  #due(at: Point) {
    const due: { socket: S; attachment: Attachment }[] = [];
    for (const socket of this.#sockets.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const attachment = socket.deserializeAttachment() as Attachment;
      if (Date.now() >= attachment.expiresAt) closeSocket(this.#events, socket, expired, 'expired');
      else if (isNews(at, attachment.pushed)) due.push({ socket, attachment });
    }
    return due;
  }

  /** Closes expired connections (Expire in model/Shared.tla) and returns the earliest expiration timestamp among open connections (or undefined if none): used to schedule the next upkeep alarm. */
  closeExpired() {
    let earliest: number | undefined;
    for (const socket of this.#sockets.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const { expiresAt } = socket.deserializeAttachment() as Attachment;
      if (Date.now() >= expiresAt) closeSocket(this.#events, socket, expired, 'expired');
      else earliest = Math.min(earliest ?? expiresAt, expiresAt);
    }
    return earliest;
  }

  /** Builds a notification for a connection: chained onto its last pushed point and filtered to its subscription; undefined if not yet pushed, from another incarnation, missing changes before the round, or if the round carries no rows (pushing a hint instead). */
  #noticeTo(round: Round, attachment: Attachment): Poke | undefined {
    const { pushed } = attachment;
    if (!joins(round, pushed)) return undefined;
    const notice = noticeFor(round, attachment);
    return notice && { ...notice, base: pushed.cookie };
  }

  /**
   * Queries the shared space for the latest round: reuses the cached result if not older than `atLeast` (same incarnation, version not lower) and within askInterval;
   * shares an in-flight query among concurrent callers (failing together). A shared query may have started before the caller learned of
   * `atLeast`: if its result is older, the caller takes one started since, which is the latest whatever its incarnation (`newer` holds
   * both ways between incarnations, so comparing again would keep asking): confirms received rounds without pushing stale data.
   */
  async #ask(atLeast?: Point): Promise<Round> {
    const asked = this.#asked;
    if (asked && Date.now() - asked.at < askInterval && !(atLeast && newer(atLeast, pointOf(asked.round)))) return asked.round;
    if (this.#asking) {
      const round = await this.#asking;
      // The awaited query is no longer in flight here: one in flight now started after this call.
      return atLeast && newer(atLeast, pointOf(round)) ? (this.#asking ?? this.#query()) : round;
    }
    return this.#query();
  }

  /**
   * Starts a query of the latest round, shared by callers until it settles, and caches its result. An answer of another incarnation than
   * a round that came meanwhile may be from before the rebuild, so it asks again: an answer asked for since is of the later one.
   */
  #query() {
    const answer = async (): Promise<Round> => {
      this.#heard.clear();
      const round = await this.#latest();
      return [...this.#heard].some((incarnation) => incarnation !== round.incarnation) ? answer() : round;
    };
    this.#asking = answer()
      .then((round) => {
        this.#asked = { round, at: Date.now() };
        // Known only from before the rebuild: forgotten before any connection hears of the later incarnation, or rounds of the earlier would chain
        if (this.#known?.incarnation !== round.incarnation) this.#known = undefined;
        return round;
      })
      .finally(() => {
        this.#asking = undefined;
      });
    return this.#asking;
  }

  /** Reconnection spread window (in milliseconds): time required to distribute reconnects across connected devices at reconnectRate. */
  #spread() {
    return Math.ceil((this.#sockets.getWebSockets().length / reconnectRate) * 1000);
  }

  /** Devices never push writes to broadcast shards: close connection immediately upon receiving a message. */
  receive(socket: S) {
    closeSocket(this.#events, socket, unsupportedMessage, 'read only');
  }
}
