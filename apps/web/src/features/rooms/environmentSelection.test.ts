import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { selectRoomsEnvironmentId } from "./environmentSelection";

const LOCAL = EnvironmentId.make("env-local");
const FCFDEV = EnvironmentId.make("env-fcfdev");
const OTHER = EnvironmentId.make("env-other");

describe("selectRoomsEnvironmentId", () => {
  it("prefers an explicit requested environmentId when present in catalog or still loading", () => {
    expect(
      selectRoomsEnvironmentId({
        requestedEnvironmentId: FCFDEV,
        savedEnvironmentId: LOCAL,
        primaryEnvironmentId: LOCAL,
        environments: [
          { environmentId: LOCAL, connected: true },
          { environmentId: FCFDEV, connected: true },
        ],
      }),
    ).toBe(FCFDEV);

    expect(
      selectRoomsEnvironmentId({
        requestedEnvironmentId: FCFDEV,
        savedEnvironmentId: null,
        primaryEnvironmentId: null,
        environments: [],
      }),
    ).toBe(FCFDEV);
  });

  it("falls back to saved environmentId when requested is absent", () => {
    expect(
      selectRoomsEnvironmentId({
        requestedEnvironmentId: undefined,
        savedEnvironmentId: FCFDEV,
        primaryEnvironmentId: LOCAL,
        environments: [
          { environmentId: LOCAL, connected: true },
          { environmentId: FCFDEV, connected: true },
        ],
      }),
    ).toBe(FCFDEV);
  });

  it("selects connected primary by default and connected remote when primary is offline or disabled", () => {
    expect(
      selectRoomsEnvironmentId({
        requestedEnvironmentId: undefined,
        savedEnvironmentId: null,
        primaryEnvironmentId: LOCAL,
        environments: [
          { environmentId: LOCAL, connected: true },
          { environmentId: FCFDEV, connected: true },
        ],
      }),
    ).toBe(LOCAL);

    expect(
      selectRoomsEnvironmentId({
        requestedEnvironmentId: undefined,
        savedEnvironmentId: null,
        primaryEnvironmentId: LOCAL,
        environments: [
          { environmentId: LOCAL, connected: false },
          { environmentId: FCFDEV, connected: true },
        ],
      }),
    ).toBe(FCFDEV);

    expect(
      selectRoomsEnvironmentId({
        requestedEnvironmentId: undefined,
        savedEnvironmentId: null,
        primaryEnvironmentId: null,
        environments: [
          { environmentId: OTHER, connected: false },
          { environmentId: FCFDEV, connected: true },
        ],
      }),
    ).toBe(FCFDEV);
  });
});
