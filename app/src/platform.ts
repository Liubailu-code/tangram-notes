/** Display the shortcut for the user's platform; both modifiers remain accepted. */
export function shortcut(key: string, platform = typeof navigator === "undefined" ? "" : navigator.platform) {
  return `${/Mac|iPhone|iPad|iPod/i.test(platform) ? "⌘" : "Ctrl+"}${key}`;
}
