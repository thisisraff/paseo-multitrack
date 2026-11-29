// A global DOM for client tests. react-native-web checks for a DOM when it's first evaluated, and
// Testing Library's `screen` needs `document` when it's imported, so this must load before both:
// `react-native.ts` and `render.tsx` import it first.
import { after } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!GlobalRegistrator.isRegistered) {
  GlobalRegistrator.register();
  // The window's timers would otherwise keep the test process alive.
  after(() => GlobalRegistrator.unregister());
}
