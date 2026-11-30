import { DurableObject } from 'cloudflare:workers';
import { Schedule } from './schedule.ts';

/** Base Durable Object managing alarms via a schedule table for internal chores and integrator callbacks. */
export abstract class ScheduledObject<Env> extends DurableObject<Env> {
  /** Schedule table manager for internal chores; integrators use schedule and unschedule. */
  protected readonly timetable: Schedule;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.timetable = new Schedule(ctx.storage);
  }

  /**
   * Schedules an integrator callback to run no later than at epoch ms; name must not start with syncline:. Arming the alarm is held with
   * waitUntil: a promise left unheld does not keep the object from eviction, which would leave the callback without an alarm.
   * @see https://developers.cloudflare.com/durable-objects/api/state/#waituntil
   */
  protected readonly schedule = (name: string, at: number) => this.ctx.waitUntil(this.timetable.own(name, at));

  protected readonly unschedule = (name: string) => this.ctx.waitUntil(this.timetable.disown(name));

  /** Invoked when an integrator scheduled task is due; subclasses may override. */
  protected scheduled: (name: string) => void | Promise<void> = () => undefined;
}
