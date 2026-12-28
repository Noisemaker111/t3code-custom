import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { McpSchema } from "effect/ai";

/** Tools that wait on purpose, such as `t3_thread_wait`, end at 45 seconds. */
const ANSWER_WITHIN: Duration.Input = "60 seconds";

/**
 * Answers a tool call at the latest after a minute: a call that never returns stops its agent's whole
 * turn, and nobody sees why. A step that cannot be stopped goes on, and no longer holds the agent.
 */
export const answerInTime = Effect.fnUntraced(function* <A, E, R>(
  tool: string,
  call: Effect.Effect<A, E, R>,
  within: Duration.Input = ANSWER_WITHIN,
) {
  const fiber = yield* Effect.forkDetach(call, { startImmediately: true });
  const stop = Effect.forkDetach(Fiber.interrupt(fiber));
  const answer = yield* Fiber.join(fiber).pipe(
    Effect.onInterrupt(() => stop),
    Effect.timeoutOption(within),
  );
  if (Option.isSome(answer)) return answer.value;
  yield* stop;
  yield* Effect.logError("A tool did not answer in time, so its agent got an error instead", {
    tool,
  });
  const text = `${tool} gave no answer within a minute, so T3 stopped it. It may have taken effect: look before you call it again, or go on without it.`;
  return new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text }] });
});
