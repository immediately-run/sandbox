// The bundler starts only in a document that a server sent.
//
// An app can put a page of its own around the bundler: a `srcdoc` child frame or a
// `blob:` page whose only script is this origin's entry chunk. The M3 `script-src` has
// to allow that chunk, so such a page may load it although it may run no script of its
// own. The app would then be the bundler's host, and the host can have code evaluated.
// That code would run in a page without the WebRTC stub of `m3.html`, which in a browser
// that ignores the `Connection-Allowlist` header is a way to send data out.
//
// Such a page is recognised by its address: `about:srcdoc`, `blob:` or `data:`. It can't
// change that before this runs, because this is the first script in it.

/** Throws in a document that no server sent. Call it before anything listens for messages. */
export function assertServedDocument(protocol: string = location.protocol): void {
  if (protocol === 'https:' || protocol === 'http:') return;
  throw new Error(
    `immediately.run: the bundler starts only in a document that a server sent, not at a "${protocol}" address.`,
  );
}
