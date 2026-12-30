import { Fragment } from 'react';
import { parseMarkdownLite, type Inline } from '../lib/markdownLite';

function Inlines({ parts }: { parts: Inline[] }) {
  return (
    <>
      {parts.map((p, i) => (p.bold ? <strong key={i}>{p.text}</strong> : <Fragment key={i}>{p.text}</Fragment>))}
    </>
  );
}

/** Bold text, paragraphs and lists from the assistant's reply. Everything else is shown exactly as written. */
export function MarkdownLite({ text }: { text: string }) {
  const blocks = parseMarkdownLite(text);
  return (
    <div className="space-y-2">
      {blocks.map((b, i) => {
        if (b.kind === 'bullets') {
          return (
            <ul key={i} className="list-disc pl-5 space-y-1">
              {b.items.map((item, j) => (
                <li key={j}><Inlines parts={item} /></li>
              ))}
            </ul>
          );
        }
        if (b.kind === 'numbers') {
          return (
            <ol key={i} className="list-decimal pl-5 space-y-1">
              {b.items.map((item, j) => (
                <li key={j}><Inlines parts={item} /></li>
              ))}
            </ol>
          );
        }
        return (
          <p key={i}>
            {b.lines.map((line, j) => (
              <Fragment key={j}>
                {j > 0 && <br />}
                <Inlines parts={line} />
              </Fragment>
            ))}
          </p>
        );
      })}
    </div>
  );
}
