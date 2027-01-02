import { describe, expect, it } from '@jest/globals';
import { FACT_NOTE, verifyAnswer, verifyWriterClaims, WRITER_NOTE } from '../src/modules/rag/nameCheck.js';

// Made-up people. A note written by Rita Okafor to Sam: everything it says with "I" is about Rita.
const note = JSON.stringify({
  passages: [{ title: 'Pump inspection note', text: 'Hi Sam (Chief Engineer),\nI want to write down where the pump inspection stands.\nI check the north pumps every month and I train the junior crew.\nThank you,\nRita Okafor' }],
});

describe('what a note says about its writer is not given to the person it greets', () => {
  it('takes out the writer\'s duties given to the addressee, and keeps the title', () => {
    const answer = 'Sam is addressed as **Chief Engineer** (from "Pump inspection note"). The passage says Sam **checks the north pumps every month and trains the junior crew** (from "Pump inspection note").';
    const out = verifyAnswer(answer, [note], 'Tell me about Sam');
    expect(out.text).toContain('Sam is addressed as **Chief Engineer**');
    expect(out.text).not.toContain('north pumps');
    expect(out.text).toContain(WRITER_NOTE);
    expect(out.text).not.toContain(FACT_NOTE);
  });

  it('follows "he" back to the addressee, also in a list', () => {
    const out = verifyWriterClaims('- Sam is the Chief Engineer.\n- He checks the north pumps every month.', [note]);
    expect(out.text).toBe('- Sam is the Chief Engineer.');
  });

  it.each([
    'Rita Okafor checks the north pumps every month and trains the junior crew.',
    'The writer tells Sam that the north pumps are checked every month and the junior crew is trained.',
    'The note to Sam says the north pumps are checked every month and the junior crew is trained.',
    'Nothing says that Sam checks the north pumps every month or trains the junior crew.',
    'Sam is addressed as Chief Engineer. I found nothing else about Sam.',
    'The pumps are checked every month.',
  ])('leaves a correct answer alone: %s', (answer) => {
    expect(verifyWriterClaims(answer, [note])).toEqual({ text: answer, removed: [] });
  });

  it('keeps it when another document says it about that person', () => {
    const other = 'Duty list: Sam checks the north pumps every month and trains the junior crew.';
    const answer = 'Sam checks the north pumps every month and trains the junior crew.';
    expect(verifyWriterClaims(answer, [note, other]).removed).toEqual([]);
  });

  it('does nothing when no text greets anyone', () => {
    const answer = 'Sam checks the north pumps every month.';
    expect(verifyWriterClaims(answer, ['The north pumps are checked every month.']).removed).toEqual([]);
  });
});
