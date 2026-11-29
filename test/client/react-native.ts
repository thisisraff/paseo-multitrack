// What `react-native` resolves to in client tests: react-native-web, as on desktop and web.
import "./dom.ts";
// @ts-expect-error react-native-web ships no types; client code is typed against react-native's own.
export * from "react-native-web";
