import { createServer } from "node:net";

/** Ports handed out lately: a QA agent may take a while to start its app, and two can start at once. */
const recent: number[] = [];
const RECENT_MAX = 50;

/** A port nothing listens on now, and that wasn't handed out lately. The app may still lose it to someone else first. */
export async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise<number>((resolve, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address();
        probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
      });
    });
    if (port && !recent.includes(port)) {
      recent.push(port);
      if (recent.length > RECENT_MAX) recent.shift();
      return port;
    }
  }
  throw new Error("Couldn't find a free port.");
}
