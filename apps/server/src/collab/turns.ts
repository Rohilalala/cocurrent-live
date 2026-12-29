/**
 * Who checks next (PLAN §7.10): a fixed number of places on the host, one per running check.
 * Companies take turns (the one served longest ago first), then rooms within a company, longest
 * waiting first. A room asks only when it has something to check and only one request per room
 * exists at a time (its scheduler runs one cycle at once), so a room holds at most one place in
 * the line. In this process's memory: a restart finds what is pending again from the database.
 */
export interface Turn {
  readonly state: "waiting" | "running";
  readonly since: Date;
}

interface Waiter {
  readonly company: string;
  readonly room: string;
  readonly since: Date;
  readonly grant: (release: (() => void) | null) => void;
}

export class Turns {
  private running = 0;
  /** In arrival order. */
  private readonly waiting: Waiter[] = [];
  /** When each company was last given a place, as a count of places given. */
  private readonly served = new Map<string, number>();
  private readonly rooms = new Map<string, Turn>();
  private given = 0;
  private closed = false;

  constructor(private places: number) {}

  /** A new number of places; runs that hold one keep it. */
  limit(places: number): void {
    this.places = places;
    this.next();
  }

  /** The place, or null when `signal` aborted or the line closed before one came. */
  take(company: string, room: string, signal?: AbortSignal): Promise<(() => void) | null> {
    if (this.closed || signal?.aborted === true) return Promise.resolve(null);
    return new Promise((done) => {
      const leave = () => {
        const at = this.waiting.indexOf(me);
        if (at === -1) return;
        this.waiting.splice(at, 1);
        this.rooms.delete(room);
        me.grant(null);
      };
      const me: Waiter = {
        company,
        room,
        since: new Date(),
        // Once out of the line, the signal must not keep this request: a room asks for years.
        grant: (release) => {
          signal?.removeEventListener("abort", leave);
          done(release);
        },
      };
      this.waiting.push(me);
      this.rooms.set(room, { state: "waiting", since: me.since });
      signal?.addEventListener("abort", leave);
      this.next();
    });
  }

  private next(): void {
    while (this.running < this.places && this.waiting.length > 0) {
      let at = 0;
      for (let i = 1; i < this.waiting.length; i += 1) {
        const [best, here] = [this.waiting[at] as Waiter, this.waiting[i] as Waiter];
        if ((this.served.get(here.company) ?? 0) < (this.served.get(best.company) ?? 0)) at = i;
      }
      const [chosen] = this.waiting.splice(at, 1) as [Waiter];
      this.running += 1;
      this.served.set(chosen.company, (this.given += 1));
      this.rooms.set(chosen.room, { state: "running", since: new Date() });
      let held = true;
      chosen.grant(() => {
        if (!held) return;
        held = false;
        this.running -= 1;
        this.rooms.delete(chosen.room);
        this.next();
      });
    }
  }

  /** Nothing more is given out; everyone waiting is told so. */
  close(): void {
    this.closed = true;
    for (const w of this.waiting.splice(0)) {
      this.rooms.delete(w.room);
      w.grant(null);
    }
  }

  of(room: string): Turn | undefined {
    return this.rooms.get(room);
  }

  /** For /metrics: how many wait, and for how long the one waiting longest has. */
  backlog(): { waiting: number; oldestSeconds: number } {
    const first = this.waiting[0];
    return {
      waiting: this.waiting.length,
      oldestSeconds: first === undefined ? 0 : (Date.now() - first.since.getTime()) / 1000,
    };
  }
}
