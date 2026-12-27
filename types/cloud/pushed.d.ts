import { type Cookie, type Point } from '../protocol/messages.ts';
/**
 * What a broadcast shard sends to one connection, and what the connection holds after it: pure, from the connection's own record alone, so
 * nothing the shard forgets, asks for late, or hears of late can make it leave out a change. What this module must not know: messages,
 * sockets, or what makes a change relevant to a subscription.
 *
 * Laws, proven for the Lean definitions `Push.push` and `Push.catchUp`: rows sent hold every relevant change after their base up to their
 * version, whatever came before, in any order; what a connection holds never goes back within an incarnation; a round starting no later
 * than what it holds costs no hint, but for rows past the size limits; and a round that is news is sent or hinted at, unless the connection
 * holds everything before it and it holds nothing relevant.
 */
/**
 * The last point pushed to a connection, and, once rounds without a relevant change followed, the version through which it holds every
 * relevant change since. Kept with the connection, which outlives the shard's memory and an update of its code.
 */
export type Pushed = Point & {
    through?: Cookie;
};
/** What to send, if anything, and the connection's record once it is sent. */
export type Push = {
    send?: 'rows' | 'empty' | 'hint';
    pushed: Pushed;
};
/** Whether a point is past what a connection holds: anything is, once the space was rebuilt. */
export declare const isNews: (point: Point, pushed: Pushed | undefined) => boolean;
/** Whether a round starts no later than what the connection holds, so that its rows leave none out. */
export declare const joins: (round: Point & {
    base: Cookie;
}, pushed: Pushed | undefined) => pushed is Pushed;
/** A round that is news to the connection, of which `relevant` says whether it holds rows for it, or undefined for one without rows. */
export declare function push(pushed: Pushed | undefined, round: Point & {
    base: Cookie;
}, relevant: boolean | undefined): Push;
/**
 * Catch-up of a connection whose device came with `cookie`, at a point that is news to it: the latest, which the shared space `answered`,
 * or else what the shard knew, which may be behind and so never tells the device that it missed nothing.
 */
export declare function catchUp(pushed: Pushed | undefined, cookie: Cookie, point: Point, answered: boolean): Push;
//# sourceMappingURL=pushed.d.ts.map