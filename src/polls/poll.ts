export interface PollDef { question: string; options: string[]; multiple: boolean }
export interface PollInput { question: string; options: string[]; multiple?: boolean }

const MAX_QUESTION = 255;
const MAX_OPTION = 100;

/** Trims and validates a poll the way WhatsApp will accept it. */
export function normalizePoll(input: PollInput): PollDef | { error: string } {
  const question = input.question.trim();
  const options = input.options.map((o) => o.trim());
  if (!question) return { error: "a poll needs a question" };
  if (question.length > MAX_QUESTION) return { error: `the question can be at most ${MAX_QUESTION} characters` };
  if (options.length < 2 || options.length > 12) return { error: "a poll needs 2 to 12 options" };
  if (options.some((o) => !o || o.length > MAX_OPTION)) return { error: `each option must be 1 to ${MAX_OPTION} characters` };
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) return { error: "poll options must be different from each other" };
  return { question, options, multiple: input.multiple === true };
}
