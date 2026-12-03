/** Resolve picker keys before the composer handles submission or normal focus traversal. */
export function mentionKey(key: string, shift: boolean, active: number, count: number) {
  if (!count) return;
  const index = Math.min(active, count - 1);
  if (key === "ArrowDown") return { move: (index + 1) % count };
  if (key === "ArrowUp") return { move: (index + count - 1) % count };
  if (key === "Escape") return { dismiss: true };
  if (!shift && (key === "Enter" || key === "Tab")) return { choose: index };
}
