import { Installation as Base } from "../../src/worker.js";

export { default } from "../../src/worker.js";

export class Installation extends Base {
  async alarm(info) {
    try {
      await super.alarm(info);
    } finally {
      this.alarmsCompleted = (this.alarmsCompleted ?? 0) + 1;
    }
  }

  async fetch(request) {
    if (new URL(request.url).pathname !== "/test-alarm") return super.fetch(request);
    const { at, makeLate, details } = await request.json();
    return this.ctx.blockConcurrencyWhile(async () => {
      if (makeLate) {
        const late = Date.now() - 61_000;
        const { wake, alarm } = this.state;
        this.save({ wake: { ...wake, at: late, nextAt: late }, alarm: { ...alarm, at: late } });
      }
      if (at === null) await this.ctx.storage.deleteAlarm();
      else if (at !== undefined) await this.ctx.storage.setAlarm(at);
      const actual = await this.ctx.storage.getAlarm();
      return Response.json(details ? { actual, completed: this.alarmsCompleted ?? 0 } : actual);
    });
  }
}
