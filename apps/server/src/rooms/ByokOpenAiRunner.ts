import type { SecretReference } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import OpenAI from "openai";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";

export const makeByokOpenAiRunner = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore;
  const run = (input: {
    secret: SecretReference;
    baseURL: string;
    model: string;
    messages: ReadonlyArray<OpenAI.Chat.ChatCompletionMessageParam>;
  }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const key = yield* secrets.get(input.secret.reference);
        if (Option.isNone(key))
          return yield* Effect.fail(new Error("Room agent key is unavailable."));
        const client = new OpenAI({
          apiKey: new TextDecoder().decode(key.value),
          baseURL: input.baseURL,
          maxRetries: 0,
          logLevel: "off",
          timeout: 60_000,
          // Keep room data and the credential on the configured endpoint.
          fetch: (request, init) => {
            const deadline = AbortSignal.timeout(90_000);
            return fetch(request, {
              ...init,
              redirect: "error",
              signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
            });
          },
        });
        const response = yield* Effect.tryPromise({
          try: (signal) =>
            client.chat.completions.create(
              {
                model: input.model,
                messages: [...input.messages],
                stream: true,
              },
              { signal },
            ),
          catch: () => new Error("Room agent request failed."),
        });
        return Stream.fromAsyncIterable(
          response,
          () => new Error("Room agent stream failed."),
        ).pipe(
          Stream.map((chunk) => chunk.choices[0]?.delta.content ?? ""),
          Stream.filter((delta) => delta.length > 0),
        );
      }),
    );
  return { run };
});
