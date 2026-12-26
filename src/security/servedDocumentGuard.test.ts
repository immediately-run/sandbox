/**
 * @jest-environment jsdom
 */
import { assertServedDocument } from './servedDocumentGuard';

describe('assertServedDocument', () => {
  it('accepts the document it runs in when a server sent it', () => {
    expect(location.protocol).toBe('http:');
    expect(() => assertServedDocument()).not.toThrow();
  });

  it('accepts https', () => {
    expect(() => assertServedDocument('https:')).not.toThrow();
  });

  // The three kinds of page that an app can make itself, by the address each one has.
  it.each(['about:srcdoc', 'blob:null/0b6f', 'data:text/html,x'])('refuses %s', (href) => {
    expect(() => assertServedDocument(new URL(href).protocol)).toThrow('starts only in a document that a server sent');
  });
});
