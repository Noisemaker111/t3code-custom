import { describe, expect, it } from "vite-plus/test";
import {
  FOLLOWING,
  navigationReleasesFollow,
  transitionTimelineFollow,
} from "./timelineFollowMachine";

describe("timelineFollowMachine", () => {
  it("releases follow immediately on upward touch drag even inside the 40px end band (Tear counterexample tpbt1_VFBCVAEBIXEeiEMEHTwBAAAIAAAAAC9yPHU)", () => {
    const releases = navigationReleasesFollow(
      { source: "touch", direction: "up" },
      {
        contentScrollsUp: () => true,
        // Still within the 40px end band during the first 20px of a quick thumb flick!
        awayFromEnd: () => false,
      },
    );
    expect(releases).toBe(true);

    const released = transitionTimelineFollow(FOLLOWING, { type: "navigated" });
    expect(released).toEqual({ mode: "released", atEnd: true });
    // Reaching end without having left must NOT spuriously re-arm follow.
    expect(transitionTimelineFollow(released, { type: "reachedEnd" })).toEqual(released);
    // Leaving end and returning DOES re-arm follow.
    const away = transitionTimelineFollow(released, { type: "leftEnd" });
    expect(away).toEqual({ mode: "released", atEnd: false });
    expect(transitionTimelineFollow(away, { type: "reachedEnd" })).toEqual(FOLLOWING);
  });

  it("does not release follow on downward touch drag while already at the end", () => {
    expect(
      navigationReleasesFollow(
        { source: "touch", direction: "down" },
        {
          contentScrollsUp: () => true,
          awayFromEnd: () => false,
        },
      ),
    ).toBe(false);
  });

  it("releases follow on upward scroll fallback (momentum coast / frame input)", () => {
    expect(
      navigationReleasesFollow(
        { source: "scroll" },
        {
          contentScrollsUp: () => false,
          awayFromEnd: () => false,
        },
      ),
    ).toBe(true);
  });
});
