// What `@getpaseo/plugin/client/react-native` resolves to in client tests. The real module is empty
// at runtime because the Paseo host supplies its components, so the board (through the doc's
// attachment list) couldn't load without it. Typed as the real exports, like `client.tsx`.
import type * as Sdk from "@getpaseo/plugin/client/react-native";
import { Pressable, ScrollView as NativeScrollView, Text, View } from "react-native";

// Icons are decoration: tests find things by text and role, and an icon only by its name ("svg" for inline SVG).
export const Icon: typeof Sdk.Icon = ({ name, icon }) => <View testID={`icon-${name ?? (typeof icon === "string" ? icon : "svg")}`} />;

export const ScrollView = NativeScrollView as unknown as typeof Sdk.ScrollView;

// The host draws the row; here it's a button named by its label (the item's title in Paseo), with its trailing slot beside it.
export const SidebarRow: typeof Sdk.SidebarRow = ({ label = "Tasks", onPress, active, trailing }) => (
  <View>
    <Pressable accessibilityRole="button" aria-selected={!!active} onPress={onPress}>
      <Text>{label}</Text>
    </Pressable>
    {trailing}
  </View>
);

/** What `copyText` was asked to copy, oldest first. Tests reset it with `resetClipboard`. */
export const copied: string[] = [];
let copyFails = false;
export function resetClipboard(opts: { fails?: boolean } = {}): void {
  copied.length = 0;
  copyFails = opts.fails ?? false;
}
export const copyText: typeof Sdk.copyText = async (text) => {
  if (copyFails) throw new Error("Clipboard unavailable");
  copied.push(text);
};

/** What the board toasted, oldest first. Tests reset it with `resetToasts`. */
export const toasts: string[] = [];
export function resetToasts(): void {
  toasts.length = 0;
}
const toast = { show: (message: string) => void toasts.push(message), error: (message: string) => void toasts.push(message) };
export const useToast: typeof Sdk.useToast = () => toast;
