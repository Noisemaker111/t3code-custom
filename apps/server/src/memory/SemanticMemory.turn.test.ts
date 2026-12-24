import { it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { Story, Thread } from "../../testkit/story/Story.ts";
import * as SemanticMemory from "./SemanticMemory.ts";

const threadId = ThreadId.make("thread:memory");
const recalled = "<memory-recall>\n#1 build with WIDGET_PACK_MODE=flat\n</memory-recall>";

// A plain first turn carries no handoff, which is the path recall once missed.
it.effect("a thread's first turn carries the recalled notes", () =>
  Story.make()(
    Story.when(Thread.create(threadId)),
    Story.when(Thread.send(threadId, "fix the release job")),
    Story.turnStarts(threadId, /WIDGET_PACK_MODE=flat[\s\S]*fix the release job/),
  ).pipe(
    Effect.provideService(SemanticMemory.SemanticMemory, {
      recall: () => Effect.succeed({ text: recalled, ids: [1], delivered: Effect.void }),
      remember: () => Effect.succeed([]),
    }),
  ),
);
