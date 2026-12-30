/**
 * A code check behind the assistant's rules: a person's full name in an answer must be written, as a whole, in the text the model was given
 * (the passages, the records it asked for, the document titles, the question). A rule in a prompt is not enough: a model can
 * write a surname that no document contains, completed from an earlier answer.
 *
 * What it does with a name that is not there: it takes out the sentence that carries it and says so. It never tries to repair the name.
 */
import { NOT_FOUND_CONFIRM } from './assistantRules.js';

const SENTENCE_START = new Set([
  'The', 'A', 'An', 'This', 'That', 'These', 'Those', 'It', 'In', 'On', 'At', 'As', 'By', 'For', 'From', 'Based', 'According', 'Dear', 'Hi', 'Hello',
  'Thank', 'Thanks', 'Note', 'However', 'Also', 'And', 'But', 'Or', 'If', 'When', 'While', 'Please', 'There', 'Here', 'His', 'Her', 'Their', 'Our',
  'My', 'Your', 'No', 'Not', 'Yes', 'Only', 'Both', 'Each', 'Some', 'One', 'Two', 'I', 'We', 'He', 'She', 'They', 'You', 'What', 'Who', 'Which', 'Where',
  'Why', 'How', 'See', 'Source', 'Sources', 'Document', 'Documents', 'Passage', 'Passages', 'Written', 'Addressed',
]);
const NOT_NAMES = new Set([
  'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December',
  'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday',
]);
/** A job title is checked apart from the name before it ("Rita Okafor Chief Engineer" is a name and a title). */
const TITLE_WORDS = new Set([
  'Chief', 'Officer', 'Engineer', 'Manager', 'Director', 'Head', 'Senior', 'Lead', 'Executive', 'President', 'Assistant', 'Secretary', 'Supervisor',
  'Coordinator', 'Specialist', 'Analyst', 'Administrator', 'Accountant', 'Technology', 'Operations', 'Finance', 'Financial', 'General', 'Deputy', 'Vice',
]);

const TOKEN = String.raw`(?:[A-Z][A-Za-z'’\-]+|[A-Z]\.?)`;
const CANDIDATE = new RegExp(String.raw`\b${TOKEN}(?:[ \t]+${TOKEN}){1,3}`, 'g');

/** Lower case, letters and digits only: the OCR'd and re-wrapped text of a scan still matches the name written in an answer. */
export function squash(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** The multi-word capitalised phrases of an answer that look like a person's name, with leading sentence words and trailing job titles split off. */
export function nameCandidates(answer: string): string[] {
  const plain = answer.replace(/\*\*/g, ' ').replace(/\[\d+(?:\s*,\s*\d+)*\]/g, ' ');
  const found = new Set<string>();
  for (const match of plain.matchAll(CANDIDATE)) {
    let tokens = match[0].split(/\s+/);
    while (tokens.length && SENTENCE_START.has(tokens[0]!)) tokens.shift();
    const title = tokens.findIndex((t) => TITLE_WORDS.has(t));
    if (title === 0) continue; // starts with a job title: not a name
    if (title > 0) tokens = tokens.slice(0, title);
    if (tokens.some((t) => NOT_NAMES.has(t))) continue;
    const words = tokens.filter((t) => t.replace(/[^A-Za-z]/g, '').length >= 2);
    if (words.length < 2 || tokens.length < 2) continue;
    found.add(tokens.join(' '));
  }
  return [...found];
}

export type NameCheck = { text: string; removed: string[] };

/**
 * `sources` is everything the model was given this turn (passage text, titles, who stored each file, the records it asked for) and the user's
 * question. Earlier answers of the conversation are deliberately not part of it.
 */
export function verifyNames(answer: string, sources: string[]): NameCheck {
  const haystacks = sources.map(squash);
  const missing = nameCandidates(answer).filter((name) => !haystacks.some((h) => h.includes(squash(name))));
  if (!missing.length) return { text: answer, removed: [] };

  const lines = answer.split('\n').map((line) => {
    const sentences = line.split(/(?<=[.!?])\s+(?=[A-Z(["“*\-•])/);
    const kept = sentences.filter((s) => !missing.some((name) => squash(s).includes(squash(name))));
    return kept.join(' ');
  });
  const kept = lines.filter((l, i) => l.trim() || !answer.split('\n')[i]!.trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const meaningful = kept.replace(/[\s\-•*]+/g, '');
  const note = 'I left out a name that is not written in the documents you can open.';
  return { text: meaningful ? `${kept}\n\n${note}` : NOT_FOUND_CONFIRM, removed: missing };
}
