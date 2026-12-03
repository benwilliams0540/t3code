import { expect, it } from "vite-plus/test";
import { mentionKey } from "./mentionKey";
it("wraps keyboard navigation and accepts the current suggestion", () => {
  expect(mentionKey("ArrowUp", false, 0, 3)).toEqual({ move: 2 });
  expect(mentionKey("ArrowDown", false, 2, 3)).toEqual({ move: 0 });
  for (const key of ["Enter", "Tab"]) expect(mentionKey(key, false, 2, 2)).toEqual({ choose: 1 });
  expect(mentionKey("Escape", false, 1, 2)).toEqual({ dismiss: true });
  expect(mentionKey("Tab", true, 0, 2)).toBeUndefined();
  expect(mentionKey("Enter", false, 0, 0)).toBeUndefined();
});
