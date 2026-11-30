import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";

import { getRuntimePool } from "./pool";

let checkpointer: PostgresSaver | undefined;
const activeWrites = new AsyncLocalStorage<Promise<unknown>[]>();

export class CheckpointWriteError extends Error {
  constructor(cause: unknown) {
    super("Conversation checkpoint write failed.", { cause });
  }
}

class RuntimeCheckpointer extends PostgresSaver {
  override put(...args: Parameters<PostgresSaver["put"]>) {
    const write = super.put(...args);
    activeWrites.getStore()?.push(write);
    return write;
  }

  override putWrites(...args: Parameters<PostgresSaver["putWrites"]>) {
    const write = super.putWrites(...args);
    activeWrites.getStore()?.push(write);
    return write;
  }
}

/** Await all saver operations even if LangGraph reports the first failure early. */
export async function withCheckpointWrites(operation: () => Promise<void>) {
  const writes: Promise<unknown>[] = [];

  try {
    await activeWrites.run(writes, operation);
  } finally {
    // A scheduled checkpoint may begin after an earlier write settles.
    let failure: PromiseRejectedResult | undefined;

    for (let index = 0; index < writes.length;) {
      const batch = writes.slice(index);
      index += batch.length;
      const settled = await Promise.allSettled(batch);
      failure ??= settled.find((write) => write.status === "rejected");

      if (failure !== undefined) {
        // Let queued graph continuations register dependent writes before releasing the lock.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }

    if (failure !== undefined) {
      throw new CheckpointWriteError(failure.reason);
    }
  }
}

export function getRuntimeCheckpointer(): PostgresSaver {
  if (!checkpointer) {
    // Schema setup belongs to human-managed tooling, never runtime initialization.
    checkpointer = new RuntimeCheckpointer(getRuntimePool(), undefined, {
      schema: "langgraph",
    });
  }

  return checkpointer;
}
