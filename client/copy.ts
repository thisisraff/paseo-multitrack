import * as Sdk from "@getpaseo/plugin/client/react-native";
import { writeClipboard } from "./web.ts";

/**
 * Copies text to this client's clipboard; rejects when it can't. The host supplies `copyText`
 * (Paseo 0.10.3 does); the browser clipboard covers a host that doesn't, on web. A host that has
 * it and rejects has already tried, so its failure stands.
 */
export function copyToClipboard(text: string): Promise<void> {
  const copyText = (Sdk as Partial<typeof Sdk>).copyText;
  return typeof copyText === "function" ? copyText(text) : writeClipboard(text);
}
