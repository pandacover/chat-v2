// The OpenAI models a chat can use. Replies run on OpenAI's Responses API (main/agent/runtime),
// signed in with ChatGPT or with an OpenAI API key.

export interface ChatModel {
  id: string
  name: string
  /** One line for the picker. */
  note: string
}

export const MODELS: readonly ChatModel[] = [
  { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', note: 'The most capable, for the hardest work' },
  { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', note: 'Fast and capable, for most chats' },
  { id: 'gpt-6-luna', name: 'GPT-6 Luna', note: 'The fastest and cheapest' }
]

/** New chats start on this. */
export const DEFAULT_MODEL = 'gpt-6.2-sol'

/** Names chats and reads messages for memory. */
export const SMALL_MODEL = 'gpt-6-luna'

/**
 * Whether replies can run on `id`: one of the list, or another OpenAI model id typed into
 * config.json. Chats from before held Claude ids ("claude-sonnet-5-5"), which fall back to the default.
 */
export const isOpenAIModel = (id: string | null | undefined): id is string => !!id && /^(gpt-|o\d|chatgpt-)[\w.-]*$/.test(id)

export const modelName = (id: string) => MODELS.find((m) => m.id === id)?.name ?? id
