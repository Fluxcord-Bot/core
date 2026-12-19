const HOUR_MS = 60 * 60 * 1000;
const MIN_DURATION = 1;
const MAX_DURATION = 768;
const MAX_QUESTION_LENGTH = 300;
const MAX_ANSWER_LENGTH = 55;
const MAX_ANSWERS = 10;
const DEFAULT_DURATION = 24;

function toIso(value) {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function clampDuration(hours) {
  if (!Number.isFinite(hours)) return DEFAULT_DURATION;
  return Math.min(MAX_DURATION, Math.max(MIN_DURATION, Math.trunc(hours)));
}

function normalizeEmoji(emoji) {
  if (!emoji) return null;
  const id = emoji.id ?? null;
  const name = emoji.name ?? null;
  if (!id && !name) return null;
  return { id, name, animated: Boolean(emoji.animated) };
}

function answerEmoji(emoji, sourcePlatform, targetPlatform, emojiMap) {
  if (!emoji?.name) return null;
  if (!emoji.id) return { kind: "unicode", name: emoji.name };
  if (sourcePlatform === targetPlatform) {
    return { kind: "custom", id: emoji.id, name: emoji.name, animated: Boolean(emoji.animated) };
  }
  const mapped = emojiMap?.get(String(emoji.id));
  if (!mapped) return null;
  const separator = String(mapped).lastIndexOf(":");
  const name = separator > 0 ? String(mapped).slice(0, separator) : emoji.name;
  const id = separator > 0 ? String(mapped).slice(separator + 1) : String(mapped);
  if (!id) return null;
  return { kind: "custom", id, name, animated: Boolean(emoji.animated) };
}

function answerList(answers) {
  if (!answers) return [];
  if (typeof answers.values === "function") return [...answers.values()];
  return [...answers];
}

export function normalizeDiscordPoll(message) {
  const poll = message?.poll;
  if (!poll) return null;

  const rawAnswers = answerList(poll.answers);
  const answers = rawAnswers.map(answer => ({
    id: answer.id ?? null,
    text: answer.text ?? "",
    emoji: normalizeEmoji(answer.emoji),
  }));

  return {
    platform: "discord",
    question: poll.question?.text ?? "",
    answers,
    expiry: toIso(poll.expiresTimestamp ?? poll.expiresAt ?? null),
    allowMultiselect: Boolean(poll.allowMultiselect),
    anonymousVoting: false,
    counts: rawAnswers.map(answer => ({ id: answer.id ?? null, count: answer.voteCount ?? 0 })),
  };
}

export function normalizeFluxerPoll(message) {
  const cached = message?.client?._getMessageCache?.(message.channelId)?.get?.(message.id) ?? null;
  const poll = message?.poll ?? cached?.poll;
  if (!poll) return null;

  const rawAnswers = Array.isArray(poll.answers) ? poll.answers : [];
  const answers = rawAnswers.map(answer => ({
    id: answer.answer_id ?? answer.id ?? null,
    text: answer.poll_media?.text ?? "",
    emoji: normalizeEmoji(answer.poll_media?.emoji),
  }));

  const rawCounts = Array.isArray(poll.results?.answer_counts) ? poll.results.answer_counts : [];

  return {
    platform: "fluxer",
    question: poll.question?.text ?? "",
    answers,
    expiry: toIso(poll.expiry ?? null),
    allowMultiselect: Boolean(poll.allow_multiselect),
    anonymousVoting: Boolean(poll.anonymous_voting),
    counts: rawCounts.map(count => ({ id: count.id ?? null, count: count.count ?? 0 })),
  };
}

export function buildPollCreate(poll, targetPlatform, now = Date.now(), emojiMap = null) {
  if (!poll) return null;

  const question = String(poll.question ?? "").trim().slice(0, MAX_QUESTION_LENGTH);
  if (!question) return null;

  const answers = (poll.answers ?? [])
    .map(answer => ({
      text: String(answer.text ?? "").trim().slice(0, MAX_ANSWER_LENGTH),
      emoji: answer.emoji,
    }))
    .filter(answer => answer.text.length > 0)
    .slice(0, MAX_ANSWERS);
  if (answers.length === 0) return null;

  const expiryMs = poll.expiry ? Date.parse(poll.expiry) : Number.NaN;
  if (Number.isFinite(expiryMs) && expiryMs <= now) return null;

  let duration = DEFAULT_DURATION;
  if (Number.isFinite(expiryMs)) duration = clampDuration(Math.ceil((expiryMs - now) / HOUR_MS - 5 / 60));

  if (targetPlatform === "discord") {
    return {
      question: { text: question },
      answers: answers.map(answer => {
        const emoji = answerEmoji(answer.emoji, poll.platform, targetPlatform, emojiMap);
        if (!emoji || (emoji.kind === "custom" && emoji.animated)) return { text: answer.text };
        if (emoji.kind === "unicode") return { text: answer.text, emoji: emoji.name };
        return { text: answer.text, emoji: `${emoji.name}:${emoji.id}` };
      }),
      duration,
      allowMultiselect: Boolean(poll.allowMultiselect),
      layoutType: 1,
    };
  }

  return {
    question: { text: question },
    answers: answers.map(answer => {
      const emoji = answerEmoji(answer.emoji, poll.platform, targetPlatform, emojiMap);
      return {
        poll_media: {
          text: answer.text,
          ...(emoji
            ? { emoji: emoji.kind === "unicode" ? { name: emoji.name } : { id: emoji.id } }
            : {}),
        },
      };
    }),
    duration,
    allow_multiselect: Boolean(poll.allowMultiselect),
    anonymous_voting: Boolean(poll.anonymousVoting),
    layout_type: 1,
  };
}
