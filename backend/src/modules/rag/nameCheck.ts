/**
 * A code check behind the assistant's rules: a person's full name in an answer must be written, as a whole, in the text the model was given
 * (the passages, the records it asked for, the document titles, the question). A rule in a prompt is not enough: a model can
 * write a surname that no document contains, completed from an earlier answer.
 *
 * What it does with a name that is not there: it takes out the sentence that carries it and says so. It never tries to repair the name.
 */
import { splitSentences, unsupportedFacts } from '../ai/groundedText.js';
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

const NAME_NOTE = 'I left out a name that is not written in the documents you can open.';
export const FACT_NOTE = 'I left out something that is not written in the documents you can open.';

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
  return { text: meaningful ? `${kept}\n\n${NAME_NOTE}` : NOT_FOUND_CONFIRM, removed: missing };
}

/** Words the application itself uses, which an answer may say although no document holds them. No names and no job titles belong here. */
const APP_WORDS = 'DMS. AI. AI policy. AI Controls. DMS Compliance Assistant. Document. Passage. Title. Source. Audit.';
/** A sentence that denies something may repeat the words of the question ("nothing says Sam is the CTO"). A sentence that asserts may not. */
const DENIAL = /\b(?:no|not|nothing|none|never|cannot|without|unable)\b|n['\u2019]t\b/i;
const MARKER = /^\s*(?:#{1,6}\s+|(?:[-*\u2022]|\d+[.)])\s+)/;

/** Records reach the model as JSON, where a line break is two characters: "you,\nRita" must not read as one word. */
const readable = (source: string) => source.replace(/\\[nrt]/g, ' ').replace(/\\"/g, '"');

/**
 * verifyNames looks at full names only, so "Sam is the CTO" would pass it. This takes out each sentence that states a name, job title,
 * number, date or address found in none of the documents and records given to the model (ai/groundedText.ts). The user's question counts
 * only for a sentence that denies something, or "yes, Sam is the CTO" would pass because the question asked it.
 */
export function verifyFacts(answer: string, given: string[], question: string): NameCheck {
  const documents = [APP_WORDS, ...given.map(readable)].join('\n.\n');
  const withQuestion = `${documents}\n.\n${question}`;
  const removed = new Set<string>();
  const lines = answer.split('\n').map((line) => {
    const marker = line.match(MARKER)?.[0] ?? '';
    const sentences = splitSentences(line.slice(marker.length));
    const kept = sentences.filter((sentence) => {
      const probe = sentence.replace(/\[\d+(?:\s*,\s*\d+)*\]/g, ' ').replace(/\*\*|[*_`#]/g, ' ');
      const missing = unsupportedFacts(probe, DENIAL.test(probe) ? withQuestion : documents);
      for (const fact of missing) removed.add(fact);
      return missing.length === 0;
    });
    // A line nothing was taken from keeps its own characters.
    if (kept.length === sentences.length) return line;
    return kept.length ? marker + kept.join(' ') : null;
  });
  const text = lines.filter((l): l is string => l !== null).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text, removed: [...removed] };
}

export const WRITER_NOTE = 'I left out something the text says about the person who wrote it, not about the person it is written to.';

const GREETING = /\b(?:Hi|Hello|Dear)\s+(\p{Lu}[\p{L}'\u2019-]+)/gu;
const SIGN_OFF = /\b(?:Thank you|Thanks|Regards|Sincerely|Yours sincerely|Yours faithfully)\s*,\s*(\p{Lu}[\p{L}'\u2019-]+(?:\s+\p{Lu}[\p{L}'\u2019-]+){0,3})/u;
const ABOUT_THE_WRITER = /\b(?:writer|sender|author|signer|wrote|writes|written by|signed by)\b/i;
const PRONOUN_START = /^\s*(?:He|She|They|His|Her|Their)\b/;
const COMMON_WORDS = new Set(
  'about also been being could document from found have here into note nothing other over passage said says should state that their them there they this what when where which whom will with would your'.split(' '),
);

const contentWords = (text: string) =>
  new Set(
    (text.toLowerCase().match(/\p{L}{4,}/gu) ?? []).filter((w) => !COMMON_WORDS.has(w)).map((w) => w.replace(/(?:ing|ed|es|s)$/, '')),
  );
const shared = (a: Set<string>, b: Set<string>) => [...a].filter((w) => b.has(w)).length;

/** Each note found in the given text: who is greeted, who signed, and what the writer says as "I". */
function notes(texts: string[]) {
  return texts.flatMap((text) => {
    const greetings = [...text.matchAll(GREETING)];
    return greetings.map((greeting, i) => {
      const segment = text.slice(greeting.index, greetings[i + 1]?.index ?? text.length);
      const signature = SIGN_OFF.exec(segment);
      const body = signature ? segment.slice(0, signature.index) : segment;
      return {
        to: greeting[1]!,
        writer: signature ? signature[1]!.split(/\s+/) : [],
        // From the "I" on: a greeting often ends in a comma, so it shares a sentence with the writer's first words.
        own: splitSentences(body).filter((s) => /\bI\b/.test(s)).map((s) => s.slice(s.search(/\bI\b/))),
      };
    });
  });
}

/**
 * The words can all be in the text and the answer still be wrong: a note's "I check the pumps", given to the person the note greets.
 * This takes out a sentence about the greeted person that repeats what the writer says as "I", unless some other sentence of the given
 * text says it about that person, or the sentence itself says who wrote it.
 */
export function verifyWriterClaims(answer: string, given: string[]): NameCheck {
  const texts = given.map(readable);
  const found = notes(texts).filter((n) => n.own.length && !n.writer.includes(n.to));
  if (!found.length) return { text: answer, removed: [] };
  const elsewhere = texts.flatMap((t) => splitSentences(t)).filter((s) => !/\bI\b/.test(s));
  const removed: string[] = [];
  let subject: string | undefined;

  const givenToTheWrongPerson = (sentence: string) => {
    const probe = sentence.replace(/\[\d+(?:\s*,\s*\d+)*\]/g, ' ').replace(/\(\s*from [^)]*\)/gi, ' ').replace(/\*\*|[*_#]/g, ' ').replace(/\s+/g, ' ');
    const words = contentWords(probe);
    return found.some((note) => {
      const has = (name: string) => new RegExp(String.raw`(?<![\p{L}])${name}(?![\p{L}])`, 'u').test(probe);
      const named = has(note.to);
      if (note.writer.some(has) || ABOUT_THE_WRITER.test(probe)) {
        subject = undefined;
        return false;
      }
      if (named) subject = note.to;
      if (!named && !(subject === note.to && PRONOUN_START.test(probe))) return false;
      if (DENIAL.test(probe)) return false;
      if (new RegExp(String.raw`\b(?:to|tells?|told|asks?|greets?|for)\s+${note.to}\b`, 'i').test(probe)) return false;
      return note.own.some((own) => {
        const theirs = contentWords(own);
        const overlap = shared(words, theirs);
        if (overlap < 3 || overlap * 2 < theirs.size) return false;
        return !elsewhere.some((s) => s.includes(note.to) && shared(words, contentWords(s)) >= overlap);
      });
    });
  };

  const lines = answer.split('\n').map((line) => {
    const marker = line.match(MARKER)?.[0] ?? '';
    const sentences = splitSentences(line.slice(marker.length));
    const kept = sentences.filter((sentence) => {
      const wrong = givenToTheWrongPerson(sentence);
      if (wrong) removed.push(sentence);
      return !wrong;
    });
    if (kept.length === sentences.length) return line;
    return kept.length ? marker + kept.join(' ') : null;
  });
  const text = lines.filter((l): l is string => l !== null).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text, removed };
}

/** The check every answer goes through: full names (verifyNames), every other checkable fact, then who the text says it about. */
export function verifyAnswer(answer: string, given: string[], question: string): NameCheck {
  const names = verifyNames(answer, [question, ...given]);
  if (names.text === NOT_FOUND_CONFIRM) return names;
  const body = names.removed.length ? names.text.slice(0, -NAME_NOTE.length).trim() : names.text;
  const facts = verifyFacts(body, given, question);
  const claims = verifyWriterClaims(facts.text, given);
  if (!facts.removed.length && !claims.removed.length) return names;
  const removed = [...names.removed, ...facts.removed, ...claims.removed];
  if (!claims.text.replace(/[\s\-\u2022*#:]+/g, '')) return { text: NOT_FOUND_CONFIRM, removed };
  const added = [names.removed.length && !facts.removed.length ? NAME_NOTE : '', facts.removed.length ? FACT_NOTE : '', claims.removed.length ? WRITER_NOTE : ''];
  return { text: [claims.text, ...added.filter(Boolean)].join('\n\n'), removed };
}
