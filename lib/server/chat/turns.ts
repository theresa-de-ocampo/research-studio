import "server-only";

import { HumanMessage } from "@langchain/core/messages";
import type { UIMessage } from "ai";
import { eq } from "drizzle-orm";

import { createChatError } from "@/lib/chat/errors";
import { getAssistantMessageId } from "@/lib/chat/message-ids";
import { NEW_CONVERSATION_TITLE } from "@/lib/constants/chat";
import { conversationIdSchema, submitMessageInputSchema } from "@/lib/schemas/chat";
import { getConversationTurnState } from "@/lib/server/conversations/getter";
import type { ConversationTurnState } from "@/lib/server/conversations/getter";
import { withConversationLock } from "@/lib/server/conversations/lock";
import { CheckpointWriteError, withCheckpointWrites } from "@/lib/server/db/checkpointer";
import { getRuntimeDatabase } from "@/lib/server/db/database";
import { conversations } from "@/lib/server/db/tables";
import type { ChatError, SubmitMessageInput } from "@/types/chat";

import { getConversationGraph, getConversationGraphConfig } from "./graph";

type TurnResult = { status: "completed" | "replayed"; assistantMessage: UIMessage } | ChatError;
type TurnAction = "append" | "resume" | "replay";

/** Submit the latest user message or retry it with its original ID and content. */
export async function runConversationTurn(
  conversationId: unknown,
  input: unknown,
  options: { signal?: AbortSignal } = {},
): Promise<TurnResult> {
  const id = conversationIdSchema.safeParse(conversationId);
  const message = submitMessageInputSchema.safeParse(input);
  let result: TurnResult = createChatError("validation");

  if (id.success && message.success) {
    try {
      const lock = await withConversationLock(
        id.data,
        (signal) => runLockedTurn(id.data, message.data, signal),
        options,
      );
      result = lock.status === "busy" ? createChatError("busy") : lock.value;
    } catch {
      options.signal?.throwIfAborted();
      result = createChatError("database");
    }
  }

  return result;
}

async function runLockedTurn(
  conversationId: string,
  message: SubmitMessageInput,
  signal: AbortSignal,
): Promise<TurnResult> {
  const assistantId = getAssistantMessageId(message.id);
  let state = await readTurnState(conversationId, signal);
  let result: TurnResult;

  if ("error" in state) {
    result = state;
  } else {
    const action = reconcileTurn(state, message, assistantId);

    if (typeof action !== "string") {
      result = action;
    } else {
      let executionError: ChatError | undefined;

      if (action !== "replay") {
        executionError = await executeGraph(conversationId, action === "append" ? message : null, signal);
        // Cancellation or failure can leave a newly committed user or assistant message.
        state = await getConversationTurnState(conversationId);
      }

      if ("error" in state) {
        result = state;
      } else {
        await updateConversationActivity(state);
        const assistantMessage = state.data.messages.find(
          (saved) => saved.id === assistantId && saved.role === "assistant",
        );

        if (executionError !== undefined) {
          result = executionError;
        } else if (!assistantMessage || (action !== "replay" && state.hasCheckpointWork)) {
          result = createChatError("generation");
        } else {
          result = { status: action === "replay" ? "replayed" : "completed", assistantMessage };
        }
      }
    }
  }

  signal.throwIfAborted();
  return result;
}

async function readTurnState(conversationId: string, signal: AbortSignal) {
  let state = await getConversationTurnState(conversationId);
  signal.throwIfAborted();

  if (!("error" in state) && state.hasCheckpointWork && state.data.messages.at(-1)?.role === "assistant") {
    // Resume saved model writes before accepting a new input. LangGraph skips the finished node.
    const error = await executeGraph(conversationId, null, signal);
    state = error ?? await getConversationTurnState(conversationId);

    if (!("error" in state) && state.hasCheckpointWork) {
      state = createChatError("generation");
    }
  }

  return state;
}

async function executeGraph(conversationId: string, message: SubmitMessageInput | null, signal: AbortSignal) {
  const input = message && { messages: [new HumanMessage({ id: message.id, content: message.parts })] };
  let error: ChatError | undefined;

  try {
    signal.throwIfAborted();
    await withCheckpointWrites(async () => {
      const graph = getConversationGraph();
      await graph.invoke(input, {
        ...getConversationGraphConfig(conversationId),
        context: { turnSignal: signal },
      });
    });
  } catch (cause) {
    error = createChatError(cause instanceof CheckpointWriteError ? "database" : "generation");
  }

  return error;
}

function reconcileTurn(
  state: ConversationTurnState,
  message: SubmitMessageInput,
  assistantId: string,
): TurnAction | ChatError {
  const { messages, pendingTurn } = state.data;
  const user = messages.find((saved) => saved.id === message.id);
  const assistant = messages.find((saved) => saved.id === assistantId && saved.role === "assistant");
  let action: TurnAction | ChatError;

  if (user && (user.role !== "user" || user.parts.length !== message.parts.length || user.parts.some(
    (part, index) => part.type !== "text" || part.text !== message.parts[index].text,
  ))) {
    action = createChatError("validation");
  } else if (user && assistant) {
    action = "replay";
  } else if (pendingTurn?.userMessageId === message.id) {
    action = "resume";
  } else if (state.hasCheckpointWork) {
    action = createChatError("busy");
  } else if (user || assistant) {
    action = createChatError("generation");
  } else {
    action = "append";
  }

  return action;
}

async function updateConversationActivity({ data, checkpointAt }: ConversationTurnState) {
  const { conversation, messages } = data;
  const firstUser = messages.find((message) => message.role === "user");

  if (firstUser && checkpointAt && Number.isFinite(checkpointAt.getTime())) {
    let { title, updatedAt } = conversation;

    if (title === NEW_CONVERSATION_TITLE && updatedAt === null) {
      const text = firstUser.parts.map((part) => part.type === "text" ? part.text : "").join("");
      const normalized = text.replace(/[\s\p{Cc}]+/gu, " ").trim();
      title = normalized.match(/^.{1,80}/u)?.[0].trimEnd() ?? title;
    }

    if (updatedAt === null || updatedAt < checkpointAt) {
      updatedAt = checkpointAt;
    }

    if (title !== conversation.title || updatedAt !== conversation.updatedAt) {
      await getRuntimeDatabase()
        .update(conversations)
        .set({ title, updatedAt })
        .where(eq(conversations.id, conversation.id));
    }
  }
}
